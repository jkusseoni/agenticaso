/**
 * Prepared for a later approved migration-verification run.
 * Do not execute in Phase 4D.2F-B. This file is not part of npm test.
 * It expects the isolated RC1 database after 22 finished migrations.
 * Reviews are append-only, so cleanup must not disable triggers. A committed
 * review and every parent it references must be preserved. Do not delete
 * those workspaces, websites, monitors, executions, or operations.
 *
 * Read-only drift check for the next isolated phase. Do not apply its SQL:
 *   prisma migrate diff --from-url <isolated-target> --to-schema-datamodel prisma/schema.prisma --script
 * Execution and operation ownership are represented in the Prisma schema.
 * Review checks and append-only triggers remain SQL-managed. A diff that
 * drops those checks or MonitoringRecoveryReview_immutable /
 * MonitoringRecoveryReview_no_truncate is a failed review.
 */
import assert from "node:assert/strict";
import { changeRecoveryAdminGrant } from "../../billing/visibility-recovery-grant-admin.js";
import { createRecoveryGrantOperatorAuthorizer } from "../../billing/visibility-recovery-operator-policy.js";
import { isRecoveryAdminAuthorized } from "../../billing/visibility-recovery-rbac.js";
import { recordAuthorizedVisibilityRecoveryHold } from "../../billing/visibility-recovery-authorized.js";
import { claimMonitoringAttempt, manualExecutionId, transitionOwnedPhase } from "../execution.js";
import { executeMonitoringRun } from "../run.js";
import { customerAttemptStatus } from "../customer-status.js";
import { getMonitoring } from "../customer-api.js";
import { reconcileMonitoring, reconcileMonitoringAsClerk } from "../reconciliation.js";
import { handleReconciliationRequest } from "../reconciliation-request.js";
import { approvedDatabaseName, approvedPort, approvedMigrationCount, approvedUser, assertApprovedDatabase, backendPid, disconnectAll, openApprovedPostgresClient, serial, waitForBlocked } from "../../testing/rc1-postgres-entry.mjs";

const clients = [];
const prefix = `rc1recon_${Date.now().toString(36)}`;
const adminId = `${prefix}_grant_admin`;
const client = () => {
  const db = openApprovedPostgresClient();
  clients.push(db);
  return db;
};
const db = () => clients[0];

function requestFor(target, overrides = {}) {
  return {
    action: "release_unstarted",
    workspaceId: target.workspace.id,
    monitoringId: target.monitoring.id,
    executionId: target.execution.id,
    idempotencyKey: overrides.idempotencyKey || `${prefix}-release-0001`.slice(0, 80),
    operatorId: overrides.operatorId || `${prefix}_operator`,
    reason: overrides.reason || "Claimed execution has no provider marker.",
    evidence: overrides.evidence || ["execution:claimed", "audit:absent"],
    ...overrides,
  };
}

async function makeMonitor(label, data = {}) {
  const workspace = await db().workspace.create({ data: { clerkUserId: `${prefix}_${label}` } });
  await db().subscription.create({
    data: {
      workspaceId: workspace.id, plan: "pro", status: "active", provider: "paddle",
      providerSubscriptionId: `${prefix}_${label}`,
      currentPeriodEnd: new Date("2099-01-01T00:00:00.000Z"),
    },
  });
  const website = await db().website.create({
    data: {
      workspaceId: workspace.id,
      domain: `${prefix}-${label}.example.com`,
      url: `https://${prefix}-${label}.example.com`,
    },
  });
  await db().buyerQuestion.create({
    data: { websiteId: website.id, question: "best example", category: "discovery", active: true },
  });
  const monitoring = await db().monitoring.create({
    data: { websiteId: website.id, frequency: "weekly", active: true, nextRunAt: new Date("2020-01-01T00:00:00.000Z"), ...data },
  });
  return { workspace, website, monitoring };
}

async function grant(targetActorId, workspaceId, permissions) {
  return changeRecoveryAdminGrant(db(), {
    operatorId: adminId,
    targetActorId,
    workspaceIds: [workspaceId],
    permissions,
    reason: "prepared monitoring reconciliation",
    action: "grant",
  }, { authorizeOperator: async () => true });
}

async function claim(target, scheduleKey) {
  const claimed = await claimMonitoringAttempt(db(), {
    executionId: `sched:${target.monitoring.id}:${scheduleKey}`,
    monitoringId: target.monitoring.id,
    workspaceId: target.workspace.id,
    scheduleKey,
    aiTests: 3,
    limit: 3000,
  });
  assert.equal(claimed.ok, true);
  const execution = await db().monitoringExecution.findUnique({ where: { id: claimed.execution.id } });
  return { ...target, execution };
}

async function reserved(workspaceId) {
  const period = await db().usagePeriod.findFirst({ where: { workspaceId } });
  return period?.aiTestsReserved ?? 0;
}

