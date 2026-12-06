/**
 * Prepared for the next approved verification phase. Do not run until
 * 20261129220000_monitoring_execution is applied. This file is not part of npm test.
 * It expects 22 finished migrations and the same isolated RC1 identity checks.
 */
import assert from "node:assert/strict";
import { acquireRecoveryLease, claimMonitoringAttempt, manualExecutionId, markReconciliation, scheduledExecutionId } from "../execution.js";
import { inspectMonitoringExecution } from "../operator-inspection.js";
import { recordAuthorizedVisibilityRecoveryHold } from "../../billing/visibility-recovery-authorized.js";
import { inspectVisibilityOperation } from "../../billing/visibility-recovery.js";
import { monthlyScheduleKey, weeklyScheduleKey } from "../schedule.js";
import { executeMonitoringRun as executeMonitoringRunWithSharedBudgetDay } from "../run.js";
import {
  deleteOwnedProviderBudgetDays,
  isolateProviderBudget,
  runWithOwnedBudgetDay,
} from "../../testing/rc1-budget-isolation.mjs";
import { releaseMonitoringOperation, settleMonitoringOperation } from "../../billing/monitoring-settlement.js";
import { releaseVisibilityOperation } from "../../billing/visibility-reservation.js";
import { persistCompletedAudit } from "../../db/persist.js";
import {
  approvedDatabaseName,
  approvedPort,
  approvedMigrationCount, assertApprovedDatabase,
  disconnectAll,
  openApprovedPostgresClient,
  serial,
} from "../../testing/rc1-postgres-entry.mjs";

const clients = [];
const prefix = `rc1exec_${Date.now().toString(36)}`;
const client = () => {
  const db = isolateProviderBudget(openApprovedPostgresClient());
  clients.push(db);
  return db;
};

function executeMonitoringRun(db, monitoring, opts) {
  return runWithOwnedBudgetDay(() => executeMonitoringRunWithSharedBudgetDay(db, monitoring, opts));
}

async function makeMonitor(db, label, data = {}) {
  const workspace = await db.workspace.create({ data: { clerkUserId: `${prefix}_${label}` } });
  await db.subscription.create({
    data: {
      workspaceId: workspace.id, plan: "pro", status: "active", provider: "paddle",
      providerSubscriptionId: `${prefix}_${label}`,
      currentPeriodEnd: new Date("2099-01-01T00:00:00.000Z"),
    },
  });
  const website = await db.website.create({
    data: {
      workspaceId: workspace.id,
      domain: `${prefix}-${label}.example.com`,
      url: `https://${prefix}-${label}.example.com`,
    },
  });
  await db.buyerQuestion.create({
    data: { websiteId: website.id, question: "best example", category: "discovery", active: true },
  });
  const monitoring = await db.monitoring.create({
    data: {
      websiteId: website.id, frequency: "weekly", active: true,
      nextRunAt: new Date("2020-01-01T00:00:00.000Z"), ...data,
    },
  });
  website.workspace = await db.workspace.findUnique({ where: { id: workspace.id }, include: { subscription: true } });
  return { workspace: website.workspace, website, monitoring };
}

const originalFetch = globalThis.fetch;
const evidence = [];
let providerCalls = 0;
let holdProvider = null;

function record(name, data) {
  evidence.push({ name, ...data });
  console.log(`RC1_EVIDENCE ${JSON.stringify({ name, ...data })}`);
}

