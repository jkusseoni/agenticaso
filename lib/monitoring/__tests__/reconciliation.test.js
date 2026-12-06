import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { changeRecoveryAdminGrant } from "../../billing/visibility-recovery-grant-admin.js";
import { createRecoveryGrantOperatorAuthorizer } from "../../billing/visibility-recovery-operator-policy.js";
import { isRecoveryAdminAuthorized } from "../../billing/visibility-recovery-rbac.js";
import { manualExecutionId, usageOperationIdForExecution } from "../execution.js";
import { getMonitoring } from "../customer-api.js";
import {
  parseReconciliationRequest,
  reconcileMonitoring,
  reconcileMonitoringAsClerk,
  requestFingerprint,
} from "../reconciliation.js";
import { assertMigrationExpectation } from "../../testing/rc1-postgres-target.mjs";
import {
  customerAttemptStatus,
  customerMonitoringSummary,
  shouldClearPendingAttempt,
} from "../customer-status.js";

const executionId = "sched:mon-1:2026-W01";
const operationId = usageOperationIdForExecution(executionId);

function baseRequest(overrides = {}) {
  return {
    action: "release_unstarted",
    workspaceId: "ws-1",
    monitoringId: "mon-1",
    executionId,
    idempotencyKey: "release-key-000001",
    operatorId: "operator-1",
    reason: "Provider marker was never written.",
    evidence: ["execution:claimed", "audit:absent"],
    ...overrides,
  };
}