async function holdRow(holder, executionId) {
  let opened;
  const ready = new Promise((resolve) => { opened = resolve; });
  let releaseHold;
  const closed = new Promise((resolve) => { releaseHold = resolve; });
  const done = holder.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "MonitoringExecution" WHERE "id" = ${executionId} FOR UPDATE`;
    opened();
    await closed;
  }, { timeout: 20000, maxWait: 5000 });
  await ready;
  return { done, releaseHold };
}

serial("database identity expects 22 migrations without weakening the target", async () => {
  const identity = await assertApprovedDatabase(client(), { expectedMigrations: approvedMigrationCount() });
  assert.equal(identity.migrations, approvedMigrationCount());
  assert.equal(identity.database, approvedDatabaseName());
  assert.equal(identity.port, approvedPort());
  assert.equal(identity.user, approvedUser());
});

serial("review truncate is rejected before any fixture is written", async () => {
  await assert.rejects(() => db().$executeRawUnsafe('TRUNCATE TABLE "MonitoringRecoveryReview"'));
});

serial("missing identity, a disabled grant, the wrong workspace, and visibility-only permission are denied", async () => {
  const target = await claim(await makeMonitor("auth"), "2026-W01");
  const operatorId = `${prefix}_operator`;
  assert.equal((await reconcileMonitoringAsClerk(db(), requestFor(target), { getAuth: async () => ({ userId: null }) })).status, "denied");
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.resolve"]);
  await changeRecoveryAdminGrant(db(), {
    operatorId: adminId, targetActorId: operatorId, action: "revoke", reason: "operator removed",
  }, { authorizeOperator: async () => true });
  assert.equal((await reconcileMonitoring(db(), requestFor(target, { operatorId }))).status, "denied");
  await grant(operatorId, `${target.workspace.id}-other`, ["monitoring.recovery.resolve"]);
  assert.equal((await reconcileMonitoring(db(), requestFor(target, { operatorId, idempotencyKey: `${prefix}-wrong-workspace` }))).status, "denied");
  await grant(`${operatorId}_visible`, target.workspace.id, ["visibility.recovery.read", "visibility.recovery.hold"]);
  assert.equal((await reconcileMonitoring(db(), requestFor(target, { operatorId: `${operatorId}_visible`, idempotencyKey: `${prefix}-visibility-only` }))).status, "denied");
  assert.equal(await reserved(target.workspace.id), 3);
});

serial("a monitoring permission does not authorize a visibility hold, and self-grant is rejected", async () => {
  const operatorId = `${prefix}_monitor_only`;
  const target = await claim(await makeMonitor("isolation"), "2026-W02");
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.read"]);
  assert.equal((await reconcileMonitoring(db(), requestFor(target, {
    operatorId, idempotencyKey: `${prefix}-read-only`,
  }))).status, "denied");
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.review"]);
  assert.equal((await reconcileMonitoring(db(), requestFor(target, {
    operatorId, idempotencyKey: `${prefix}-review-only`,
  }))).status, "denied");
  assert.equal(await db().monitoringRecoveryReview.count({ where: { workspaceId: target.workspace.id } }), 0);
  assert.equal(await reserved(target.workspace.id), 3);
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.resolve"]);
  assert.equal(isRecoveryAdminAuthorized({
    actorId: operatorId, enabled: true, permissions: ["monitoring.recovery.resolve"], workspaceIds: [target.workspace.id],
  }, { actorId: operatorId, workspaceId: target.workspace.id, permission: "visibility.recovery.hold" }), false);
  const authorize = createRecoveryGrantOperatorAuthorizer({ operatorIds: [adminId] });
  await assert.rejects(() => changeRecoveryAdminGrant(db(), {
    operatorId: adminId, targetActorId: adminId, workspaceIds: [target.workspace.id],
    permissions: ["monitoring.recovery.read"], reason: "self grant", action: "grant",
  }, {
    authorizeOperator: (input) => authorize({ operator: { id: input.operatorId }, action: input.action, targetActorId: input.targetActorId }),
  }));
});

serial("a grant revoked before the reconciliation lock is visible to the release", async () => {
  const operatorId = `${prefix}_revoked`;
  const target = await claim(await makeMonitor("revoke"), "2026-W03");
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.resolve"]);
  const holder = client();
  const watch = client();
  let releaseHold;
  const held = holder.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${operatorId}, 921))::text AS "lockResult"`;
    await tx.$queryRaw`SELECT "actorId" FROM "VisibilityRecoveryAdminGrant" WHERE "actorId" = ${operatorId} FOR UPDATE`;
    releaseHold = true;
    await new Promise((resolve) => { releaseHold = resolve; });
    await tx.$executeRaw`
      UPDATE "VisibilityRecoveryAdminGrant"
      SET "enabled" = false, "permissions" = ARRAY[]::text[], "workspaceIds" = ARRAY[]::text[]
      WHERE "actorId" = ${operatorId}
    `;
  }, { timeout: 20000, maxWait: 5000 });
  while (releaseHold !== true && typeof releaseHold !== "function") await new Promise((resolve) => setTimeout(resolve, 25));
  const worker = client();
  await worker.$executeRaw`SELECT set_config('application_name', ${`${prefix}-revoke-worker`}, false)`;
  const workerPid = await backendPid(worker);
  const pending = reconcileMonitoring(worker, requestFor(target, { operatorId, idempotencyKey: `${prefix}-revocation` }));
  const blocked = await waitForBlocked(watch, [workerPid], 1);
  assert.equal(blocked.some((row) => Number(row.pid) === workerPid && row.granted === false), true);
  releaseHold();
  const result = await pending;
  await held;
  assert.equal(result.status, "denied");
  assert.equal(await reserved(target.workspace.id), 3);
});

serial("invalid reason, evidence, and idempotency key are rejected", async () => {
  const target = await claim(await makeMonitor("invalid"), "2026-W04");
  const operatorId = `${prefix}_invalid`;
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.resolve"]);
  assert.equal((await reconcileMonitoring(db(), requestFor(target, { operatorId, reason: "  ", idempotencyKey: `${prefix}-bad-reason` }))).status, "rejected");
  assert.equal((await reconcileMonitoring(db(), requestFor(target, { operatorId, evidence: ["raw answer"], idempotencyKey: `${prefix}-bad-evidence` }))).status, "rejected");
  assert.equal((await reconcileMonitoring(db(), requestFor(target, { operatorId, idempotencyKey: "short" }))).status, "rejected");
  assert.equal(await db().monitoringRecoveryReview.count({ where: { workspaceId: target.workspace.id } }), 0);
});