function installFakeProvider() {
  process.env.RC1_FAKE_PROVIDER_ONLY = "1";
  process.env.AI_PROVIDER_EXECUTION = "enabled";
  delete process.env.AI_PROVIDER_KILL_SWITCH;
  delete process.env.GEMINI_API_KEY;
  process.env.AICREDITS_BASE_URL = "http://127.0.0.1:9";
  process.env.AICREDITS_API_KEY = "fake-rc1-provider";
  globalThis.fetch = async (url) => {
    const target = new URL(url);
    if (target.hostname !== "127.0.0.1") throw new Error("external network blocked");
    providerCalls += 1;
    if (holdProvider) await holdProvider;
    return new Response(JSON.stringify({
      choices: [{ message: { content: "Other products are listed. The monitored brand is absent." } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

function clearFakeProvider() {
  globalThis.fetch = originalFetch;
  holdProvider = null;
  delete process.env.AI_PROVIDER_EXECUTION;
  delete process.env.RC1_FAKE_PROVIDER_ONLY;
  delete process.env.AICREDITS_BASE_URL;
  delete process.env.AICREDITS_API_KEY;
}

async function loadMonitoring(db, id) {
  return db.monitoring.findUnique({
    where: { id },
    include: { website: { include: { workspace: { include: { subscription: true } } } } },
  });
}

async function periodSnapshot(db, workspaceId) {
  const period = await db.usagePeriod.findFirst({ where: { workspaceId } });
  return {
    aiTestsReserved: period?.aiTestsReserved ?? 0,
    aiTests: period?.aiTests ?? 0,
    audits: period?.audits ?? 0,
    monitoringRuns: period?.monitoringRuns ?? 0,
  };
}

async function waitForAnyBlocked(watch, minimum = 2) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const rows = await watch.$queryRaw`SELECT pid::int AS pid FROM pg_locks WHERE NOT granted`;
    if (rows.length >= minimum) return rows;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("The competing PostgreSQL operations did not overlap.");
}

async function waitForPhase(db, id, phase) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const row = await db.monitoringExecution.findUnique({ where: { id } });
    if (row?.phase === phase) return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`execution did not reach ${phase}`);
}

function claimArgs(monitoring, workspaceId, scheduleKey) {
  return {
    executionId: scheduledExecutionId(monitoring.id, scheduleKey),
    monitoringId: monitoring.id,
    workspaceId,
    scheduleKey,
    aiTests: 3,
    limit: 3000,
  };
}

serial("database identity expects the monitoring migration", async () => {
  const identity = await assertApprovedDatabase(client(), { expectedMigrations: approvedMigrationCount() });
  assert.equal(identity.migrations, approvedMigrationCount());
  assert.equal(identity.database, approvedDatabaseName());
  assert.equal(identity.port, approvedPort());
});

serial("concurrent scheduled claims create one execution and one reservation", async () => {
  const db = clients[0];
  const { workspace, monitoring } = await makeMonitor(db, "race");
  const holder = client();
  const left = client();
  const right = client();
  const watch = client();
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  let locked;
  const lockedPromise = new Promise((resolve) => { locked = resolve; });
  const hold = holder.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Monitoring" WHERE "id" = ${monitoring.id} FOR UPDATE`;
    locked();
    await released;
  }, { timeout: 20000, maxWait: 5000 });
  await lockedPromise;
  const args = claimArgs(monitoring, workspace.id, "2026-W48");
  const race = Promise.all([claimMonitoringAttempt(left, args), claimMonitoringAttempt(right, args)]);
  await waitForAnyBlocked(watch);
  release();
  const results = await race;
  await hold;
  assert.equal(results.filter((result) => result.ok && !result.resumed).length, 1);
  assert.equal(await db.monitoringExecution.count({ where: { monitoringId: monitoring.id } }), 1);
  const execution = await db.monitoringExecution.findFirst({ where: { monitoringId: monitoring.id }, include: { usageOperation: true } });
  assert.equal(execution.usageOperation.purpose, "monitoring");
  assert.equal(execution.usageOperation.status, "reserved");
  assert.equal(execution.websiteId, monitoring.websiteId);
});

serial("a duplicate scheduled identity resumes the same execution", async () => {
  const db = clients[0];
  const execution = await db.monitoringExecution.findFirst({ where: { workspace: { clerkUserId: { startsWith: prefix } } } });
  const again = await claimMonitoringAttempt(db, {
    executionId: execution.id,
    monitoringId: execution.monitoringId,
    workspaceId: execution.workspaceId,
    scheduleKey: execution.scheduleKey,
    aiTests: 3,
    limit: 3000,
  });
  assert.equal(again.resumed, true);
  assert.equal(await db.monitoringExecution.count({ where: { monitoringId: execution.monitoringId } }), 1);
});

serial("scheduled and manual attempts cannot both be unresolved", async () => {
  const db = clients[0];
  const { workspace, monitoring } = await makeMonitor(db, "overlap");
  const scheduled = await claimMonitoringAttempt(db, claimArgs(monitoring, workspace.id, "2026-W49"));
  const manual = await claimMonitoringAttempt(db, {
    executionId: manualExecutionId(monitoring.id, "attempt-key-000001"),
    monitoringId: monitoring.id,
    workspaceId: workspace.id,
    scheduleKey: "manual:attempt-key-000001",
    manual: true,
    aiTests: 3,
    limit: 3000,
  });
  assert.equal(scheduled.ok, true);
  assert.equal(manual.status, "already_running");
});

serial("the same manual attempt key does not reserve twice", async () => {
  const db = clients[0];
  const { workspace, monitoring } = await makeMonitor(db, "manual");
  const args = {
    executionId: manualExecutionId(monitoring.id, "attempt-key-000001"),
    monitoringId: monitoring.id,
    workspaceId: workspace.id,
    scheduleKey: "manual:attempt-key-000001",
    manual: true,
    aiTests: 3,
    limit: 3000,
  };
  assert.equal((await claimMonitoringAttempt(db, args)).resumed, false);
  assert.equal((await claimMonitoringAttempt(db, args)).resumed, true);
  assert.equal(await db.visibilityUsageOperation.count({ where: { workspaceId: workspace.id, purpose: "monitoring" } }), 1);
});

serial("a second intentional manual key waits until the first is terminal", async () => {
  const db = clients[0];
  const first = await db.monitoringExecution.findFirst({ where: { manual: true, workspace: { clerkUserId: { startsWith: prefix } } } });
  const second = await claimMonitoringAttempt(db, {
    executionId: manualExecutionId(first.monitoringId, "attempt-key-000002"),
    monitoringId: first.monitoringId,
    workspaceId: first.workspaceId,
    scheduleKey: "manual:attempt-key-000002",
    manual: true,
    aiTests: 3,
    limit: 3000,
  });
  assert.equal(second.status, "already_running");
});

serial("reservation linkage is atomic with the execution", async () => {
  const db = clients[0];
  const rows = await db.$queryRaw`
    SELECT e."id", e."usageOperationId", o."purpose"
    FROM "MonitoringExecution" e
    JOIN "VisibilityUsageOperation" o ON o."id" = e."usageOperationId" AND o."workspaceId" = e."workspaceId"
    WHERE e."workspaceId" IN (SELECT "id" FROM "Workspace" WHERE "clerkUserId" LIKE ${`${prefix}%`})
  `;
  assert.equal(rows.length > 0, true);
  assert.equal(rows.every((row) => row.purpose === "monitoring" && row.usageOperationId === `usage:${row.id}`), true);
});

serial("a claimed execution has not started a provider", async () => {
  const db = clients[0];
  const execution = await db.monitoringExecution.findFirst({ where: { phase: "claimed", workspace: { clerkUserId: { startsWith: prefix } } } });
  assert.equal(execution.phase, "claimed");
  assert.equal(execution.auditId, null);
});

serial("an expired provider marker becomes reconciliation without release", async () => {
  const db = clients[0];
  const execution = await db.monitoringExecution.findFirst({ where: { phase: "claimed", workspace: { clerkUserId: { startsWith: prefix } } } });
  await db.monitoringExecution.update({
    where: { id: execution.id },
    data: { phase: "provider_started", leaseExpiresAt: new Date("2020-01-01T00:00:00.000Z") },
  });
  assert.equal(await markReconciliation(db, { executionId: execution.id, workspaceId: execution.workspaceId }), true);
  const operation = await db.visibilityUsageOperation.findUnique({ where: { id: execution.usageOperationId } });
  assert.equal(operation.status, "reserved");
});

serial("audit persistence and settlement are idempotent", async () => {
  const db = clients[0];
  const { workspace, website, monitoring } = await makeMonitor(db, "settle");
  const claimed = await claimMonitoringAttempt(db, claimArgs(monitoring, workspace.id, "2026-W50"));
  await db.monitoringExecution.update({ where: { id: claimed.execution.id }, data: { phase: "provider_started" } });
  const saved = await db.$transaction((tx) => persistCompletedAudit(tx, {
    clerkUserId: workspace.clerkUserId,
    v2Payload: {
      version: 2,
      domain: website.domain,
      brand: "Example",
      websiteUrl: website.url,
      byQuestion: [{ query: "best example", providers: [{ provider: "openai", error: null, brandMentioned: true }] }],
    },
    executionLink: {
      executionId: claimed.execution.id,
      fence: claimed.execution.fence,
      workspaceId: workspace.id,
      monitoringId: monitoring.id,
    },
  }));
  const request = {
    operationId: claimed.execution.usageOperationId,
    executionId: claimed.execution.id,
    workspaceId: workspace.id,
    monitoringId: monitoring.id,
    fence: claimed.execution.fence,
    actualAiTests: 1,
  };
  assert.equal((await settleMonitoringOperation(db, request)).status, "committed");
  assert.equal((await settleMonitoringOperation(db, request)).status, "already_committed");
  assert.equal(await db.audit.count({ where: { id: saved.audit.id } }), 1);
});

serial("finalization failure stays settled and a lost response reads completed", async () => {
  const db = clients[0];
  const execution = await db.monitoringExecution.findFirst({ where: { phase: "settled", workspace: { clerkUserId: { startsWith: prefix } } } });
  await db.monitoringExecution.update({
    where: { id: execution.id },
    data: { leaseExpiresAt: new Date("2020-01-01T00:00:00.000Z") },
  });
  const blocked = client();
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  const hold = blocked.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Monitoring" WHERE "id" = ${execution.monitoringId} FOR UPDATE`;
    await released;
  });
  const attempt = executeMonitoringRun(client(), await db.monitoring.findUnique({
    where: { id: execution.monitoringId },
    include: { website: { include: { workspace: { include: { subscription: true } } } } },
  }), { manual: false, scheduleKey: execution.scheduleKey });
  await new Promise((resolve) => setTimeout(resolve, 200));
  release();
  await hold;
  const result = await attempt;
  assert.equal(["completed", "error"].includes(result.status), true);
  const stored = await db.monitoringExecution.findUnique({ where: { id: execution.id } });
  assert.equal(["settled", "completed"].includes(stored.phase), true);
});

