/**
 * Durable visibility settlement checks for migration 23.
 * Not part of npm test. Do not execute until migration 23 has been
 * separately reviewed and applied to the isolated RC1 database.
 *
 * Target: PostgreSQL 18.6, 127.0.0.1:55432, agenticaso_rc1_verification.
 * Fixture namespace: rc1visibilitydur_. Providers are mocked.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { assertApprovedMigrationBytes, assertApprovedStoredChecksum } from "../migration-checksum.js";
import { runVisibilityAuditV2 as runVisibilityAuditWithSharedBudgetDay } from "../../ai/visibility-v2.js";
import { releaseVisibilityOperation, reserveVisibilityOperation } from "../../billing/visibility-reservation.js";
import { settleVisibilityOperation } from "../../billing/visibility-settlement.js";
import { claimVisibilityProviderStart, countTrustedVisibilityResults, visibilityOperationId, visibilityRequestFingerprint } from "../../billing/visibility-durable.js";
import { utcTimestamp } from "../utc-timestamp.js";
import { runVisibilityAuditTool } from "../../mcp/tools/run-visibility-audit.js";
import { verifyProtectionCatalog } from "../migration-safety-gate.js";
import { getOrCreateWorkspace } from "../ownership.js";
import { persistCompletedAudit } from "../persist.js";
import { approvedMigrationCount, assertApprovedDatabase, disconnectAll, openApprovedPostgresClient, postgresTargetMode, serial } from "../../testing/rc1-postgres-entry.mjs";
import { withMockedProviderExecution } from "../../testing/mocked-provider-execution.js";
import {
  deleteOwnedProviderBudgetDays,
  isolateProviderBudget,
  runWithOwnedBudgetDay,
} from "../../testing/rc1-budget-isolation.mjs";

const clients = [];
const prefix = `rc1visibilitydur_${Date.now().toString(36)}`;
const client = () => {
  const db = isolateProviderBudget(openApprovedPostgresClient());
  clients.push(db);
  return db;
};

function runVisibilityAuditV2(input, deps) {
  return withMockedProviderExecution(() => runWithOwnedBudgetDay(() => runVisibilityAuditWithSharedBudgetDay(input, deps)));
}

function runVisibilityAuditV2WithCurrentFlags(input, deps) {
  return runWithOwnedBudgetDay(() => runVisibilityAuditWithSharedBudgetDay(input, deps));
}
const db = () => clients[0];
const KEY = "visibility-durable-pg-01";

let retainedBaseline = null;

function assertRetainedFloor(actual) {
  assert.equal(Number(actual.audits), 0);
  assert.ok(Number(actual.workspaces) >= 21);
  assert.ok(Number(actual.websites) >= 21);
  assert.ok(Number(actual.monitors) >= 21);
  assert.ok(Number(actual.executions) >= 17);
  assert.ok(Number(actual.operations) >= 19);
  assert.ok(Number(actual.periods) >= 19);
  assert.ok(Number(actual.reviews) >= 19);
  assert.ok(Number(actual.visibility_reviews) >= 2);
  assert.ok(Number(actual.grant_audits) >= 73);
}

function assertOpeningBaseline(actual) {
  if (postgresTargetMode() === "local") {
    assertRetainedFloor(actual);
    return;
  }
  assert.equal(Number(actual.audits), 0);
}

function barrier(tasks) {
  let ready = 0;
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  return Promise.all(tasks.map(async (task) => {
    ready += 1;
    if (ready === tasks.length) open();
    await gate;
    return task();
  }));
}

async function counts(connection = db()) {
  const [row] = await connection.$queryRaw`
    SELECT
      (SELECT count(*)::int FROM "Workspace") AS workspaces,
      (SELECT count(*)::int FROM "Website") AS websites,
      (SELECT count(*)::int FROM "Monitoring") AS monitors,
      (SELECT count(*)::int FROM "MonitoringExecution") AS executions,
      (SELECT count(*)::int FROM "VisibilityUsageOperation") AS operations,
      (SELECT count(*)::int FROM "UsagePeriod") AS periods,
      (SELECT count(*)::int FROM "MonitoringRecoveryReview") AS reviews,
      (SELECT count(*)::int FROM "VisibilityRecoveryReview") AS visibility_reviews,
      (SELECT count(*)::int FROM "VisibilityRecoveryGrantAudit") AS grant_audits,
      (SELECT count(*)::int FROM "Audit") AS audits
  `;
  return row;
}

function sameCounts(actual, expected) {
  return Object.entries(expected).every(([key, value]) => Number(actual[key]) === value);
}

const providers = async () => ["openai", "perplexity", "gemini"].map((provider) => ({
  provider, model: "m", answer: "Persist", brandMentioned: true,
}));

function input(workspace, domain, key) {
  return {
    url: `https://${domain}`,
    brand: "Persist",
    question: "best persist tool",
    idempotencyKey: key,
    clerkUserId: workspace.clerkUserId,
    workspace,
    entitlements: { planId: "pro", isPaid: true, entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 5 } },
    usage: { aiTests: 0, aiTestsEffective: 0, audits: 0, monitoringRuns: 0 },
    prisma: db(),
  };
}

const deps = {
  siteSignals: async () => ({ ok: true, title: "T", desc: "D", h1: "H", bodyText: "body" }),
  runAllProviders: providers,
};

serial("migration 23 ownership, index, and retained baseline", async () => {
  const identity = await assertApprovedDatabase(client(), { expectedMigrations: approvedMigrationCount() });
  assert.equal(identity.migrations, approvedMigrationCount());
  const catalog = await verifyProtectionCatalog(db());
  assert.equal(catalog.foreignKeys.length, 8);
  const [index] = await db().$queryRaw`
    SELECT indisunique AS "unique", indisvalid AS valid
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    WHERE c.relname = 'VisibilityUsageOperation_one_unresolved_workspace'
  `;
  assert.equal(index.unique, true);
  assert.equal(index.valid, true);
  const [checks] = await db().$queryRaw`
    SELECT count(*)::int AS checks
    FROM pg_constraint
    WHERE conname IN (
      'VisibilityUsageOperation_audit_pair_check',
      'VisibilityUsageOperation_fingerprint_check',
      'VisibilityUsageOperation_audit_owner_fkey',
      'VisibilityUsageOperation_website_owner_fkey'
    )
  `;
  assert.equal(checks.checks, 4);
  const sql = readFileSync(path.join("prisma/migrations/20261130153000_visibility_durable_settlement/migration.sql"));
  const [applied] = await db().$queryRaw`
    SELECT checksum FROM "_prisma_migrations"
    WHERE migration_name = '20261130153000_visibility_durable_settlement'
  `;
  assertApprovedMigrationBytes("20261130153000_visibility_durable_settlement", sql);
  assertApprovedStoredChecksum("20261130153000_visibility_durable_settlement", applied.checksum);
  retainedBaseline = await counts();
  assertOpeningBaseline(retainedBaseline);
});

serial("concurrent identical requests reserve once and a different request stays blocked", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_race` });
  const operationId = visibilityOperationId(workspace.id, KEY);
  const fingerprint = visibilityRequestFingerprint({
    url: `https://${prefix}.example.com`, brand: "Persist", questions: ["best persist tool"],
  });
  const left = client();
  const right = client();
  const results = await barrier([
    () => reserveVisibilityOperation(left, { operationId, workspaceId: workspace.id, aiTests: 3, requestFingerprint: fingerprint }),
    () => reserveVisibilityOperation(right, { operationId, workspaceId: workspace.id, aiTests: 3, requestFingerprint: fingerprint }),
  ]);
  assert.deepEqual(results.map((item) => item.status).sort(), ["reserved", "reserved"]);
  const period = await db().usagePeriod.findFirst({ where: { workspaceId: workspace.id } });
  assert.equal(period.aiTestsReserved, 3);
  const blocked = await reserveVisibilityOperation(db(), {
    operationId: visibilityOperationId(workspace.id, "visibility-durable-pg-02"),
    workspaceId: workspace.id,
    aiTests: 3,
    requestFingerprint: visibilityRequestFingerprint({
      url: `https://${prefix}-other.example.com`, brand: "Other", questions: ["other question"],
    }),
  });
  assert.equal(blocked.status, "workspace_busy");
  assert.equal(await db().visibilityUsageOperation.count({ where: { workspaceId: workspace.id } }), 1);
});

serial("fingerprint conflicts and other workspaces cannot reuse the operation", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_finger` });
  const other = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_other` });
  const domain = `${prefix}-finger.example.com`;
  let calls = 0;
  const result = await runVisibilityAuditV2(input(workspace, domain, "visibility-durable-pg-03"), {
    ...deps,
    runAllProviders: async () => { calls += 1; return providers(); },
  });
  assert.equal(result.payload.usage.billingStatus, "confirmed");
  assert.equal(calls, 1);
  const conflict = await runVisibilityAuditV2({
    ...input(workspace, domain, "visibility-durable-pg-03"),
    brand: "Different",
  }, deps);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.body.code, "idempotency_conflict");
  assert.equal(calls, 1);
  const hidden = await runVisibilityAuditV2(input(other, domain, "visibility-durable-pg-03"), {
    ...deps,
    runAllProviders: async () => { calls += 1; return providers(); },
  });
  assert.equal(hidden.payload.persistence.auditId === result.payload.persistence.auditId, false);
  assert.equal(calls, 2);
});

serial("an unstarted reservation releases and a provider-started reservation is held", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_release` });
  const operationId = visibilityOperationId(workspace.id, "visibility-durable-pg-04");
  await reserveVisibilityOperation(db(), {
    operationId,
    workspaceId: workspace.id,
    aiTests: 3,
    requestFingerprint: "a".repeat(64),
  });
  assert.equal((await releaseVisibilityOperation(db(), { operationId, workspaceId: workspace.id })).status, "released");
  const heldId = visibilityOperationId(workspace.id, "visibility-durable-pg-05");
  await reserveVisibilityOperation(db(), {
    operationId: heldId,
    workspaceId: workspace.id,
    aiTests: 3,
    requestFingerprint: "b".repeat(64),
  });
  await db().visibilityUsageOperation.update({
    where: { id: heldId },
    data: { providerStartedAt: new Date("2026-11-30T00:00:00.000Z") },
  });
  assert.equal((await releaseVisibilityOperation(db(), { operationId: heldId, workspaceId: workspace.id })).status, "under_review");
  const period = await db().usagePeriod.findFirst({ where: { workspaceId: workspace.id } });
  assert.equal(period.aiTestsReserved, 3);
});

serial("provider start and release cannot both win the same reservation", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_race_release` });
  const operationId = visibilityOperationId(workspace.id, "visibility-durable-pg-race");
  const fingerprint = "c".repeat(64);
  await reserveVisibilityOperation(db(), {
    operationId, workspaceId: workspace.id, aiTests: 3, requestFingerprint: fingerprint,
  });
  const left = client();
  const right = client();
  const [started, released] = await barrier([
    () => claimVisibilityProviderStart(left, { operationId, workspaceId: workspace.id, requestFingerprint: fingerprint }),
    () => releaseVisibilityOperation(right, { operationId, workspaceId: workspace.id }),
  ]);
  const operation = await db().visibilityUsageOperation.findUnique({ where: { id: operationId } });
  const period = await db().usagePeriod.findFirst({ where: { workspaceId: workspace.id } });
  const authorized = started.status === "authorized";
  const didRelease = released.status === "released";
  assert.equal(authorized && didRelease, false);
  if (authorized) {
    assert.equal(operation.status, "reserved");
    assert.equal(operation.providerStartedAt != null, true);
    assert.equal(period.aiTestsReserved, 3);
    assert.equal(released.status, "under_review");
  } else {
    assert.equal(operation.status, "released");
    assert.equal(operation.providerStartedAt, null);
    assert.equal(period.aiTestsReserved, 0);
    assert.notEqual(started.status, "authorized");
  }
  assert.equal(await db().audit.count({ where: { website: { workspaceId: workspace.id } } }), 0);
});

serial("audit linkage and settlement are recoverable without another provider run", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_settle` });
  let calls = 0;
  const result = await runVisibilityAuditV2(input(workspace, `${prefix}-settle.example.com`, "visibility-durable-pg-06"), {
    ...deps,
    runAllProviders: async () => { calls += 1; return providers(); },
    getPreviousCompletedAudit: async () => { throw new Error("comparison unavailable"); },
  });
  assert.equal(result.payload.persistence.saved, true);
  assert.equal(result.payload.persistence.comparison, "unavailable");
  assert.equal(result.payload.usage.billingStatus, "confirmed");
  assert.equal(result.payload.usage.aiTestsCharged, 3);
  assert.equal(calls, 1);
  const replay = await runVisibilityAuditV2(input(workspace, `${prefix}-settle.example.com`, "visibility-durable-pg-06"), {
    ...deps,
    runAllProviders: async () => { calls += 1; return providers(); },
  });
  assert.equal(replay.payload.usage.billingStatus, "confirmed");
  assert.equal(calls, 1);
  const period = await db().usagePeriod.findFirst({ where: { workspaceId: workspace.id } });
  assert.equal(period.aiTests, 3);
  assert.equal(period.audits, 1);
  assert.equal(period.aiTestsReserved, 0);
  const operation = await db().visibilityUsageOperation.findFirst({ where: { workspaceId: workspace.id } });
  const conflict = await settleVisibilityOperation(db(), {
    operationId: operation.id, workspaceId: workspace.id, actualAiTests: 1,
  });
  assert.equal(conflict.status, "amount_conflict");
  assert.equal(period.aiTests, 3);
});

serial("a rolled-back audit and a lost acknowledgement keep the provider-started hold", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_hold` });
  const failing = new Proxy(db(), {
    get(target, prop, receiver) {
      if (prop === "$transaction") {
        return (fn, ...args) => target.$transaction(async (tx) => fn(new Proxy(tx, {
          get(txTarget, txProp, txReceiver) {
            if (txProp !== "audit") return Reflect.get(txTarget, txProp, txReceiver);
            return new Proxy(txTarget.audit, {
              get(model, method) {
                if (method === "create") return async () => { throw Object.assign(new Error("audit failed"), { code: "audit_write_failed" }); };
                const value = model[method];
                return typeof value === "function" ? value.bind(model) : value;
              },
            });
          },
        })), ...args);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const rolled = await runVisibilityAuditV2({
    ...input(workspace, `${prefix}-hold.example.com`, "visibility-durable-pg-07"),
    prisma: failing,
  }, deps);
  assert.equal(rolled.payload.persistence.error, "persist_failed");
  assert.equal(rolled.payload.usage.billingStatus, "under_review");
  const held = await db().visibilityUsageOperation.findFirst({ where: { workspaceId: workspace.id, status: "reserved" } });
  assert.equal(held.providerStartedAt != null, true);
  assert.equal(held.auditId, null);
  const lostWorkspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_lost` });
  const lostAck = new Proxy(db(), {
    get(target, prop, receiver) {
      if (prop === "$transaction") {
        return async (fn, ...args) => {
          const result = await target.$transaction(fn, ...args);
          const saved = await target.audit.count({ where: { website: { workspaceId: lostWorkspace.id } } });
          if (saved > 0) throw Object.assign(new Error("commit acknowledgement lost"), { code: "P2028" });
          return result;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const lost = await runVisibilityAuditV2({
    ...input(lostWorkspace, `${prefix}-lost.example.com`, "visibility-durable-pg-08"),
    prisma: lostAck,
  }, deps);
  assert.equal(lost.payload.usage.billingStatus, "unconfirmed");
  const period = await db().usagePeriod.findFirst({ where: { workspaceId: lostWorkspace.id } });
  assert.equal(period.aiTestsReserved > 0, true);
  assert.equal(await db().audit.count({ where: { website: { workspaceId: lostWorkspace.id } } }), 1);
  assert.equal(await db().audit.count({ where: { website: { workspaceId: workspace.id } } }), 0);
});

serial("monitoring-owned operations and legacy periods are not released by visibility settlement", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_monitor` });
  const period = await db().usagePeriod.create({
    data: {
      workspaceId: workspace.id,
      periodStart: new Date(Date.UTC(2099, 0, 1)),
      periodEnd: new Date(Date.UTC(2099, 1, 1)),
      aiTestsReserved: 4,
    },
  });
  const operation = await db().visibilityUsageOperation.create({
    data: {
      id: `${prefix}_monitoring`,
      workspaceId: workspace.id,
      usagePeriodId: period.id,
      reservedAiTests: 4,
      purpose: "monitoring",
      status: "reserved",
    },
  });
  assert.equal((await settleVisibilityOperation(db(), {
    operationId: operation.id, workspaceId: workspace.id, actualAiTests: 1,
  })).status, "monitoring_owned");
  assert.equal((await releaseVisibilityOperation(db(), {
    operationId: operation.id, workspaceId: workspace.id,
  })).status, "monitoring_owned");
  const unchanged = await db().usagePeriod.findUnique({ where: { id: period.id } });
  assert.equal(unchanged.aiTestsReserved, 4);
  assert.equal(unchanged.aiTests, 0);
  await persistCompletedAudit(db(), {
    clerkUserId: workspace.clerkUserId,
    v2Payload: {
      domain: `${prefix}-legacy.example.com`,
      websiteUrl: `https://${prefix}-legacy.example.com`,
      brand: "Legacy",
      byQuestion: [{ query: "legacy", providers: [{ provider: "openai", model: "m", answer: "Legacy", brandMentioned: true }] }],
      intelligence: {},
    },
  });
  assert.equal((await db().usagePeriod.findUnique({ where: { id: period.id } })).aiTestsReserved, 4);
});

function resultSet(rows) {
  return async () => rows;
}

serial("trusted evidence, privacy mode, and zero-charge completion stay on the production path", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_evidence` });
  const domain = `${prefix}-evidence.example.com`;
  let calls = 0;
  const previous = process.env.STORE_RAW_ANSWERS;
  process.env.STORE_RAW_ANSWERS = "false";
  try {
    const billed = await runVisibilityAuditV2(input(workspace, domain, "visibility-durable-pg-evidence"), {
      ...deps,
      runAllProviders: async () => {
        calls += 1;
        return [
          { provider: "openai", model: "m", answer: "Persist", question: "best persist tool", brandMentioned: true },
          { provider: "openai", model: "m", answer: "Persist again", question: "best persist tool", brandMentioned: true },
          { provider: "perplexity", model: "m", answer: " ", question: "best persist tool" },
          { provider: "gemini", model: "m", answer: "skip", question: "best persist tool", error: "failed" },
          { provider: "other", model: "m", answer: "skip", question: "best persist tool", meta: { providerCalled: false } },
        ];
      },
    });
    assert.equal(countTrustedVisibilityResults({
      byQuestion: [{ query: "best persist tool", providers: [
        { provider: "openai", answer: "Persist" },
        { provider: "openai", answer: "Persist again" },
        { provider: "perplexity", answer: " " },
        { provider: "gemini", answer: "skip", error: "failed" },
        { provider: "other", answer: "skip", meta: { providerCalled: false } },
      ] }],
    }), 1);
    assert.equal(billed.payload.usage.aiTestsCharged, 1);
    assert.equal(calls, 1);
    const operation = await db().visibilityUsageOperation.findFirst({ where: { workspaceId: workspace.id } });
    assert.equal(operation.billableAiTests, 1);
    const stored = await db().aiTest.findMany({ where: { auditId: operation.auditId } });
    assert.ok(stored.length >= 1);
    assert.ok(stored.every((row) => row.answer == null));
    const replay = await runVisibilityAuditV2(input(workspace, domain, "visibility-durable-pg-evidence"), {
      ...deps,
      siteSignals: async () => { throw new Error("replay fetched the website"); },
      runAllProviders: async () => { calls += 1; return providers(); },
    });
    assert.equal(replay.payload.usage.billingStatus, "confirmed");
    assert.equal(replay.payload.usage.aiTestsCharged, 1);
    assert.equal(calls, 1);
    const after = await db().visibilityUsageOperation.findUnique({ where: { id: operation.id } });
    assert.equal(after.billableAiTests, 1);
    assert.equal(after.auditId, operation.auditId);
  } finally {
    if (previous === undefined) delete process.env.STORE_RAW_ANSWERS;
    else process.env.STORE_RAW_ANSWERS = previous;
  }
});

serial("zero evidence completes and missing or excessive evidence cannot charge", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_zero` });
  let calls = 0;
  const zero = await runVisibilityAuditV2(input(workspace, `${prefix}-zero.example.com`, "visibility-durable-pg-zero"), {
    ...deps,
    runAllProviders: async () => { calls += 1; return [{ provider: "openai", model: "m", answer: "", question: "best persist tool" }]; },
  });
  assert.equal(zero.payload.usage.billingStatus, "confirmed");
  assert.equal(zero.payload.usage.aiTestsCharged, 0);
  assert.equal(calls, 1);
  const period = await db().usagePeriod.findFirst({ where: { workspaceId: workspace.id } });
  assert.equal(period.aiTests, 0);
  assert.equal(period.audits, 1);
  assert.equal(period.aiTestsReserved, 0);
  assert.equal(period.monitoringRuns, 0);
  const historical = await db().visibilityUsageOperation.create({
    data: {
      id: `${prefix}_historical`,
      workspaceId: workspace.id,
      usagePeriodId: period.id,
      reservedAiTests: 3,
      purpose: "visibility",
      status: "reserved",
    },
  });
  assert.equal((await settleVisibilityOperation(db(), {
    operationId: historical.id, workspaceId: workspace.id, actualAiTests: 1,
  })).status, "evidence_missing");
  const unchanged = await db().usagePeriod.findUnique({ where: { id: period.id } });
  assert.equal(unchanged.aiTests, 0);
  assert.equal(unchanged.aiTestsReserved, 0);
  assert.equal(unchanged.monitoringRuns, 0);
  await db().visibilityUsageOperation.delete({ where: { id: historical.id } });
  const over = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_over` });
  const tooMany = await runVisibilityAuditV2(input(over, `${prefix}-over.example.com`, "visibility-durable-pg-over"), {
    ...deps,
    runAllProviders: resultSet([
      { provider: "openai", model: "m", answer: "A", question: "best persist tool" },
      { provider: "perplexity", model: "m", answer: "B", question: "best persist tool" },
      { provider: "gemini", model: "m", answer: "C", question: "best persist tool" },
      { provider: "extra", model: "m", answer: "D", question: "best persist tool" },
    ]),
  });
  assert.equal(tooMany.payload.persistence.error, "persist_failed");
  assert.equal(await db().audit.count({ where: { website: { workspaceId: over.id } } }), 0);
  const held = await db().visibilityUsageOperation.findFirst({ where: { workspaceId: over.id } });
  assert.equal(held.status, "reserved");
  assert.equal(held.auditId, null);
  assert.equal(held.billableAiTests, null);
});

serial("provider-start acknowledgement loss and stored evidence survive replay", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_ack` });
  const domain = `${prefix}-ack.example.com`;
  const key = "visibility-durable-pg-ack1";
  const operationId = visibilityOperationId(workspace.id, key);
  const fingerprint = visibilityRequestFingerprint({
    url: `https://${domain}`, brand: "Persist", questions: ["best persist tool"],
  });
  await reserveVisibilityOperation(db(), {
    operationId, workspaceId: workspace.id, aiTests: 3, requestFingerprint: fingerprint,
  });
  const losing = new Proxy(db(), {
    get(target, prop, receiver) {
      if (prop === "$transaction") {
        return async (fn, ...args) => {
          const result = await target.$transaction(fn, ...args);
          const error = new Error("marker acknowledgement lost");
          error.code = "P2028";
          throw error;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  let calls = 0;
  const lost = await claimVisibilityProviderStart(losing, {
    operationId, workspaceId: workspace.id, requestFingerprint: fingerprint,
  });
  assert.equal(lost.status, "unconfirmed");
  const marked = await db().visibilityUsageOperation.findUnique({ where: { id: operationId } });
  assert.ok(marked.providerStartedAt);
  const started = await claimVisibilityProviderStart(db(), {
    operationId, workspaceId: workspace.id, requestFingerprint: fingerprint,
  });
  assert.equal(started.status, "under_review");
  const again = await runVisibilityAuditV2(input(workspace, domain, key), {
    ...deps,
    runAllProviders: async () => { calls += 1; return providers(); },
  });
  assert.equal(again.payload.usage.billingStatus, "under_review");
  assert.equal(calls, 0);
});

serial("replay stays available without a new provider call when later gates would block a new request", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_replay` });
  const domain = `${prefix}-replay.example.com`;
  const key = "visibility-durable-pg-replay";
  let calls = 0;
  let fetches = 0;
  const saved = await runVisibilityAuditV2(input(workspace, domain, key), {
    ...deps,
    siteSignals: async () => { fetches += 1; return { ok: true, title: "T", desc: "D", h1: "H", bodyText: "body" }; },
    runAllProviders: async () => { calls += 1; return providers(); },
  });
  assert.equal(saved.payload.usage.aiTestsCharged, 3);
  const blockedPlan = {
    planId: "free",
    isPaid: false,
    entitlements: { aiTestsPerMonth: 0, buyerQuestions: 1, websites: 0 },
  };
  const gates = [
    ["allowance", { entitlements: blockedPlan }],
    ["website-slot", { entitlements: blockedPlan }],
    ["unreachable", {}],
    ["execution-disabled", {}],
    ["kill-switch", {}],
    ["invalid-provider-config", {}],
    ["credentials-absent", {}],
  ];
  for (const [name, override] of gates) {
    const previousExecution = process.env.AI_PROVIDER_EXECUTION;
    const previousKill = process.env.AI_PROVIDER_KILL_SWITCH;
    const previousFake = process.env.RC1_FAKE_PROVIDER_ONLY;
    const previousMaxCalls = process.env.AI_PROVIDER_MAX_CALLS_PER_SCAN;
    try {
      if (name === "execution-disabled") {
        delete process.env.AI_PROVIDER_EXECUTION;
        delete process.env.AI_PROVIDER_KILL_SWITCH;
      }
      if (name === "kill-switch") process.env.AI_PROVIDER_KILL_SWITCH = "on";
      if (name === "invalid-provider-config") {
        process.env.RC1_FAKE_PROVIDER_ONLY = "1";
        process.env.AI_PROVIDER_EXECUTION = "enabled";
        process.env.AI_PROVIDER_MAX_CALLS_PER_SCAN = "0";
      }
      if (name === "credentials-absent") {
        delete process.env.OPENAI_API_KEY;
        delete process.env.PERPLEXITY_API_KEY;
        delete process.env.GEMINI_API_KEY;
      }
      const replay = await runVisibilityAuditV2WithCurrentFlags({
        ...input(workspace, domain, key),
        ...override,
      }, {
        ...deps,
        siteSignals: async () => { fetches += 1; throw new Error(`${name} fetched the website`); },
        runAllProviders: async () => { calls += 1; return providers(); },
      });
      assert.equal(replay.payload.usage.billingStatus, "confirmed", name);
      assert.equal(replay.payload.usage.aiTestsCharged, 3, name);
    } finally {
      if (previousExecution === undefined) delete process.env.AI_PROVIDER_EXECUTION;
      else process.env.AI_PROVIDER_EXECUTION = previousExecution;
      if (previousKill === undefined) delete process.env.AI_PROVIDER_KILL_SWITCH;
      else process.env.AI_PROVIDER_KILL_SWITCH = previousKill;
      if (previousFake === undefined) delete process.env.RC1_FAKE_PROVIDER_ONLY;
      else process.env.RC1_FAKE_PROVIDER_ONLY = previousFake;
      if (previousMaxCalls === undefined) delete process.env.AI_PROVIDER_MAX_CALLS_PER_SCAN;
      else process.env.AI_PROVIDER_MAX_CALLS_PER_SCAN = previousMaxCalls;
    }
  }
  assert.equal(calls, 1);
  assert.equal(fetches, 1);
  const fresh = await runVisibilityAuditV2({
    ...input(workspace, `${prefix}-new.example.com`, "visibility-durable-pg-newreq"),
    entitlements: blockedPlan,
  }, deps);
  assert.equal(fresh.ok, false);
  assert.equal(fresh.status, 402);
  const tool = await runVisibilityAuditTool({
    workspace,
    db: db(),
    entitlements: input(workspace, domain, key).entitlements,
    billing: { usage: { aiTests: 0, audits: 0, monitoringRuns: 0 } },
    visibilityAudit: {
      ...deps,
      siteSignals: async () => { fetches += 1; throw new Error("mcp replay fetched the website"); },
      runAllProviders: async () => { calls += 1; return providers(); },
    },
  }, { url: `https://${domain}`, brand: "Persist", question: "best persist tool", idempotencyKey: key });
  assert.equal(tool.isError, undefined);
  assert.equal(calls, 1);
  const unauthorized = await runVisibilityAuditTool({ db: db(), workspace: {} }, {
    url: `https://${domain}`, brand: "Persist", question: "best persist tool", idempotencyKey: key,
  });
  assert.equal(unauthorized.isError, true);
  const limited = await runVisibilityAuditTool({
    workspace, db: db(), auditLimit: 1,
    entitlements: input(workspace, domain, key).entitlements,
    visibilityAudit: deps,
  }, { url: `https://${domain}`, brand: "Persist", question: "best persist tool", idempotencyKey: key });
  assert.equal(limited.isError, true);
  assert.equal(calls, 1);
});

serial("provider start stores a UTC timestamp under UTC and Asia/Kolkata sessions", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_clock` });
  const period = await db().usagePeriod.findFirst({ where: { workspaceId: workspace.id } });
  const operationId = visibilityOperationId(workspace.id, "visibility-durable-pg-clock");
  const fingerprint = "e".repeat(64);
  await reserveVisibilityOperation(db(), {
    operationId, workspaceId: workspace.id, aiTests: 3, requestFingerprint: fingerprint,
  });
  await db().$executeRawUnsafe(`SET TIME ZONE 'Asia/Kolkata'`);
  const before = Date.now();
  const claimed = await claimVisibilityProviderStart(db(), {
    operationId, workspaceId: workspace.id, requestFingerprint: fingerprint,
  });
  assert.equal(claimed.status, "authorized");
  const [stored] = await db().$queryRaw`
    SELECT "providerStartedAt"::text AS started, "periodStart"::text AS period_start
    FROM "VisibilityUsageOperation" op
    JOIN "UsagePeriod" period ON period.id = op."usagePeriodId"
    WHERE op.id = ${operationId}
  `;
  await db().$executeRawUnsafe(`SET TIME ZONE 'UTC'`);
  const [reread] = await db().$queryRaw`
    SELECT "providerStartedAt"::text AS started
    FROM "VisibilityUsageOperation" WHERE id = ${operationId}
  `;
  const storedUtc = Date.parse(`${stored.started.replace(" ", "T")}Z`);
  assert.ok(Math.abs(storedUtc - before) < 5000);
  assert.equal(reread.started, stored.started);
  assert.equal(stored.period_start.startsWith(`${new Date().toISOString().slice(0, 7)}-01 00:00:00`), true);
});

serial("production writers leave linked identity in place while the database trigger freezes evidence", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_mutate` });
  const domain = `${prefix}-mutate.example.com`;
  await runVisibilityAuditV2(input(workspace, domain, "visibility-durable-pg-mutate"), deps);
  const operation = await db().visibilityUsageOperation.findFirst({ where: { workspaceId: workspace.id } });
  const before = {
    auditId: operation.auditId,
    fingerprint: operation.requestFingerprint,
    reserved: operation.reservedAiTests,
    billable: operation.billableAiTests,
    workspaceId: operation.workspaceId,
  };
  assert.equal((await claimVisibilityProviderStart(db(), {
    operationId: operation.id, workspaceId: workspace.id, requestFingerprint: operation.requestFingerprint,
  })).status, "committed");
  assert.equal((await releaseVisibilityOperation(db(), {
    operationId: operation.id, workspaceId: workspace.id,
  })).status, "committed");
  await assert.rejects(persistCompletedAudit(db(), {
    clerkUserId: workspace.clerkUserId,
    v2Payload: {
      domain, websiteUrl: `https://${domain}`, brand: "Persist",
      byQuestion: [{ query: "best persist tool", providers: [{ provider: "openai", model: "m", answer: "Persist", brandMentioned: true }] }],
      intelligence: {},
    },
    operationLink: {
      operationId: operation.id,
      workspaceId: workspace.id,
      requestFingerprint: operation.requestFingerprint,
      billableAiTests: operation.billableAiTests,
    },
  }), /operation_link_rejected/);
  const afterWriters = await db().visibilityUsageOperation.findUnique({ where: { id: operation.id } });
  assert.equal(afterWriters.auditId, before.auditId);
  assert.equal(afterWriters.requestFingerprint, before.fingerprint);
  assert.equal(afterWriters.reservedAiTests, before.reserved);
  assert.equal(afterWriters.billableAiTests, before.billable);
  assert.equal(afterWriters.workspaceId, before.workspaceId);
  await assert.rejects(db().$executeRaw`
    UPDATE "VisibilityUsageOperation"
    SET "billableAiTests" = "billableAiTests" + 1
    WHERE id = ${operation.id}
  `, /visibility_billing_evidence_replacement/);
  await db().$executeRaw`
    UPDATE "VisibilityUsageOperation"
    SET "requestFingerprint" = ${"f".repeat(64)}
    WHERE id = ${operation.id}
  `;
  const databaseChanged = await db().visibilityUsageOperation.findUnique({ where: { id: operation.id } });
  assert.equal(databaseChanged.requestFingerprint, "f".repeat(64));
  assert.equal(databaseChanged.auditId, before.auditId);
  assert.equal(databaseChanged.billableAiTests, before.billable);
});

serial("cleanup removes only this durable visibility namespace", async () => {
  const workspaces = await db().workspace.findMany({
    where: { clerkUserId: { startsWith: prefix } }, select: { id: true },
  });
  const ids = workspaces.map((row) => row.id);
  if (ids.length) {
    await db().websiteCapacityReservation.deleteMany({ where: { workspaceId: { in: ids } } });
    await db().technicalReport.deleteMany({ where: { workspaceId: { in: ids } } });
    await db().monitoring.updateMany({ where: { website: { workspaceId: { in: ids } } }, data: { currentExecutionId: null } });
    await db().monitoringExecution.deleteMany({ where: { workspaceId: { in: ids } } });
    await db().visibilityUsageOperation.deleteMany({ where: { workspaceId: { in: ids } } });
    await db().workspace.deleteMany({ where: { id: { in: ids } } });
  }
  assert.equal(sameCounts(await counts(), retainedBaseline), true);
  await deleteOwnedProviderBudgetDays(db());
  await disconnectAll(clients);
});