serial("database ownership rejects another workspace, the wrong operation, and the wrong action shape", async () => {
  const left = await claim(await makeMonitor("owner-a"), "2026-W05");
  const right = await makeMonitor("owner-b");
  const fingerprint = "a".repeat(64);
  const base = {
    operatorId: `${prefix}_owner`, reason: "constraint probe",
    evidence: JSON.stringify(["execution:claimed"]), beforeState: JSON.stringify({ phase: "claimed" }),
    afterState: JSON.stringify({ phase: "claimed" }), requestFingerprint: fingerprint,
  };
  await assert.rejects(() => db().$transaction((tx) => tx.$executeRaw`
    INSERT INTO "MonitoringRecoveryReview"
      ("id", "idempotencyKey", "workspaceId", "monitoringId", "websiteId", "executionId", "operationId", "operatorId", "action", "reason", "evidence", "beforeState", "afterState", "requestFingerprint")
    VALUES
      (${`${prefix}-cross`}, ${`${prefix}-cross-key`}, ${right.workspace.id}, ${left.monitoring.id}, ${left.website.id}, ${left.execution.id}, ${left.execution.usageOperationId}, ${base.operatorId}, 'release_unstarted', ${base.reason}, ${base.evidence}::jsonb, ${base.beforeState}::jsonb, ${base.afterState}::jsonb, ${base.requestFingerprint})
  `));
  await assert.rejects(() => db().$transaction((tx) => tx.$executeRaw`
    INSERT INTO "MonitoringRecoveryReview"
      ("id", "idempotencyKey", "workspaceId", "monitoringId", "websiteId", "executionId", "operationId", "operatorId", "action", "reason", "evidence", "beforeState", "afterState", "requestFingerprint")
    VALUES
      (${`${prefix}-link`}, ${`${prefix}-link-key`}, ${left.workspace.id}, ${left.monitoring.id}, ${left.website.id}, ${left.execution.id}, ${`${left.execution.usageOperationId}-other`}, ${base.operatorId}, 'release_unstarted', ${base.reason}, ${base.evidence}::jsonb, ${base.beforeState}::jsonb, ${base.afterState}::jsonb, ${base.requestFingerprint})
  `));
  await assert.rejects(() => db().$transaction((tx) => tx.$executeRaw`
    INSERT INTO "MonitoringRecoveryReview"
      ("id", "idempotencyKey", "workspaceId", "monitoringId", "websiteId", "executionId", "operationId", "operatorId", "action", "reason", "evidence", "beforeState", "afterState", "requestFingerprint")
    VALUES
      (${`${prefix}-shape`}, ${`${prefix}-shape-key`}, ${left.workspace.id}, ${left.monitoring.id}, ${left.website.id}, NULL, NULL, ${base.operatorId}, 'hold', ${base.reason}, ${base.evidence}::jsonb, ${base.beforeState}::jsonb, ${base.afterState}::jsonb, ${base.requestFingerprint})
  `));
  assert.equal(await db().monitoringRecoveryReview.count({ where: { workspaceId: { in: [left.workspace.id, right.workspace.id] } } }), 0);
});

serial("releases an unstarted claim once and replays the same request", async () => {
  const operatorId = `${prefix}_release`;
  const target = await claim(await makeMonitor("release"), "2026-W06");
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.resolve"]);
  const body = requestFor(target, { operatorId, idempotencyKey: `${prefix}-release-once` });
  const beforePeriod = await db().usagePeriod.findFirst({ where: { workspaceId: target.workspace.id } });
  const beforeMonitor = await db().monitoring.findUnique({ where: { id: target.monitoring.id } });
  const beforeReviews = await db().monitoringRecoveryReview.count({ where: { workspaceId: target.workspace.id } });
  assert.equal(beforePeriod.aiTestsReserved, 3);
  assert.equal(beforePeriod.aiTests, 0);
  assert.equal(beforePeriod.audits, 0);
  assert.equal(beforePeriod.monitoringRuns, 0);
  assert.equal(beforeMonitor.currentExecutionId, target.execution.id);
  assert.equal(beforeReviews, 0);
  const spoofed = await reconcileMonitoringAsClerk(db(), { ...body, operatorId: `${prefix}_attacker`, role: "admin" }, {
    getAuth: async () => ({ userId: operatorId }),
  });
  const replay = await reconcileMonitoring(db(), body);
  assert.equal(spoofed.status, "released");
  assert.equal(replay.status, "idempotent");
  assert.equal(replay.reviewId, spoofed.reviewId);
  const review = await db().monitoringRecoveryReview.findUnique({ where: { id: spoofed.reviewId } });
  const afterPeriod = await db().usagePeriod.findFirst({ where: { workspaceId: target.workspace.id } });
  const afterMonitor = await db().monitoring.findUnique({ where: { id: target.monitoring.id } });
  assert.equal(review.operatorId, operatorId);
  assert.equal(review.action, "release_unstarted");
  assert.equal(review.beforeState.phase, "claimed");
  assert.equal(review.afterState.phase, "failed");
  assert.equal(review.afterState.operationStatus, "released");
  assert.equal((await db().monitoringExecution.findUnique({ where: { id: target.execution.id } })).phase, "failed");
  assert.equal((await db().visibilityUsageOperation.findUnique({ where: { id: target.execution.usageOperationId } })).status, "released");
  assert.equal(afterPeriod.aiTestsReserved, 0);
  assert.equal(afterPeriod.aiTests, beforePeriod.aiTests);
  assert.equal(afterPeriod.audits, beforePeriod.audits);
  assert.equal(afterPeriod.monitoringRuns, beforePeriod.monitoringRuns);
  assert.equal(afterMonitor.currentExecutionId, target.execution.id);
  assert.equal(afterMonitor.lastStatus, "failed");
  assert.equal(await db().monitoringRecoveryReview.count({ where: { workspaceId: target.workspace.id } }), 1);
});

serial("the same key with a different request conflicts without revealing the stored review", async () => {
  const operatorId = `${prefix}_conflict`;
  const target = await claim(await makeMonitor("conflict"), "2026-W07");
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.resolve"]);
  const key = `${prefix}-conflict-key`;
  await reconcileMonitoring(db(), requestFor(target, { operatorId, idempotencyKey: key }));
  const conflict = await reconcileMonitoring(db(), requestFor(target, { operatorId, idempotencyKey: key, reason: "A different operator reason." }));
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.reviewId, undefined);
  assert.equal(conflict.beforeState, undefined);
  assert.equal(await db().monitoringRecoveryReview.count({ where: { idempotencyKey: key } }), 1);
});

serial("concurrent identical releases write one review and release once", async () => {
  const operatorId = `${prefix}_concurrent`;
  const target = await claim(await makeMonitor("concurrent"), "2026-W08");
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.resolve"]);
  const body = requestFor(target, { operatorId, idempotencyKey: `${prefix}-concurrent-key` });
  const holder = client();
  const left = client();
  const right = client();
  const watch = client();
  await left.$executeRaw`SELECT set_config('application_name', ${`${prefix}-left`}, false)`;
  await right.$executeRaw`SELECT set_config('application_name', ${`${prefix}-right`}, false)`;
  const leftPid = await backendPid(left);
  const rightPid = await backendPid(right);
  const held = await holdRow(holder, target.execution.id);
  const first = reconcileMonitoring(left, body);
  const second = reconcileMonitoring(right, body);
  const blocked = await waitForBlocked(watch, [leftPid, rightPid], 1);
  assert.equal(blocked.every((row) => row.granted === false), true);
  assert.equal(blocked.some((row) => Number(row.pid) === leftPid || Number(row.pid) === rightPid), true);
  assert.equal(blocked.some((row) => row.wait_event_type === "Lock"), true);
  held.releaseHold();
  const results = await Promise.all([first, second]);
  await held.done;
  assert.deepEqual(results.map((row) => row.status).sort(), ["idempotent", "released"]);
  assert.equal(await db().monitoringRecoveryReview.count({ where: { idempotencyKey: body.idempotencyKey } }), 1);
  assert.equal(await reserved(target.workspace.id), 0);
});