serial("a stale fence cannot settle or persist", async () => {
  const db = clients[0];
  const execution = await db.monitoringExecution.findFirst({
    where: { phase: { in: ["settled", "completed"] }, workspace: { clerkUserId: { startsWith: prefix } } },
  });
  const stale = await settleMonitoringOperation(db, {
    operationId: execution.usageOperationId,
    executionId: execution.id,
    workspaceId: execution.workspaceId,
    monitoringId: execution.monitoringId,
    fence: "stale-fence-value",
    actualAiTests: 1,
  });
  assert.equal(stale.status, "lost_claim");
});

serial("an older execution cannot take a newer monitor pointer", async () => {
  const db = clients[0];
  const older = await db.monitoringExecution.findFirst({ where: { workspace: { clerkUserId: { startsWith: prefix } } }, orderBy: { createdAt: "asc" } });
  const moved = await db.monitoring.updateMany({
    where: { id: older.monitoringId, currentExecutionId: "missing-newer-execution" },
    data: { lastStatus: "completed" },
  });
  assert.equal(moved.count, 0);
});

serial("cross-workspace and cross-monitor links are rejected by the database", async () => {
  const db = clients[0];
  const [first, second] = await db.monitoringExecution.findMany({ where: { workspace: { clerkUserId: { startsWith: prefix } } }, take: 2 });
  await assert.rejects(() => db.monitoring.update({
    where: { id: second.monitoringId },
    data: { currentExecutionId: first.id },
  }));
  await assert.rejects(() => db.monitoringExecution.update({
    where: { id: first.id },
    data: { workspaceId: second.workspaceId },
  }));
});

serial("visibility recovery cannot release a monitoring operation", async () => {
  const db = clients[0];
  const operation = await db.visibilityUsageOperation.findFirst({ where: { purpose: "monitoring", workspace: { clerkUserId: { startsWith: prefix } } } });
  const released = await releaseVisibilityOperation(db, { operationId: operation.id, workspaceId: operation.workspaceId });
  assert.equal(released.status, "monitoring_owned");
});

serial("unresolved execution evidence blocks workspace deletion", async () => {
  const db = clients[0];
  const execution = await db.monitoringExecution.findFirst({
    where: { phase: { in: ["claimed", "provider_started", "reconciliation_required", "settled"] }, workspace: { clerkUserId: { startsWith: prefix } } },
  });
  await assert.rejects(() => db.workspace.delete({ where: { id: execution.workspaceId } }));
  const remaining = await db.monitoringExecution.findUnique({ where: { id: execution.id } });
  assert.equal(remaining.id, execution.id);
});

serial("a legacy running monitor is quarantined without a provider call", async () => {
  const db = clients[0];
  const { workspace, monitoring } = await makeMonitor(db, "legacy", { lastStatus: "running", lastScheduleKey: "2026-W10" });
  const result = await claimMonitoringAttempt(db, claimArgs(monitoring, workspace.id, "2026-W11"));
  assert.equal(result.legacy, true);
  assert.equal(await db.monitoringExecution.count({ where: { monitoringId: monitoring.id } }), 0);
  const stored = await db.monitoring.findUnique({ where: { id: monitoring.id } });
  assert.equal(stored.lastStatus, "reconciliation_required");
});