function memory(seed = {}) {
  const state = {
    grant: {
      enabled: true,
      permissions: ["monitoring.recovery.resolve", "monitoring.recovery.review", "monitoring.recovery.read"],
      workspaceIds: ["ws-1"],
      ...(seed.grant || {}),
    },
    execution: {
      id: executionId, monitoringId: "mon-1", websiteId: "site-1", workspaceId: "ws-1", phase: "claimed",
      auditId: null, fence: "fence-1", usageOperationId: operationId, ...(seed.execution || {}),
    },
    operation: {
      id: operationId, workspaceId: "ws-1", purpose: "monitoring", status: "reserved",
      reservedAiTests: 3, usagePeriodId: "period-1", ...(seed.operation || {}),
    },
    period: { aiTestsReserved: 7, ...(seed.period || {}) },
    monitor: {
      id: "mon-1", websiteId: "site-1", workspaceId: "ws-1", lastStatus: "running", lastError: null,
      currentExecutionId: executionId, ...(seed.monitor || {}),
    },
    reviews: [],
    executionCount: seed.executionCount ?? 1,
    loseRelease: seed.loseRelease === true,
  };
  let tail = Promise.resolve();
  const tx = {
    async $queryRaw(strings, ...values) {
      const sql = strings.join(" ");
      if (sql.includes("VisibilityRecoveryAdminGrant")) return state.grant.enabled === null ? [] : [state.grant];
      if (sql.includes("MonitoringRecoveryReview")) {
        return state.reviews.filter((row) => row.idempotencyKey === values[0]);
      }
      if (sql.includes("FROM \"VisibilityUsageOperation\"")) {
        return state.operation?.id === values[0] ? [state.operation] : [];
      }
      if (sql.includes("JOIN \"Website\"")) return state.monitor?.id === values[0] ? [state.monitor] : [];
      return [{ id: "locked", lockResult: "1" }];
    },
    async $executeRaw(strings) {
      const sql = strings.join(" ");
      if (sql.includes("aiTestsReserved")) {
        state.period.aiTestsReserved -= state.operation.reservedAiTests;
      }
      return 1;
    },
    monitoringExecution: {
      findUnique: async () => state.execution,
      updateMany: async ({ data }) => {
        if (state.loseRelease) {
          state.execution.phase = "provider_started";
          return { count: 0 };
        }
        if (!state.execution || state.execution.phase !== "claimed") return { count: 0 };
        Object.assign(state.execution, data);
        return { count: 1 };
      },
      count: async () => state.executionCount,
    },
    monitoring: {
      updateMany: async ({ where, data }) => {
        if (where.currentExecutionId && where.currentExecutionId !== state.monitor.currentExecutionId) return { count: 0 };
        Object.assign(state.monitor, data);
        return { count: 1 };
      },
    },
    visibilityUsageOperation: {
      update: async ({ data }) => Object.assign(state.operation, data),
    },
    monitoringRecoveryReview: {
      create: async ({ data }) => {
        if (state.reviews.some((row) => row.idempotencyKey === data.idempotencyKey)) {
          const error = new Error("unique");
          error.code = "P2002";
          throw error;
        }
        const row = { id: `review-${state.reviews.length + 1}`, ...data };
        state.reviews.push(row);
        return { id: row.id };
      },
    },
  };
  return {
    state,
    $transaction(fn) {
      const run = tail.then(async () => {
        const snapshot = structuredClone(state);
        try {
          return await fn(tx);
        } catch (error) {
          state.grant = snapshot.grant;
          state.execution = snapshot.execution;
          state.operation = snapshot.operation;
          state.period = snapshot.period;
          state.monitor = snapshot.monitor;
          state.reviews = snapshot.reviews;
          state.executionCount = snapshot.executionCount;
          state.loseRelease = snapshot.loseRelease;
          throw error;
        }
      });
      tail = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

describe("monitoring reconciliation authorization", () => {
  it("rejects a missing operator and a visibility-only grant", async () => {
    assert.equal(parseReconciliationRequest(baseRequest({ operatorId: "" })).status, "denied");
    const db = memory({ grant: { permissions: ["visibility.recovery.hold", "visibility.recovery.read"] } });
    const result = await reconcileMonitoring(db, baseRequest());
    assert.equal(result.status, "denied");
    assert.equal(db.state.operation.status, "reserved");
    assert.equal(db.state.reviews.length, 0);
  });

  it("rejects a disabled grant, another workspace, and the wrong monitoring permission", async () => {
    assert.equal((await reconcileMonitoring(memory({ grant: { enabled: false } }), baseRequest())).status, "denied");
    assert.equal((await reconcileMonitoring(memory({ grant: { workspaceIds: ["ws-other"] } }), baseRequest())).status, "denied");
    const reader = memory({ grant: { permissions: ["monitoring.recovery.read"] } });
    assert.equal((await reconcileMonitoring(reader, baseRequest())).status, "denied");
    assert.equal(isRecoveryAdminAuthorized({
      actorId: "operator-1", enabled: true, workspaceIds: ["ws-1"],
      permissions: ["monitoring.recovery.resolve"],
    }, { actorId: "operator-1", workspaceId: "ws-1", permission: "visibility.recovery.hold" }), false);
  });

  it("sees a grant revocation before releasing credits", async () => {
    const db = memory();
    db.state.grant.enabled = false;
    const result = await reconcileMonitoring(db, baseRequest());
    assert.equal(result.status, "denied");
    assert.equal(db.state.period.aiTestsReserved, 7);
  });

  it("ignores a client-supplied operator id and rejects self-grant", async () => {
    const db = memory();
    const result = await reconcileMonitoringAsClerk(db, baseRequest({ operatorId: "attacker" }), {
      getAuth: async () => ({ userId: "operator-1" }),
    });
    assert.equal(result.status, "released");
    assert.equal(db.state.reviews[0].operatorId, "operator-1");
    const authorize = createRecoveryGrantOperatorAuthorizer({ operatorIds: ["operator-1"] });
    assert.equal(await authorize({ operator: { id: "operator-1" }, action: "grant", targetActorId: "operator-1" }), false);
  });
});

describe("monitoring reconciliation actions", () => {
  it("rejects invalid evidence, reason, and idempotency keys", () => {
    assert.equal(parseReconciliationRequest(baseRequest({ evidence: [] })).status, "rejected");
    assert.equal(parseReconciliationRequest(baseRequest({ evidence: ["raw answer"] })).status, "rejected");
    assert.equal(parseReconciliationRequest(baseRequest({ reason: "" })).status, "rejected");
    assert.equal(parseReconciliationRequest(baseRequest({ idempotencyKey: "short" })).status, "rejected");
  });

  it("releases a claimed execution once and replays the same request", async () => {
    const db = memory();
    const first = await reconcileMonitoring(db, baseRequest());
    const second = await reconcileMonitoring(db, baseRequest());
    assert.equal(first.status, "released");
    assert.equal(second.status, "idempotent");
    assert.equal(db.state.execution.phase, "failed");
    assert.equal(db.state.operation.status, "released");
    assert.equal(db.state.period.aiTestsReserved, 4);
    assert.equal(db.state.reviews.length, 1);
  });

  it("conflicts when the same key is reused for a different request", async () => {
    const db = memory();
    await reconcileMonitoring(db, baseRequest());
    const conflict = await reconcileMonitoring(db, baseRequest({ reason: "A different reason." }));
    assert.equal(conflict.status, "conflict");
    assert.equal(conflict.reviewId, undefined);
    assert.equal(db.state.reviews.length, 1);
  });

  it("does not release a committed operation or an ambiguous provider phase", async () => {
    const committed = memory({ operation: { status: "committed" } });
    assert.equal((await reconcileMonitoring(committed, baseRequest())).status, "committed");
    assert.equal(committed.state.period.aiTestsReserved, 7);
    const started = memory({ execution: { phase: "provider_started" } });
    const held = await reconcileMonitoring(started, baseRequest({
      action: "hold", idempotencyKey: "hold-key-000000001",
    }));
    assert.equal(held.status, "recorded");
    assert.equal(started.state.operation.status, "reserved");
    assert.equal(started.state.period.aiTestsReserved, 7);
  });

  it("records a legacy escalation without changing the aggregate hold", async () => {
    const db = memory({
      monitor: { lastStatus: "reconciliation_required", lastError: "legacy_running_unreconciled", currentExecutionId: null },
      executionCount: 0,
      period: { aiTestsReserved: 7 },
    });
    const result = await reconcileMonitoring(db, baseRequest({
      action: "escalate_unproven_hold",
      executionId: null,
      idempotencyKey: "legacy-key-00000001",
      evidence: ["monitor:legacy"],
    }));
    assert.equal(result.status, "recorded");
    assert.equal(result.afterState.aggregateHold, "unproven");
    assert.equal(db.state.period.aiTestsReserved, 7);
    assert.equal(db.state.operation.status, "reserved");
  });

  it("lets only one of a provider start and an operator release win", async () => {
    const db = memory({ loseRelease: true });
    await assert.rejects(() => reconcileMonitoring(db, baseRequest()), /lost ownership/);
    assert.equal(db.state.execution.phase, "claimed");
    assert.equal(db.state.operation.status, "reserved");
    assert.equal(db.state.period.aiTestsReserved, 7);
    assert.equal(db.state.reviews.length, 0);
  });

  it("rejects a second operator after the first release", async () => {
    const db = memory();
    assert.equal((await reconcileMonitoring(db, baseRequest())).status, "released");
    const second = await reconcileMonitoring(db, baseRequest({
      operatorId: "operator-2",
      idempotencyKey: "release-key-000002",
    }));
    assert.equal(second.status, "rejected");
    assert.equal(db.state.reviews.length, 1);
    assert.equal(db.state.period.aiTestsReserved, 4);
  });

  it("resolves two identical requests as one release", async () => {
    const db = memory();
    const [first, second] = await Promise.all([
      reconcileMonitoring(db, baseRequest()),
      reconcileMonitoring(db, baseRequest()),
    ]);
    assert.deepEqual([first.status, second.status].sort(), ["idempotent", "released"]);
    assert.equal(db.state.reviews.length, 1);
    assert.equal(db.state.period.aiTestsReserved, 4);
  });

  it("rejects another workspace's execution before writing a review", async () => {
    const db = memory({ grant: { workspaceIds: ["ws-1", "ws-2"] } });
    const result = await reconcileMonitoring(db, baseRequest({ workspaceId: "ws-2" }));
    assert.equal(result.status, "rejected");
    assert.equal(db.state.reviews.length, 0);
    assert.equal(db.state.operation.status, "reserved");
  });

  it("accepts a monitoring grant permission and still rejects a visibility settlement permission", async () => {
    let created = null;
    const db = {
      $transaction: async (fn) => fn({
        $queryRaw: async () => [{ lockResult: "1" }],
        visibilityRecoveryAdminGrant: {
          findUnique: async () => null,
          upsert: async ({ create }) => { created = create; return create; },
        },
        visibilityRecoveryGrantAudit: { create: async () => ({}) },
      }),
    };
    const authorizeOperator = async () => true;
    const granted = await changeRecoveryAdminGrant(db, {
      operatorId: "grant-admin",
      targetActorId: "operator-1",
      workspaceIds: ["ws-1"],
      permissions: ["monitoring.recovery.resolve"],
      reason: "monitoring release only",
      action: "grant",
    }, { authorizeOperator });
    assert.equal(granted.status, "granted");
    assert.deepEqual(created.permissions, ["monitoring.recovery.resolve"]);
    await assert.rejects(() => changeRecoveryAdminGrant(db, {
      operatorId: "grant-admin",
      targetActorId: "operator-1",
      workspaceIds: ["ws-1"],
      permissions: ["visibility.recovery.settle"],
      reason: "not a monitoring permission",
      action: "grant",
    }, { authorizeOperator }), TypeError);
  });

  it("rejects a mismatched execution operation link", async () => {
    const db = memory({ execution: { usageOperationId: "usage:other" } });
    assert.equal((await reconcileMonitoring(db, baseRequest())).status, "rejected");
    assert.equal(db.state.reviews.length, 0);
  });

  it("keeps the prepared migration expectation strict", () => {
    assert.doesNotThrow(() => assertMigrationExpectation(23));
    assert.doesNotThrow(() => assertMigrationExpectation(24));
    assert.doesNotThrow(() => assertMigrationExpectation(25));
    assert.throws(() => assertMigrationExpectation(22), /Rejected migration expectation/);
    assert.throws(() => assertMigrationExpectation(20), /Rejected migration expectation/);
    assert.throws(() => assertMigrationExpectation(26), /Rejected migration expectation/);
    const sql = readFileSync("prisma/migrations/20261130093000_monitoring_recovery_review/migration.sql", "utf8");
    assert.match(sql, /BEFORE UPDATE OR DELETE/);
    assert.match(sql, /BEFORE TRUNCATE/);
    assert.match(sql, /MonitoringRecoveryReview_monitor_owner_fkey/);
    assert.match(sql, /MonitoringRecoveryReview_website_owner_fkey/);
    assert.match(sql, /MonitoringRecoveryReview_execution_owner_fkey/);
    assert.match(sql, /MonitoringRecoveryReview_operation_owner_fkey/);
    assert.match(sql, /MonitoringRecoveryReview_immutable/);
    assert.match(sql, /MonitoringRecoveryReview_no_truncate/);
    assert.match(sql, /ON UPDATE RESTRICT ON DELETE RESTRICT/);
    assert.doesNotMatch(sql, /ON UPDATE CASCADE/);
    assert.match(sql, /"websiteId" TEXT NOT NULL/);
    assert.match(sql, /"monitoringId" TEXT NOT NULL/);
    assert.match(sql, /escalate_unproven_hold/);
    assert.match(sql, /CURRENT_TIMESTAMP AT TIME ZONE 'UTC'/);
    assert.equal(requestFingerprint(baseRequest()).length, 64);
    const kolkata = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(new Date("2026-11-30T03:50:00.000Z"));
    assert.equal(kolkata, "09:20");
  });
});

describe("customer monitoring status", () => {
  it("does not call a blocked monitor an active investigation before a review exists", () => {
    const summary = customerMonitoringSummary({ lastStatus: "reconciliation_required", reviewCount: 0 });
    assert.equal(summary.state, "under_review");
    assert.equal(summary.billing, "unknown");
    assert.equal(summary.reviewStarted, false);
    assert.equal(summary.message.includes("under review"), false);
    const reviewed = customerMonitoringSummary({
      execution: { phase: "reconciliation_required" },
      operation: { status: "reserved" },
      reviewCount: 1,
    });
    assert.equal(reviewed.reviewStarted, true);
    assert.equal(reviewed.billing, "reserved");
  });

  it("does not clear a pending key because a different current execution completed", () => {
    assert.equal(shouldClearPendingAttempt({
      pendingKey: "attempt-key-000001",
      lookedUpAttempt: null,
    }), false);
    assert.equal(shouldClearPendingAttempt({
      pendingKey: "attempt-key-000001",
      lookedUpAttempt: {
        identified: true,
        attemptKey: "attempt-key-000002",
        summary: { state: "completed" },
      },
    }), false);
    assert.equal(shouldClearPendingAttempt({
      pendingKey: "attempt-key-000001",
      lookedUpAttempt: {
        identified: true,
        attemptKey: "attempt-key-000001",
        isCurrent: false,
        summary: { state: "failed" },
      },
    }), true);
  });

  it("looks up the exact manual attempt and hides another customer's monitor", async () => {
    const attemptKey = "attempt-key-000001";
    const execution = {
      id: manualExecutionId("mon-1", attemptKey),
      monitoringId: "mon-1",
      workspaceId: "ws-1",
      phase: "failed",
      usageOperation: { status: "released", purpose: "monitoring" },
    };
    const db = {
      monitoringExecution: { findUnique: async ({ where }) => where.id === execution.id ? execution : null },
      monitoringRecoveryReview: { count: async () => 0 },
      monitoring: {
        findFirst: async ({ where }) => where.website.workspace.clerkUserId === "user-1"
          ? { id: "mon-1", websiteId: "site-1", frequency: "weekly", active: true, currentExecutionId: "sched:other", website: { workspaceId: "ws-1" } }
          : null,
      },
    };
    const found = await customerAttemptStatus(db, {
      monitoring: { id: "mon-1", workspaceId: "ws-1", currentExecutionId: "sched:other" },
      attemptKey,
    });
    assert.equal(found.identified, true);
    assert.equal(found.isCurrent, false);
    assert.equal(found.summary.state, "failed");
    assert.equal(found.summary.billing, "released");
    const missing = await customerAttemptStatus(db, {
      monitoring: { id: "mon-1", workspaceId: "ws-1" },
      attemptKey: "attempt-key-000099",
    });
    assert.equal(missing.identified, false);
    const hidden = await getMonitoring(db, { monitoringId: "mon-1", clerkUserId: "user-2" });
    assert.equal(hidden.status, 404);
    const visible = await getMonitoring(db, {
      monitoringId: "mon-1", clerkUserId: "user-1", attemptKey,
    });
    assert.equal(visible.status, 200);
    const body = await visible.json();
    assert.equal(body.attempt.identified, true);
    assert.equal(body.attempt.isCurrent, false);
    assert.equal(Object.hasOwn(body.monitoring, "fence"), false);
  });
});