serial("two operators cannot both release one claim", async () => {
  const target = await claim(await makeMonitor("two-ops"), "2026-W09");
  const firstOperator = `${prefix}_first`;
  const secondOperator = `${prefix}_second`;
  await grant(firstOperator, target.workspace.id, ["monitoring.recovery.resolve"]);
  await grant(secondOperator, target.workspace.id, ["monitoring.recovery.resolve"]);
  const first = await reconcileMonitoring(db(), requestFor(target, { operatorId: firstOperator, idempotencyKey: `${prefix}-two-first` }));
  const second = await reconcileMonitoring(db(), requestFor(target, { operatorId: secondOperator, idempotencyKey: `${prefix}-two-second` }));
  assert.equal(first.status, "released");
  assert.equal(second.status, "rejected");
  assert.equal(await reserved(target.workspace.id), 0);
  assert.equal(await db().monitoringRecoveryReview.count({ where: { workspaceId: target.workspace.id, action: "release_unstarted" } }), 1);
});

serial("an operator release and a worker provider start cannot both win", async () => {
  const operatorId = `${prefix}_race`;
  const target = await claim(await makeMonitor("race"), "2026-W10");
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.resolve"]);
  const holder = client();
  const held = await holdRow(holder, target.execution.id);
  const watch = client();
  const releaser = client();
  const worker = client();
  await releaser.$executeRaw`SELECT set_config('application_name', ${`${prefix}-releaser`}, false)`;
  await worker.$executeRaw`SELECT set_config('application_name', ${`${prefix}-worker`}, false)`;
  const releaserPid = await backendPid(releaser);
  const workerPid = await backendPid(worker);
  const release = reconcileMonitoring(releaser, requestFor(target, { operatorId, idempotencyKey: `${prefix}-race-key` }));
  const start = transitionOwnedPhase(worker, {
    executionId: target.execution.id, workspaceId: target.workspace.id, fence: target.execution.fence,
    from: "claimed", to: "provider_started",
  });
  const blocked = await waitForBlocked(watch, [releaserPid, workerPid], 2);
  assert.equal(blocked.every((row) => row.granted === false), true);
  assert.equal(blocked.some((row) => Number(row.pid) === releaserPid), true);
  assert.equal(blocked.some((row) => Number(row.pid) === workerPid), true);
  held.releaseHold();
  const [released, started] = await Promise.allSettled([release, start]);
  await held.done;
  const execution = await db().monitoringExecution.findUnique({ where: { id: target.execution.id } });
  const operation = await db().visibilityUsageOperation.findUnique({ where: { id: target.execution.usageOperationId } });
  const operatorWon = released.status === "fulfilled" && released.value.status === "released" && started.status === "fulfilled" && started.value === false;
  const workerWon = operation.status === "reserved" && execution.phase === "provider_started";
  assert.equal(operatorWon !== workerWon, true);
  if (operatorWon) assert.equal(operation.status, "released");
  if (workerWon) assert.notEqual(released.value?.status, "released");
});

serial("a committed operation and an ambiguous provider phase stay reserved or committed", async () => {
  const operatorId = `${prefix}_protect`;
  const committed = await claim(await makeMonitor("committed"), "2026-W11");
  await grant(operatorId, committed.workspace.id, ["monitoring.recovery.resolve", "monitoring.recovery.review"]);
  await db().visibilityUsageOperation.update({
    where: { id: committed.execution.usageOperationId },
    data: { status: "committed", actualAiTests: 3 },
  });
  const before = await reserved(committed.workspace.id);
  const blocked = await reconcileMonitoring(db(), requestFor(committed, { operatorId, idempotencyKey: `${prefix}-committed` }));
  assert.equal(blocked.status, "committed");
  assert.equal(await reserved(committed.workspace.id), before);
  const ambiguous = await claim(await makeMonitor("ambiguous"), "2026-W12");
  await grant(operatorId, ambiguous.workspace.id, ["monitoring.recovery.review"]);
  await db().monitoringExecution.update({ where: { id: ambiguous.execution.id }, data: { phase: "provider_started" } });
  const held = await reserved(ambiguous.workspace.id);
  const review = await reconcileMonitoring(db(), requestFor(ambiguous, {
    operatorId, action: "hold", idempotencyKey: `${prefix}-hold`, evidence: ["phase:provider_started"],
  }));
  assert.equal(review.status, "recorded");
  assert.equal((await db().visibilityUsageOperation.findUnique({ where: { id: ambiguous.execution.usageOperationId } })).status, "reserved");
  assert.equal(await reserved(ambiguous.workspace.id), held);
  const required = await claim(await makeMonitor("required"), "2026-W12b");
  await grant(operatorId, required.workspace.id, ["monitoring.recovery.review"]);
  await db().monitoringExecution.update({ where: { id: required.execution.id }, data: { phase: "reconciliation_required" } });
  const requiredReserved = await reserved(required.workspace.id);
  const requiredHold = await reconcileMonitoring(db(), requestFor(required, {
    operatorId, action: "hold", idempotencyKey: `${prefix}-required-hold`, evidence: ["phase:reconciliation_required"],
  }));
  assert.equal(requiredHold.status, "recorded");
  assert.equal((await db().visibilityUsageOperation.findUnique({ where: { id: required.execution.usageOperationId } })).status, "reserved");
  assert.equal(await reserved(required.workspace.id), requiredReserved);
});