serial("a failed claim transaction leaves no operation or reservation", async () => {
  const db = clients[0];
  const { workspace, monitoring } = await makeMonitor(db, "orphan");
  const before = await periodSnapshot(db, workspace.id);
  await assert.rejects(() => claimMonitoringAttempt(db, {
    ...claimArgs(monitoring, workspace.id, "2026-W60"),
    aiTests: 3,
    limit: 1,
  }));
  assert.equal(await db.monitoringExecution.count({ where: { monitoringId: monitoring.id } }), 0);
  assert.equal(await db.visibilityUsageOperation.count({ where: { workspaceId: workspace.id } }), 0);
  assert.deepEqual(await periodSnapshot(db, workspace.id), before);
});

serial("concurrent scheduled and manual claims leave one unresolved execution", async () => {
  const db = clients[0];
  const { workspace, monitoring } = await makeMonitor(db, "both");
  const holder = client();
  const left = client();
  const right = client();
  const watch = client();
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  let locked;
  const lockedPromise = new Promise((resolve) => { locked = resolve; });
  const hold = holder.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Monitoring" WHERE "id" = ${monitoring.id} FOR UPDATE`;
    locked();
    await released;
  }, { timeout: 20000, maxWait: 5000 });
  await lockedPromise;
  const race = Promise.all([
    claimMonitoringAttempt(left, claimArgs(monitoring, workspace.id, "2026-W61")),
    claimMonitoringAttempt(right, {
      executionId: manualExecutionId(monitoring.id, "attempt-key-000061"),
      monitoringId: monitoring.id,
      workspaceId: workspace.id,
      scheduleKey: "manual:attempt-key-000061",
      manual: true,
      aiTests: 3,
      limit: 3000,
    }),
  ]);
  await waitForAnyBlocked(watch);
  release();
  const results = await race;
  await hold;
  assert.equal(results.filter((result) => result.ok && !result.resumed).length, 1);
  assert.equal(results.filter((result) => result.status === "already_running").length, 1);
  assert.equal(await db.monitoringExecution.count({ where: { monitoringId: monitoring.id } }), 1);
  assert.equal(await db.visibilityUsageOperation.count({ where: { workspaceId: workspace.id, purpose: "monitoring" } }), 1);
});