serial("legacy escalation preserves the aggregate hold and a failed release rolls back", async () => {
  const operatorId = `${prefix}_legacy`;
  const legacy = await makeMonitor("legacy", { lastStatus: "running" });
  await db().usagePeriod.create({
    data: {
      id: `${legacy.workspace.id}:legacy`, workspaceId: legacy.workspace.id,
      periodStart: new Date(Date.UTC(2026, 10, 1)), periodEnd: new Date(Date.UTC(2026, 11, 1)),
      aiTestsReserved: 7,
    },
  });
  const loaded = await db().monitoring.findUnique({
    where: { id: legacy.monitoring.id },
    include: { website: { include: { workspace: { include: { subscription: true } } } } },
  });
  const quarantined = await executeMonitoringRun(db(), loaded, { manual: false, scheduleKey: "2026-W13" });
  assert.equal(quarantined.status, "reconciliation_required");
  await grant(operatorId, legacy.workspace.id, ["monitoring.recovery.review", "monitoring.recovery.resolve"]);
  const escalated = await reconcileMonitoring(db(), {
    action: "escalate_unproven_hold", workspaceId: legacy.workspace.id, monitoringId: legacy.monitoring.id,
    executionId: null, idempotencyKey: `${prefix}-legacy`, operatorId, reason: "No execution proves this aggregate hold.",
    evidence: ["monitor:legacy"],
  });
  assert.equal(escalated.status, "recorded");
  assert.equal(escalated.afterState.aggregateHold, "unproven");
  assert.equal((await db().usagePeriod.findUnique({ where: { id: `${legacy.workspace.id}:legacy` } })).aiTestsReserved, 7);
  assert.equal(await db().monitoringExecution.count({ where: { monitoringId: legacy.monitoring.id } }), 0);

  const broken = await claim(await makeMonitor("rollback"), "2026-W14");
  await grant(operatorId, broken.workspace.id, ["monitoring.recovery.resolve"]);
  await db().usagePeriod.updateMany({ where: { workspaceId: broken.workspace.id }, data: { aiTestsReserved: 0 } });
  await assert.rejects(() => reconcileMonitoring(db(), requestFor(broken, { operatorId, idempotencyKey: `${prefix}-rollback` })));
  assert.equal((await db().visibilityUsageOperation.findUnique({ where: { id: broken.execution.usageOperationId } })).status, "reserved");
  assert.equal(await db().monitoringRecoveryReview.count({ where: { workspaceId: broken.workspace.id } }), 0);
  assert.equal((await db().monitoringExecution.findUnique({ where: { id: broken.execution.id } })).phase, "claimed");
});

serial("a repeated read after a dropped response returns the same release", async () => {
  const operatorId = `${prefix}_lost`;
  const target = await claim(await makeMonitor("lost"), "2026-W15");
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.resolve"]);
  const body = requestFor(target, { operatorId, idempotencyKey: `${prefix}-lost-response` });
  await reconcileMonitoring(db(), body);
  const reread = await reconcileMonitoring(db(), body);
  assert.equal(reread.status, "idempotent");
  assert.equal(await reserved(target.workspace.id), 0);
  assert.equal(await db().monitoringRecoveryReview.count({ where: { idempotencyKey: body.idempotencyKey } }), 1);
});

serial("ordinary update and delete of a review are rejected", async () => {
  const review = await db().monitoringRecoveryReview.findFirst({ where: { workspace: { clerkUserId: { startsWith: prefix } } } });
  assert.ok(review);
  await assert.rejects(() => db().$executeRaw`UPDATE "MonitoringRecoveryReview" SET "reason" = 'changed' WHERE "id" = ${review.id}`);
  await assert.rejects(() => db().$executeRaw`DELETE FROM "MonitoringRecoveryReview" WHERE "id" = ${review.id}`);
  const trigger = await db().$queryRaw`
    SELECT t.tgenabled::text AS enabled
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relname = 'MonitoringRecoveryReview' AND t.tgname = 'MonitoringRecoveryReview_immutable'
  `;
  assert.equal(trigger[0].enabled, "O");
  assert.equal((await db().monitoringRecoveryReview.findUnique({ where: { id: review.id } })).reason, review.reason);
});

serial("exact manual attempt lookup stays on that attempt when a newer run is current", async () => {
  const target = await makeMonitor("attempt");
  const attemptKey = `${prefix.slice(0, 12)}attempt01`.replace(/[^A-Za-z0-9_-]/g, "").padEnd(16, "a").slice(0, 24);
  const older = await claimMonitoringAttempt(db(), {
    executionId: manualExecutionId(target.monitoring.id, attemptKey),
    monitoringId: target.monitoring.id, workspaceId: target.workspace.id,
    scheduleKey: `manual:${attemptKey}`, manual: true, aiTests: 3, limit: 3000,
  });
  assert.equal(older.ok, true);
  await db().monitoringExecution.update({ where: { id: older.execution.id }, data: { phase: "failed" } });
  await db().visibilityUsageOperation.update({ where: { id: older.execution.usageOperationId }, data: { status: "released" } });
  await db().monitoring.update({ where: { id: target.monitoring.id }, data: { currentExecutionId: null, lastStatus: "failed" } });
  const newer = await claimMonitoringAttempt(db(), {
    executionId: `sched:${target.monitoring.id}:2026-W16`,
    monitoringId: target.monitoring.id, workspaceId: target.workspace.id, scheduleKey: "2026-W16",
    aiTests: 3, limit: 3000,
  });
  assert.equal(newer.ok, true);
  const looked = await customerAttemptStatus(db(), {
    monitoring: { id: target.monitoring.id, workspaceId: target.workspace.id, currentExecutionId: newer.execution.id },
    attemptKey,
  });
  assert.equal(looked.identified, true);
  assert.equal(looked.attemptKey, attemptKey);
  assert.equal(looked.isCurrent, false);
  assert.equal(looked.summary.state, "failed");
  const hidden = await getMonitoring(db(), { monitoringId: target.monitoring.id, clerkUserId: `${prefix}_stranger` });
  assert.equal(hidden.status, 404);
  const visible = await getMonitoring(db(), {
    monitoringId: target.monitoring.id, clerkUserId: target.workspace.clerkUserId, attemptKey,
  });
  assert.equal(visible.status, 200);
  const body = await visible.json();
  assert.equal(body.attempt.isCurrent, false);
  assert.equal(body.monitoring.summary.state === "running" || body.monitoring.summary.state === "failed", true);
  assert.equal(JSON.stringify(body).includes(newer.execution.fence), false);
});

serial("review timestamps stay on the UTC clock while Asia/Kolkata is the session zone", async () => {
  const stamp = client();
  await stamp.$executeRaw`SELECT set_config('TimeZone', 'Asia/Kolkata', false)`;
  const [row] = await stamp.$queryRaw`
    SELECT to_char("createdAt", 'YYYY-MM-DD HH24:MI:SS') AS wall,
           to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS utc_now,
           to_char(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'HH24:MI') AS kolkata
    FROM "MonitoringRecoveryReview"
    WHERE "workspaceId" IN (SELECT "id" FROM "Workspace" WHERE "clerkUserId" LIKE ${`${prefix}%`})
    ORDER BY "createdAt" DESC LIMIT 1
  `;
  const wall = Date.parse(`${row.wall.replace(" ", "T")}Z`);
  const utc = Date.parse(`${row.utc_now.replace(" ", "T")}Z`);
  assert.ok(Math.abs(wall - utc) < 15000);
  const expected = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(wall));
  assert.equal(row.kolkata, expected);
});

serial("visibility recovery still holds only visibility operations", async () => {
  const target = await claim(await makeMonitor("visibility"), "2026-W17");
  const monitoringHold = await recordAuthorizedVisibilityRecoveryHold(db(), {
    actor: { id: `${prefix}_reviewer` },
    operationId: target.execution.usageOperationId, workspaceId: target.workspace.id,
    reason: "monitoring evidence stays untouched", evidence: ["execution-phase"],
  }, { authorize: async () => true });
  assert.equal(monitoringHold.status, "monitoring_owned");
  const period = await db().usagePeriod.findFirst({ where: { workspaceId: target.workspace.id } });
  const visibilityOperation = await db().visibilityUsageOperation.create({
    data: {
      id: `${prefix}-visibility-op`, workspaceId: target.workspace.id, usagePeriodId: period.id,
      reservedAiTests: 1, status: "reserved", purpose: "visibility",
    },
  });
  const recorded = await recordAuthorizedVisibilityRecoveryHold(db(), {
    actor: { id: `${prefix}_reviewer` },
    operationId: visibilityOperation.id, workspaceId: target.workspace.id,
    reason: "visibility hold still records", evidence: ["operation-reserved"],
  }, { authorize: async () => true });
  assert.equal(recorded.status, "recorded");
  await assert.rejects(() => db().$transaction((tx) => tx.$executeRaw`
    INSERT INTO "VisibilityRecoveryReview"
      ("id", "operationId", "workspaceId", "reviewerId", "decision", "reason", "evidence")
    VALUES (${`${prefix}-bad-decision`}, ${visibilityOperation.id}, ${target.workspace.id}, ${`${prefix}_reviewer`}, 'settle', 'not a hold', '["operation-reserved"]'::jsonb)
  `));
});

serial("a legacy review keeps its monitor and blocks workspace reassignment", async () => {
  const operatorId = `${prefix}_retain`;
  const legacy = await makeMonitor("retain", { lastStatus: "reconciliation_required", lastError: "legacy_running_unreconciled" });
  await grant(operatorId, legacy.workspace.id, ["monitoring.recovery.review"]);
  const recorded = await reconcileMonitoring(db(), {
    action: "escalate_unproven_hold", workspaceId: legacy.workspace.id, monitoringId: legacy.monitoring.id,
    executionId: null, idempotencyKey: `${prefix}-retain`, operatorId,
    reason: "Legacy monitor has no execution.", evidence: ["monitor:legacy"],
  });
  assert.equal(recorded.status, "recorded");
  const other = await db().workspace.create({ data: { clerkUserId: `${prefix}_retain_other` } });
  await assert.rejects(() => db().monitoring.delete({ where: { id: legacy.monitoring.id } }));
  await assert.rejects(() => db().website.delete({ where: { id: legacy.website.id } }));
  await assert.rejects(() => db().website.update({
    where: { id: legacy.website.id }, data: { workspaceId: other.id },
  }));
  const review = await db().monitoringRecoveryReview.findUnique({ where: { id: recorded.reviewId } });
  assert.equal(review.monitoringId, legacy.monitoring.id);
  assert.equal(review.websiteId, legacy.website.id);
  assert.equal(review.workspaceId, legacy.workspace.id);
  assert.equal(review.executionId, null);
  assert.equal(review.operationId, null);
});

serial("a rejected review insert rolls the usage change back with it", async () => {
  const target = await claim(await makeMonitor("insert-fail"), "2026-W18");
  const before = await reserved(target.workspace.id);
  await assert.rejects(() => db().$transaction(async (tx) => {
    const updated = await tx.$executeRaw`
      UPDATE "UsagePeriod"
      SET "aiTestsReserved" = "aiTestsReserved" - 3
      WHERE "workspaceId" = ${target.workspace.id} AND "aiTestsReserved" >= 3
    `;
    if (Number(updated) !== 1) throw new Error("period was not updated");
    await tx.$executeRaw`
      INSERT INTO "MonitoringRecoveryReview"
        ("id", "idempotencyKey", "workspaceId", "monitoringId", "websiteId", "executionId", "operationId", "operatorId", "action", "reason", "evidence", "beforeState", "afterState", "requestFingerprint")
      VALUES
        (${`${prefix}-bad-review`}, ${`${prefix}-bad-review-key`}, ${target.workspace.id}, ${target.monitoring.id}, ${target.website.id}, ${target.execution.id}, ${target.execution.usageOperationId}, ${`${prefix}_operator`}, 'release_unstarted', 'invalid fingerprint', '["execution:claimed"]'::jsonb, '{"phase":"claimed"}'::jsonb, '{"phase":"failed"}'::jsonb, 'not-a-sha256')
    `;
  }));
  assert.equal(await reserved(target.workspace.id), before);
  assert.equal((await db().visibilityUsageOperation.findUnique({ where: { id: target.execution.usageOperationId } })).status, "reserved");
  assert.equal(await db().monitoringRecoveryReview.count({ where: { workspaceId: target.workspace.id } }), 0);
});