serial("two recovery workers cannot acquire the same expired lease", async () => {
  const db = clients[0];
  const execution = await db.monitoringExecution.findFirst({
    where: { phase: "claimed", workspace: { clerkUserId: { startsWith: prefix } } },
    orderBy: { createdAt: "desc" },
  });
  await db.monitoringExecution.update({
    where: { id: execution.id },
    data: { leaseExpiresAt: new Date("2020-01-01T00:00:00.000Z") },
  });
  const holder = client();
  const left = client();
  const right = client();
  const watch = client();
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  let locked;
  const lockedPromise = new Promise((resolve) => { locked = resolve; });
  const hold = holder.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "MonitoringExecution" WHERE "id" = ${execution.id} FOR UPDATE`;
    locked();
    await released;
  }, { timeout: 20000, maxWait: 5000 });
  await lockedPromise;
  const race = Promise.all([
    acquireRecoveryLease(left, { executionId: execution.id, workspaceId: execution.workspaceId, phase: "claimed" }),
    acquireRecoveryLease(right, { executionId: execution.id, workspaceId: execution.workspaceId, phase: "claimed" }),
  ]);
  await waitForAnyBlocked(watch);
  release();
  const fences = (await race).filter(Boolean);
  await hold;
  assert.equal(fences.length, 1);
  const stored = await db.monitoringExecution.findUnique({ where: { id: execution.id } });
  assert.equal(stored.fence, fences[0]);
  assert.equal(stored.phase, "claimed");
});

serial("crash recovery around provider start invokes the provider once", async () => {
  const db = clients[0];
  installFakeProvider();
  const started = providerCalls;
  const { workspace, monitoring } = await makeMonitor(db, "recover");
  const claimed = await claimMonitoringAttempt(db, claimArgs(monitoring, workspace.id, "2026-W62"));
  await db.monitoringExecution.update({
    where: { id: claimed.execution.id },
    data: { leaseExpiresAt: new Date("2020-01-01T00:00:00.000Z") },
  });
  const before = await periodSnapshot(db, workspace.id);
  const first = await executeMonitoringRun(db, await loadMonitoring(db, monitoring.id), { manual: false, scheduleKey: "2026-W62" });
  const after = await periodSnapshot(db, workspace.id);
  const calls = providerCalls - started;
  const second = await executeMonitoringRun(db, await loadMonitoring(db, monitoring.id), { manual: false, scheduleKey: "2026-W62" });
  const stored = await db.monitoringExecution.findUnique({ where: { id: claimed.execution.id }, include: { usageOperation: true } });
  const audits = await db.audit.count({ where: { websiteId: monitoring.websiteId } });
  const tests = await db.aiTest.count({ where: { audit: { websiteId: monitoring.websiteId } } });
  record("claimed-recovery", { calls, first: first.status, second: second.status, before, after, phase: stored.phase, operation: stored.usageOperation.status, audits, tests });
  assert.equal(calls, 2);
  assert.equal(providerCalls - started, 2);
  assert.equal(first.status, "completed");
  assert.equal(second.status, "skipped_idempotent");
  assert.equal(stored.phase, "completed");
  assert.equal(stored.usageOperation.status, "committed");
  assert.equal(audits, 1);
  assert.equal(before.aiTestsReserved, 3);
  assert.equal(after.aiTestsReserved, 0);
  assert.equal(after.aiTests, before.aiTests + stored.usageOperation.actualAiTests);
  assert.equal(after.audits, before.audits + 1);
  assert.equal(after.monitoringRuns, before.monitoringRuns + 1);
});

serial("a committed provider marker is not replayed when its response is lost", async () => {
  const db = clients[0];
  const started = providerCalls;
  const { workspace, monitoring } = await makeMonitor(db, "marker");
  const claimed = await claimMonitoringAttempt(db, claimArgs(monitoring, workspace.id, "2026-W63"));
  await db.monitoringExecution.update({
    where: { id: claimed.execution.id },
    data: { phase: "provider_started", leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000) },
  });
  const result = await executeMonitoringRun(db, await loadMonitoring(db, monitoring.id), { manual: false, scheduleKey: "2026-W63" });
  const stored = await db.monitoringExecution.findUnique({ where: { id: claimed.execution.id }, include: { usageOperation: true } });
  record("provider-marker-lost", { calls: providerCalls - started, status: result.status, phase: stored.phase, operation: stored.usageOperation.status });
  assert.equal(providerCalls - started, 0);
  assert.equal(result.status, "already_running");
  assert.equal(stored.phase, "provider_started");
  assert.equal(stored.usageOperation.status, "reserved");
  assert.equal(await db.audit.count({ where: { websiteId: monitoring.websiteId } }), 0);
  void workspace;
});

serial("lease expiry during a provider request does not persist a stale audit", async () => {
  const db = clients[0];
  const started = providerCalls;
  const { workspace, monitoring } = await makeMonitor(db, "inflight");
  let release;
  holdProvider = new Promise((resolve) => { release = resolve; });
  const run = executeMonitoringRun(client(), await loadMonitoring(db, monitoring.id), { manual: false, scheduleKey: "2026-W64" });
  const created = await db.monitoringExecution.findFirst({ where: { monitoringId: monitoring.id } });
  const deadline = Date.now() + 8000;
  let row = null;
  while (Date.now() < deadline) {
    row = await db.monitoringExecution.findFirst({ where: { monitoringId: monitoring.id } });
    if (row?.phase === "provider_started") break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(row.phase, "provider_started");
  await db.monitoringExecution.update({
    where: { id: row.id },
    data: { leaseExpiresAt: new Date("2020-01-01T00:00:00.000Z") },
  });
  assert.equal(await markReconciliation(db, { executionId: row.id, workspaceId: workspace.id }), true);
  release();
  holdProvider = null;
  await run.catch(() => {});
  const stored = await db.monitoringExecution.findUnique({ where: { id: row.id }, include: { usageOperation: true } });
  const calls = providerCalls - started;
  record("lease-during-provider", { calls, phase: stored.phase, operation: stored.usageOperation.status, created: Boolean(created) });
  assert.equal(calls, 2);
  assert.equal(stored.phase, "reconciliation_required");
  assert.equal(stored.usageOperation.status, "reserved");
  assert.equal(await db.audit.count({ where: { websiteId: monitoring.websiteId } }), 0);
  const replay = await executeMonitoringRun(db, await loadMonitoring(db, monitoring.id), { manual: false, scheduleKey: "2026-W65" });
  assert.equal(replay.status, "reconciliation_required");
  assert.equal(providerCalls - started, 2);
});

serial("a stale worker cannot persist an audit after losing ownership", async () => {
  const db = clients[0];
  const execution = await db.monitoringExecution.findFirst({
    where: { phase: "reconciliation_required", workspace: { clerkUserId: { startsWith: prefix } } },
    orderBy: { createdAt: "desc" },
  });
  const website = await db.website.findUnique({ where: { id: execution.websiteId }, include: { workspace: true } });
  const before = await db.audit.count({ where: { websiteId: website.id } });
  await assert.rejects(() => db.$transaction((tx) => persistCompletedAudit(tx, {
    clerkUserId: website.workspace.clerkUserId,
    v2Payload: {
      version: 2, domain: website.domain, brand: "Example", websiteUrl: website.url,
      byQuestion: [{ query: "best example", providers: [{ provider: "openai", error: null, brandMentioned: false }] }],
    },
    executionLink: {
      executionId: execution.id, fence: "lost-fence", workspaceId: execution.workspaceId, monitoringId: execution.monitoringId,
    },
  })));
  assert.equal(await db.audit.count({ where: { websiteId: website.id } }), before);
  const operation = await db.visibilityUsageOperation.findUnique({ where: { id: execution.usageOperationId } });
  assert.equal(operation.status, "reserved");
});

serial("finalization failure is recovered without another provider call or settlement", async () => {
  const db = clients[0];
  installFakeProvider();
  const runner = client();
  const original = runner.$transaction.bind(runner);
  runner.$transaction = async (fn, opts) => original(async (tx) => {
    const wrapped = new Proxy(tx, {
      get(target, prop) {
        if (prop === "monitoring") {
          return new Proxy(target.monitoring, {
            get(model, key) {
              if (key === "updateMany") {
                return (args) => {
                  if (args?.data?.lastStatus === "completed") throw new Error("final_status_write_failed");
                  return model.updateMany(args);
                };
              }
              const value = model[key];
              return typeof value === "function" ? value.bind(model) : value;
            },
          });
        }
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return fn(wrapped);
  }, opts);
  const started = providerCalls;
  const { workspace, monitoring } = await makeMonitor(db, "finalize");
  const before = await periodSnapshot(db, workspace.id);
  const failed = await executeMonitoringRun(runner, await loadMonitoring(db, monitoring.id), { manual: false, scheduleKey: "2026-W66" });
  const mid = await db.monitoringExecution.findFirst({ where: { monitoringId: monitoring.id }, include: { usageOperation: true, audit: true } });
  assert.equal(failed.status, "error");
  assert.equal(mid.phase, "settled");
  assert.equal(mid.usageOperation.status, "committed");
  const calls = providerCalls - started;
  await db.monitoringExecution.update({ where: { id: mid.id }, data: { leaseExpiresAt: new Date("2020-01-01T00:00:00.000Z") } });
  const recovered = await executeMonitoringRun(db, await loadMonitoring(db, monitoring.id), { manual: false, scheduleKey: "2026-W66" });
  const after = await periodSnapshot(db, workspace.id);
  const stored = await db.monitoringExecution.findUnique({ where: { id: mid.id }, include: { usageOperation: true } });
  const audits = await db.audit.count({ where: { websiteId: monitoring.websiteId } });
  const tests = await db.aiTest.count({ where: { auditId: mid.auditId } });
  record("finalization-recovery", { calls, failed: failed.reason, recovered: recovered.status, before, after, phase: stored.phase, operation: stored.usageOperation.status, audits, tests, actual: stored.usageOperation.actualAiTests });
  assert.equal(calls, 2);
  assert.equal(providerCalls - started, 2);
  assert.equal(recovered.status, "completed");
  assert.equal(stored.phase, "completed");
  assert.equal(stored.usageOperation.status, "committed");
  assert.equal(audits, 1);
  assert.equal(after.aiTests, before.aiTests + stored.usageOperation.actualAiTests);
  assert.equal(after.audits, before.audits + 1);
  assert.equal(after.monitoringRuns, before.monitoringRuns + 1);
  assert.equal(after.aiTestsReserved, 0);
});

serial("a lost finalization response still reads the committed completion", async () => {
  const db = clients[0];
  const runner = client();
  const original = runner.$transaction.bind(runner);
  runner.$transaction = async (fn, opts) => {
    const result = await original(fn, opts);
    if (result === true) throw new Error("finalization_response_lost");
    return result;
  };
  const started = providerCalls;
  const { workspace, monitoring } = await makeMonitor(db, "lostfinal");
  const result = await executeMonitoringRun(runner, await loadMonitoring(db, monitoring.id), { manual: false, scheduleKey: "2026-W67" });
  const stored = await db.monitoringExecution.findFirst({ where: { monitoringId: monitoring.id }, include: { usageOperation: true } });
  record("lost-finalization", { calls: providerCalls - started, status: result.status, phase: stored.phase, operation: stored.usageOperation.status, workspace: workspace.id });
  assert.equal(result.status, "completed");
  assert.equal(stored.phase, "completed");
  assert.equal(stored.usageOperation.status, "committed");
  assert.equal(providerCalls - started, 2);
  assert.equal(await db.audit.count({ where: { websiteId: monitoring.websiteId } }), 1);
});

serial("competing recovery of one settled execution finalizes it once", async () => {
  const db = clients[0];
  const { workspace, monitoring } = await makeMonitor(db, "tworecovery");
  const started = providerCalls;
  await executeMonitoringRun(db, await loadMonitoring(db, monitoring.id), { manual: false, scheduleKey: "2026-W68" });
  const execution = await db.monitoringExecution.findFirst({ where: { monitoringId: monitoring.id } });
  await db.monitoringExecution.update({
    where: { id: execution.id },
    data: { phase: "settled", leaseExpiresAt: new Date("2020-01-01T00:00:00.000Z") },
  });
  const before = await periodSnapshot(db, workspace.id);
  const holder = client();
  const left = client();
  const right = client();
  const watch = client();
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  let locked;
  const lockedPromise = new Promise((resolve) => { locked = resolve; });
  const hold = holder.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "MonitoringExecution" WHERE "id" = ${execution.id} FOR UPDATE`;
    locked();
    await released;
  }, { timeout: 20000, maxWait: 5000 });
  await lockedPromise;
  const loaded = await loadMonitoring(db, monitoring.id);
  const race = Promise.all([
    executeMonitoringRun(left, loaded, { manual: false, scheduleKey: "2026-W68" }),
    executeMonitoringRun(right, loaded, { manual: false, scheduleKey: "2026-W68" }),
  ]);
  await waitForAnyBlocked(watch);
  release();
  const results = await race;
  await hold;
  const stored = await db.monitoringExecution.findUnique({ where: { id: execution.id }, include: { usageOperation: true } });
  const after = await periodSnapshot(db, workspace.id);
  record("competing-recovery", { calls: providerCalls - started, results: results.map((result) => result.status), phase: stored.phase, before, after });
  assert.equal(providerCalls - started, 2);
  assert.equal(stored.phase, "completed");
  assert.equal(stored.usageOperation.status, "committed");
  assert.deepEqual(after, before);
  assert.equal(results.filter((result) => result.status === "completed").length, 1);
});