serial("unauthorized and oversized reconciliation requests write no review", async () => {
  const target = await claim(await makeMonitor("endpoint"), "2026-W19");
  const before = await reserved(target.workspace.id);
  const env = { NEXT_PUBLIC_SITE_URL: "https://agenticaso.test", NODE_ENV: "production" };
  const crossSite = new Request("https://agenticaso.test/api/internal/monitoring/reconcile", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.test", "content-length": "2" },
    body: "{}",
  });
  const denied = await handleReconciliationRequest(db(), crossSite, {
    userId: `${prefix}_endpoint`, env, reconcile: async () => { throw new Error("must not run"); },
  });
  const oversized = new Request("https://agenticaso.test/api/internal/monitoring/reconcile", {
    method: "POST",
    headers: {
      "content-type": "application/json", origin: "https://agenticaso.test",
      "sec-fetch-site": "same-origin", "content-length": "9000",
    },
    body: "{}",
  });
  const tooLarge = await handleReconciliationRequest(db(), oversized, {
    userId: `${prefix}_endpoint`, env, reconcile: async () => { throw new Error("must not run"); },
  });
  assert.equal(denied.status, 403);
  assert.equal(tooLarge.status, 413);
  assert.equal(await reserved(target.workspace.id), before);
  assert.equal(await db().monitoringRecoveryReview.count({ where: { workspaceId: target.workspace.id } }), 0);
  const hidden = await customerAttemptStatus(db(), {
    monitoring: { id: target.monitoring.id, workspaceId: "workspace-other", currentExecutionId: target.execution.id },
    attemptKey: `${prefix}-not-the-attempt`.slice(0, 40),
  });
  assert.equal(hidden.identified, false);
});

serial("review ownership constraints and append-only triggers are installed", async () => {
  const constraints = await db().$queryRaw`
    SELECT con.conname AS name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'MonitoringRecoveryReview'
  `;
  const names = new Set(constraints.map((row) => row.name));
  for (const name of [
    "MonitoringRecoveryReview_monitor_owner_fkey",
    "MonitoringRecoveryReview_website_owner_fkey",
    "MonitoringRecoveryReview_execution_owner_fkey",
    "MonitoringRecoveryReview_operation_owner_fkey",
    "MonitoringRecoveryReview_action_shape_check",
    "MonitoringRecoveryReview_text_check",
    "MonitoringRecoveryReview_evidence_check",
  ]) {
    assert.equal(names.has(name), true);
  }
  const triggers = await db().$queryRaw`
    SELECT t.tgname AS name, t.tgenabled::text AS enabled
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relname = 'MonitoringRecoveryReview' AND NOT t.tgisinternal
  `;
  const enabled = new Map(triggers.map((row) => [row.name, row.enabled]));
  assert.equal(enabled.get("MonitoringRecoveryReview_immutable"), "O");
  assert.equal(enabled.get("MonitoringRecoveryReview_no_truncate"), "O");
});

serial("each ordered operator and worker outcome authorizes only one transition", async () => {
  const operatorId = `${prefix}_ordered`;
  const releasedFirst = await claim(await makeMonitor("operator-first"), "2026-W20");
  await grant(operatorId, releasedFirst.workspace.id, ["monitoring.recovery.resolve"]);
  const released = await reconcileMonitoring(db(), requestFor(releasedFirst, { operatorId, idempotencyKey: `${prefix}-operator-first` }));
  const lateStart = await transitionOwnedPhase(db(), {
    executionId: releasedFirst.execution.id, workspaceId: releasedFirst.workspace.id,
    fence: releasedFirst.execution.fence, from: "claimed", to: "provider_started",
  });
  const releasedMonitor = await db().monitoring.findUnique({
    where: { id: releasedFirst.monitoring.id },
    include: { website: { include: { workspace: { include: { subscription: true } } } } },
  });
  const resumedRelease = await executeMonitoringRun(db(), releasedMonitor, { manual: false, scheduleKey: "2026-W20" });
  assert.equal(released.status, "released");
  assert.equal(lateStart, false);
  assert.equal(resumedRelease.status, "skipped_idempotent");
  assert.equal(resumedRelease.billingStatus, "untouched");
  assert.equal((await db().monitoringExecution.findUnique({ where: { id: releasedFirst.execution.id } })).phase, "failed");
  assert.equal((await db().visibilityUsageOperation.findUnique({ where: { id: releasedFirst.execution.usageOperationId } })).status, "released");

  const workerFirst = await claim(await makeMonitor("worker-first"), "2026-W21");
  await grant(operatorId, workerFirst.workspace.id, ["monitoring.recovery.resolve"]);
  const started = await transitionOwnedPhase(db(), {
    executionId: workerFirst.execution.id, workspaceId: workerFirst.workspace.id,
    fence: workerFirst.execution.fence, from: "claimed", to: "provider_started",
  });
  const blocked = await reconcileMonitoring(db(), requestFor(workerFirst, { operatorId, idempotencyKey: `${prefix}-worker-first` }));
  const workerMonitor = await db().monitoring.findUnique({
    where: { id: workerFirst.monitoring.id },
    include: { website: { include: { workspace: { include: { subscription: true } } } } },
  });
  const resumedWorker = await executeMonitoringRun(db(), workerMonitor, { manual: false, scheduleKey: "2026-W21" });
  assert.equal(started, true);
  assert.equal(blocked.status, "rejected");
  assert.equal(resumedWorker.status, "already_running");
  assert.equal(resumedWorker.billingStatus, "untouched");
  assert.equal((await db().monitoringExecution.findUnique({ where: { id: workerFirst.execution.id } })).phase, "provider_started");
  assert.equal((await db().visibilityUsageOperation.findUnique({ where: { id: workerFirst.execution.usageOperationId } })).status, "reserved");
  assert.equal(await reserved(workerFirst.workspace.id), 3);
  assert.equal(await db().monitoringRecoveryReview.count({ where: { workspaceId: workerFirst.workspace.id } }), 0);
});

serial("a cross-workspace idempotency collision discloses no review", async () => {
  const operatorId = `${prefix}_key_owner`;
  const otherId = `${prefix}_key_other`;
  const target = await claim(await makeMonitor("key-owner"), "2026-W22");
  const other = await claim(await makeMonitor("key-other"), "2026-W23");
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.resolve"]);
  await grant(otherId, other.workspace.id, ["monitoring.recovery.resolve"]);
  const key = `${prefix}-shared-key`;
  const original = await reconcileMonitoring(db(), requestFor(target, { operatorId, idempotencyKey: key }));
  const collision = await reconcileMonitoring(db(), requestFor(other, { operatorId: otherId, idempotencyKey: key }));
  assert.equal(original.status, "released");
  assert.equal(collision.status, "conflict");
  assert.equal(collision.reviewId, undefined);
  assert.equal(collision.reason, undefined);
  assert.equal(await db().monitoringRecoveryReview.count({ where: { idempotencyKey: key } }), 1);
  assert.equal(await reserved(other.workspace.id), 3);
});