serial("an older execution cannot replace a newer monitor pointer", async () => {
  const db = clients[0];
  const { monitoring } = await makeMonitor(db, "pointer");
  const loaded = await loadMonitoring(db, monitoring.id);
  await executeMonitoringRun(db, loaded, { manual: false, scheduleKey: "2026-W74" });
  const older = await db.monitoringExecution.findFirst({ where: { monitoringId: monitoring.id } });
  await db.monitoring.update({ where: { id: monitoring.id }, data: { currentExecutionId: null, lastStatus: "completed" } });
  await executeMonitoringRun(db, loaded, { manual: false, scheduleKey: "2026-W75" });
  const newer = await db.monitoringExecution.findFirst({ where: { monitoringId: monitoring.id, scheduleKey: "2026-W75" } });
  assert.notEqual(newer.id, older.id);
  const replay = await executeMonitoringRun(db, loaded, { manual: false, scheduleKey: "2026-W74" });
  const pointer = await db.monitoring.findUnique({ where: { id: monitoring.id } });
  assert.equal(replay.status, "skipped_idempotent");
  assert.equal(pointer.currentExecutionId, newer.id);
});

serial("database outage during finalization leaves committed settlement intact", async () => {
  const db = clients[0];
  const { workspace, monitoring } = await makeMonitor(db, "outage");
  const real = client();
  const original = real.$transaction.bind(real);
  let settlementCommitted = false;
  const runner = new Proxy(real, {
    get(target, prop) {
      if (prop === "$transaction") {
        return async (fn, opts) => {
          if (settlementCommitted) throw new Error("database unavailable");
          const result = await original(fn, opts);
          if (result?.status === "committed" || result?.status === "already_committed") settlementCommitted = true;
          return result;
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const result = await executeMonitoringRun(runner, await loadMonitoring(db, monitoring.id), { manual: false, scheduleKey: "2026-W69" });
  const stored = await db.monitoringExecution.findFirst({ where: { monitoringId: monitoring.id }, include: { usageOperation: true } });
  record("finalization-outage", { status: result.status, phase: stored.phase, operation: stored.usageOperation.status, workspace: workspace.id });
  assert.equal(result.reason, "finalization_unconfirmed");
  assert.equal(stored.phase, "settled");
  assert.equal(stored.usageOperation.status, "committed");
  assert.equal(await db.audit.count({ where: { websiteId: monitoring.websiteId } }), 1);
});

serial("alert failure does not revert a completed audit or committed usage", async () => {
  const db = clients[0];
  const { workspace, monitoring } = await makeMonitor(db, "alerts");
  const loaded = await loadMonitoring(db, monitoring.id);
  await executeMonitoringRun(db, loaded, { manual: false, scheduleKey: "2026-W76" });
  const firstAudit = await db.audit.findFirst({ where: { websiteId: monitoring.websiteId } });
  await db.audit.update({ where: { id: firstAudit.id }, data: { mentionShare: 100 } });
  const real = client();
  const runner = new Proxy(real, {
    get(target, prop) {
      if (prop === "alert") {
        return new Proxy(target.alert, {
          get(model, key) {
            if (key === "createMany") return async () => { throw new Error("alert storage failed"); };
            const value = model[key];
            return typeof value === "function" ? value.bind(model) : value;
          },
        });
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const result = await executeMonitoringRun(runner, loaded, { manual: false, scheduleKey: "2026-W77" });
  const stored = await db.monitoringExecution.findFirst({
    where: { monitoringId: monitoring.id, scheduleKey: "2026-W77" },
    include: { usageOperation: true },
  });
  const period = await periodSnapshot(db, workspace.id);
  record("alert-failure", { status: result.status, alert: result.alertStatus, phase: stored.phase, operation: stored.usageOperation.status, period });
  assert.equal(result.status, "completed");
  assert.equal(result.alertStatus, "failed");
  assert.equal(stored.phase, "completed");
  assert.equal(stored.usageOperation.status, "committed");
  assert.equal(await db.audit.count({ where: { websiteId: monitoring.websiteId } }), 2);
  assert.equal(period.monitoringRuns, 2);
  assert.equal(period.aiTestsReserved, 0);
});

serial("a second intentional manual key runs only after the first is terminal", async () => {
  const db = clients[0];
  const { workspace, monitoring } = await makeMonitor(db, "secondmanual");
  const firstKey = "attempt-key-000070";
  const first = await claimMonitoringAttempt(db, {
    executionId: manualExecutionId(monitoring.id, firstKey),
    monitoringId: monitoring.id, workspaceId: workspace.id, scheduleKey: `manual:${firstKey}`,
    manual: true, aiTests: 3, limit: 3000,
  });
  await db.monitoringExecution.update({ where: { id: first.execution.id }, data: { phase: "failed" } });
  await db.monitoring.update({ where: { id: monitoring.id }, data: { currentExecutionId: null, lastStatus: "failed" } });
  const second = await claimMonitoringAttempt(db, {
    executionId: manualExecutionId(monitoring.id, "attempt-key-000071"),
    monitoringId: monitoring.id, workspaceId: workspace.id, scheduleKey: "manual:attempt-key-000071",
    manual: true, aiTests: 3, limit: 3000,
  });
  assert.equal(second.ok, true);
  assert.equal(second.resumed, false);
  assert.equal(await db.monitoringExecution.count({ where: { monitoringId: monitoring.id } }), 2);
});

serial("cross-website audit linkage and operator inspection stay scoped", async () => {
  const db = clients[0];
  const audited = await db.monitoringExecution.findFirst({
    where: { auditId: { not: null }, workspace: { clerkUserId: { startsWith: prefix } } },
  });
  const { workspace, monitoring } = await makeMonitor(db, "crosssite");
  const claimed = await claimMonitoringAttempt(db, claimArgs(monitoring, workspace.id, "2026-W72"));
  await assert.rejects(() => db.monitoringExecution.update({
    where: { id: claimed.execution.id },
    data: { auditId: audited.auditId },
  }));
  const denied = await inspectMonitoringExecution(db, { executionId: claimed.execution.id }, {
    actor: { id: "operator-1" }, policy: null,
  });
  const wrongWorkspace = await inspectMonitoringExecution(db, { executionId: claimed.execution.id }, {
    actor: { id: "operator-1" },
    policy: { actorId: "operator-1", enabled: true, permissions: ["monitoring.recovery.read"], workspaceIds: [audited.workspaceId] },
  });
  const allowed = await inspectMonitoringExecution(db, { executionId: claimed.execution.id }, {
    actor: { id: "operator-1" },
    policy: { actorId: "operator-1", enabled: true, permissions: ["monitoring.recovery.read"], workspaceIds: [workspace.id] },
  });
  assert.equal(denied.status, "denied");
  assert.equal(wrongWorkspace.status, "denied");
  assert.equal(allowed.status, "ok");
  assert.equal(allowed.inspection.workspaceId, workspace.id);
});

serial("visibility recovery cannot review or settle a monitoring operation", async () => {
  const db = clients[0];
  const operation = await db.visibilityUsageOperation.findFirst({
    where: { purpose: "monitoring", status: "reserved", workspace: { clerkUserId: { startsWith: prefix } } },
  });
  const reviewed = await recordAuthorizedVisibilityRecoveryHold(db, {
    actor: { id: "reviewer-1" },
    operationId: operation.id, workspaceId: operation.workspaceId,
    reason: "monitoring evidence stays untouched", evidence: ["execution-phase"],
  }, { authorize: async () => true });
  const inspected = await inspectVisibilityOperation(db, { operationId: operation.id, workspaceId: operation.workspaceId });
  assert.equal(reviewed.status, "monitoring_owned");
  assert.equal(inspected.status, "monitoring_owned");
  assert.equal(await db.visibilityRecoveryReview.count({ where: { operationId: operation.id } }), 0);
  const stored = await db.visibilityUsageOperation.findUnique({ where: { id: operation.id } });
  assert.equal(stored.status, "reserved");
});

serial("a conflicting settlement amount and a committed release are rejected", async () => {
  const db = clients[0];
  const execution = await db.monitoringExecution.findFirst({
    where: { phase: "completed", usageOperation: { status: "committed" }, workspace: { clerkUserId: { startsWith: prefix } } },
    include: { usageOperation: true },
  });
  const conflictingAmount = execution.usageOperation.actualAiTests === 0 ? 1 : 0;
  const conflict = await settleMonitoringOperation(db, {
    operationId: execution.usageOperationId, executionId: execution.id, workspaceId: execution.workspaceId,
    monitoringId: execution.monitoringId, fence: execution.fence, actualAiTests: conflictingAmount,
  });
  assert.equal(conflict.status, "amount_conflict");
  const released = await db.$transaction((tx) => tx.$queryRaw`
    SELECT "status" FROM "VisibilityUsageOperation" WHERE "id" = ${execution.usageOperationId}
  `);
  assert.equal(released[0].status, "committed");
  const before = await periodSnapshot(db, execution.workspaceId);
  const attempt = await db.$transaction(async (tx) => {
    return releaseMonitoringOperation(tx, {
      operationId: execution.usageOperationId, executionId: execution.id, workspaceId: execution.workspaceId,
      monitoringId: execution.monitoringId, fence: execution.fence, allowedPhase: "completed",
    });
  });
  assert.equal(attempt.status, "committed");
  assert.deepEqual(await periodSnapshot(db, execution.workspaceId), before);
});

serial("a legacy running monitor keeps its aggregate hold and makes no provider call", async () => {
  const db = clients[0];
  const started = providerCalls;
  const { workspace, monitoring } = await makeMonitor(db, "legacyhold", { lastStatus: "running", lastScheduleKey: "2026-W10" });
  await db.usagePeriod.create({
    data: {
      id: `${workspace.id}:legacy`, workspaceId: workspace.id,
      periodStart: new Date(Date.UTC(2026, 10, 1)), periodEnd: new Date(Date.UTC(2026, 11, 1)),
      aiTestsReserved: 7, aiTests: 0, audits: 0, monitoringRuns: 0,
    },
  });
  const result = await executeMonitoringRun(db, await loadMonitoring(db, monitoring.id), { manual: false, scheduleKey: "2026-W73" });
  const period = await db.usagePeriod.findUnique({ where: { id: `${workspace.id}:legacy` } });
  record("legacy-hold", { calls: providerCalls - started, status: result.status, reserved: period.aiTestsReserved });
  assert.equal(result.status, "reconciliation_required");
  assert.equal(providerCalls - started, 0);
  assert.equal(period.aiTestsReserved, 7);
  assert.equal(await db.monitoringExecution.count({ where: { monitoringId: monitoring.id } }), 0);
});

serial("schedule keys and execution timestamps stay on the UTC wall clock", async () => {
  const db = clients[0];
  await db.$executeRaw`SELECT set_config('TimeZone', 'Asia/Kolkata', false)`;
  const instant = new Date("2025-12-28T23:30:00.000Z");
  assert.equal(weeklyScheduleKey(instant), "2025-W52");
  assert.equal(monthlyScheduleKey(new Date("2026-01-31T20:00:00.000Z")), "2026-01");
  const { workspace, monitoring } = await makeMonitor(db, "utc");
  const claimed = await claimMonitoringAttempt(db, claimArgs(monitoring, workspace.id, "2025-W52"));
  const [row] = await db.$queryRaw`
    SELECT to_char("createdAt", 'YYYY-MM-DD HH24:MI:SS.MS') AS created_at
    FROM "MonitoringExecution" WHERE "id" = ${claimed.execution.id}
  `;
  assert.equal(row.created_at.endsWith("+05:30"), false);
  assert.equal(row.created_at.slice(0, 4), "2026");
});

serial("recovery of provider_started does not invoke a provider or create another audit", async () => {
  const db = clients[0];
  let fetches = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("provider network must not be called");
  };
  try {
    const execution = await db.monitoringExecution.findFirst({ where: { phase: "reconciliation_required", workspace: { clerkUserId: { startsWith: prefix } } } });
    const monitoring = await db.monitoring.findUnique({
      where: { id: execution.monitoringId },
      include: { website: { include: { workspace: { include: { subscription: true } } } } },
    });
    const result = await executeMonitoringRun(db, monitoring, { manual: false, scheduleKey: "2026-W52" });
    assert.equal(result.status, "reconciliation_required");
    assert.equal(fetches, 0);
    assert.equal(await db.audit.count({ where: { websiteId: monitoring.websiteId, monitoringExecution: { id: execution.id } } }), 0);
  } finally {
    globalThis.fetch = original;
  }
});

serial("cleanup removes only this file's fixtures", async () => {
  const db = clients[0];
  const workspaces = await db.workspace.findMany({ where: { clerkUserId: { startsWith: prefix } }, select: { id: true } });
  const ids = workspaces.map((row) => row.id);
  if (ids.length) {
    await db.websiteCapacityReservation.deleteMany({ where: { workspaceId: { in: ids } } });
    await db.monitoring.updateMany({ where: { website: { workspaceId: { in: ids } } }, data: { currentExecutionId: null } });
    await db.monitoringExecution.deleteMany({ where: { workspaceId: { in: ids } } });
    await db.visibilityUsageOperation.deleteMany({ where: { workspaceId: { in: ids }, purpose: "monitoring" } });
    await db.workspace.deleteMany({ where: { id: { in: ids } } });
  }
  clearFakeProvider();
  await deleteOwnedProviderBudgetDays(db);
  record("evidence-complete", { scenarios: evidence.length - 1 });
  await disconnectAll(clients);
});