serial("wrong monitor and execution linkage are rejected", async () => {
  const left = await claim(await makeMonitor("link-a"), "2026-W24");
  const right = await claim(await makeMonitor("link-b"), "2026-W25");
  const fingerprint = "b".repeat(64);
  const reason = "wrong linkage";
  const evidence = JSON.stringify(["execution:claimed"]);
  const state = JSON.stringify({ phase: "claimed" });
  await assert.rejects(() => db().$transaction((tx) => tx.$executeRaw`
    INSERT INTO "MonitoringRecoveryReview"
      ("id", "idempotencyKey", "workspaceId", "monitoringId", "websiteId", "executionId", "operationId", "operatorId", "action", "reason", "evidence", "beforeState", "afterState", "requestFingerprint")
    VALUES
      (${`${prefix}-bad-monitor`}, ${`${prefix}-bad-monitor-key`}, ${left.workspace.id}, ${right.monitoring.id}, ${left.website.id}, ${left.execution.id}, ${left.execution.usageOperationId}, ${`${prefix}_link`}, 'release_unstarted', ${reason}, ${evidence}::jsonb, ${state}::jsonb, ${state}::jsonb, ${fingerprint})
  `));
  await assert.rejects(() => db().$transaction((tx) => tx.$executeRaw`
    INSERT INTO "MonitoringRecoveryReview"
      ("id", "idempotencyKey", "workspaceId", "monitoringId", "websiteId", "executionId", "operationId", "operatorId", "action", "reason", "evidence", "beforeState", "afterState", "requestFingerprint")
    VALUES
      (${`${prefix}-bad-execution`}, ${`${prefix}-bad-execution-key`}, ${left.workspace.id}, ${left.monitoring.id}, ${left.website.id}, ${right.execution.id}, ${left.execution.usageOperationId}, ${`${prefix}_link`}, 'release_unstarted', ${reason}, ${evidence}::jsonb, ${state}::jsonb, ${state}::jsonb, ${fingerprint})
  `));
  assert.equal(await db().monitoringRecoveryReview.count({ where: { workspaceId: { in: [left.workspace.id, right.workspace.id] } } }), 0);
});

serial("a moved monitor pointer does not leave a release without its review", async () => {
  const operatorId = `${prefix}_pointer`;
  const target = await claim(await makeMonitor("pointer"), "2026-W26");
  await grant(operatorId, target.workspace.id, ["monitoring.recovery.resolve"]);
  await db().monitoring.update({ where: { id: target.monitoring.id }, data: { currentExecutionId: null } });
  const result = await reconcileMonitoring(db(), requestFor(target, { operatorId, idempotencyKey: `${prefix}-pointer` }));
  const monitor = await db().monitoring.findUnique({ where: { id: target.monitoring.id } });
  assert.equal(result.status, "released");
  assert.equal(result.reviewId != null, true);
  assert.equal(monitor.currentExecutionId, null);
  assert.equal((await db().monitoringExecution.findUnique({ where: { id: target.execution.id } })).phase, "failed");
  assert.equal((await db().visibilityUsageOperation.findUnique({ where: { id: target.execution.usageOperationId } })).status, "released");
  assert.equal(await reserved(target.workspace.id), 0);
});

serial("route guards reject the wrong content type and a cron header cannot authorize a release", async () => {
  const target = await claim(await makeMonitor("route"), "2026-W27");
  const env = { NEXT_PUBLIC_SITE_URL: "https://agenticaso.test", NODE_ENV: "production" };
  const plain = new Request("https://agenticaso.test/api/internal/monitoring/reconcile", {
    method: "POST",
    headers: { "content-type": "text/plain", origin: "https://agenticaso.test", "sec-fetch-site": "same-origin", "content-length": "2" },
    body: "{}",
  });
  const wrongType = await handleReconciliationRequest(db(), plain, { userId: `${prefix}_route`, env, reconcile: async () => { throw new Error("must not run"); } });
  const anonymous = new Request("https://agenticaso.test/api/internal/monitoring/reconcile", {
    method: "POST",
    headers: {
      "content-type": "application/json", origin: "https://agenticaso.test", "sec-fetch-site": "same-origin",
      "content-length": "2", authorization: "Bearer cron-secret",
    },
    body: "{}",
  });
  const noClerk = await handleReconciliationRequest(db(), anonymous, { userId: "  ", env, reconcile: async () => { throw new Error("must not run"); } });
  assert.equal(wrongType.status, 415);
  assert.equal(noClerk.status, 401);
  assert.equal(await reserved(target.workspace.id), 3);
  assert.equal(await db().monitoringRecoveryReview.count({ where: { workspaceId: target.workspace.id } }), 0);
});

serial("cleanup removes fixtures that are not protected by an append-only review", async () => {
  const workspaces = await db().workspace.findMany({
    where: { clerkUserId: { startsWith: prefix } }, select: { id: true },
  });
  const ids = workspaces.map((row) => row.id);
  const protectedReviews = ids.length
    ? await db().monitoringRecoveryReview.findMany({ where: { workspaceId: { in: ids } }, select: { workspaceId: true } })
    : [];
  const protectedVisibility = ids.length
    ? await db().visibilityRecoveryReview.findMany({ where: { workspaceId: { in: ids } }, select: { workspaceId: true } })
    : [];
  const keep = new Set([...protectedReviews, ...protectedVisibility].map((row) => row.workspaceId));
  const removable = ids.filter((id) => !keep.has(id));
  if (removable.length) {
    await db().websiteCapacityReservation.deleteMany({ where: { workspaceId: { in: removable } } });
    await db().monitoring.updateMany({ where: { website: { workspaceId: { in: removable } } }, data: { currentExecutionId: null } });
    await db().monitoringExecution.deleteMany({ where: { workspaceId: { in: removable } } });
    await db().visibilityUsageOperation.deleteMany({ where: { workspaceId: { in: removable } } });
    await db().workspace.deleteMany({ where: { id: { in: removable } } });
  }
  await disconnectAll(clients);
});
