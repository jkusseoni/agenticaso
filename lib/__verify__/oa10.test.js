/**
 * OA-10 regression tests. Each one calls the real production function.
 * Written to fail on the unfixed tree and pass after the fix.
 * No source-string checks. Network, DNS, Paddle, and the database are mocked.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { siteSignals } from "../ai/audit.js";
import { processPaddleWebhook } from "../billing/paddle-webhook.js";
import { releaseVisibilityOperation } from "../billing/visibility-reservation.js";
import { settleVisibilityOperation } from "../billing/visibility-settlement.js";
import { recordVisibilityRecoveryHold, visibilityRecoveryProof } from "../billing/visibility-recovery-audit.js";
import { recoverVisibilityCapacity } from "../billing/visibility-capacity-recovery.js";
import {
  releaseMonitoringOperation,
  settleMonitoringOperation,
} from "../billing/monitoring-settlement.js";
import { reconcileMonitoring, requestFingerprint } from "../monitoring/reconciliation.js";
import { usageOperationIdForExecution } from "../monitoring/execution.js";
import { persistCompletedAudit } from "../db/persist.js";

const PUBLIC_IP = "93.184.216.34";
const CAP_MS = 20_000;
const PRICE_ID = "pri_oa10_pro";

// ---------------------------------------------------------------------------
// F1 — siteSignals must clamp an oversized timeout to 20000ms, and must leave
// a smaller requested timeout alone (min, not a forced cap).
// ---------------------------------------------------------------------------

test("F1: siteSignals clamps an oversized timeout to 20000ms and keeps a smaller one", async () => {
  const lookupFn = async () => [{ address: PUBLIC_IP, family: 4 }];
  const capture = () => {
    let seen = null;
    const requestFn = async (_url, _address, options) => {
      seen = options?.timeoutMs ?? null;
      return { status: 200, headers: {}, body: Buffer.from("<title>x</title>") };
    };
    return {
      requestFn,
      read: () => seen,
    };
  };

  const oversized = capture();
  await siteSignals("https://shop.example/", {
    timeoutMs: 600_000,
    lookupFn,
    requestFn: oversized.requestFn,
  });
  const big = oversized.read();
  assert.ok(big <= CAP_MS, `effective timeout must be <= ${CAP_MS}ms, observed ${big}`);
  assert.ok(big > CAP_MS - 1_000, `effective timeout must stay at the cap, observed ${big}`);

  const modest = capture();
  await siteSignals("https://shop.example/", {
    timeoutMs: 1_500,
    lookupFn,
    requestFn: modest.requestFn,
  });
  const small = modest.read();
  assert.ok(small <= 1_500 && small > 1_000, `a 1500ms request must not be raised, observed ${small}`);
});

// ---------------------------------------------------------------------------
// F2 — transaction.completed with no billing_period still records
// firstPaidTransactionId when it belongs to the subscription.
// Both delivery orders. A later billing period must not claim the id.
// ---------------------------------------------------------------------------

function billingDb(seed = []) {
  const subs = new Map(seed.map((row) => [row.workspaceId, { ...row }]));
  const events = new Map();
  const api = {
    billingWebhookEvent: {
      async create({ data }) {
        if (events.has(data.id)) {
          const error = new Error("duplicate");
          error.code = "P2002";
          throw error;
        }
        events.set(data.id, { ...data });
        return events.get(data.id);
      },
      async findUnique({ where }) {
        return events.get(where.id) || null;
      },
      async update({ where, data }) {
        Object.assign(events.get(where.id), data);
        return events.get(where.id);
      },
    },
    workspace: {
      async findUnique({ where }) {
        if (where.id === "ws_A" || where.clerkUserId === "user_A") {
          return { id: "ws_A", clerkUserId: "user_A" };
        }
        return null;
      },
    },
    async $transaction(fn) {
      return fn(api);
    },
    async $queryRaw(strings, workspaceId) {
      const sql = Array.isArray(strings) ? strings.join(" ") : "";
      if (sql.includes('FROM "Workspace"') && workspaceId === "ws_A") {
        return [{ id: "ws_A", clerkUserId: "user_A" }];
      }
      return [];
    },
    subscription: {
      async findUnique({ where }) {
        return subs.get(where.workspaceId) || null;
      },
      async upsert({ where, create, update }) {
        const existing = subs.get(where.workspaceId);
        if (!existing) {
          const row = { firstPaidAt: null, firstPaidTransactionId: null, ...create };
          subs.set(where.workspaceId, row);
          return row;
        }
        Object.assign(existing, update);
        return existing;
      },
      async updateMany({ where, data }) {
        const row = subs.get(where.workspaceId);
        if (!row) return { count: 0 };
        if (where.providerSubscriptionId && row.providerSubscriptionId !== where.providerSubscriptionId) {
          return { count: 0 };
        }
        if ("firstPaidAt" in where && where.firstPaidAt === null && row.firstPaidAt != null) return { count: 0 };
        if (where.firstPaidAt && typeof where.firstPaidAt === "object" && where.firstPaidAt.not === null && row.firstPaidAt == null) {
          return { count: 0 };
        }
        if ("firstPaidTransactionId" in where && where.firstPaidTransactionId === null && row.firstPaidTransactionId != null) {
          return { count: 0 };
        }
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    _subs: subs,
  };
  return api;
}

function proItems() {
  return [{ price: { id: PRICE_ID }, quantity: 1 }];
}

const PERIOD = { starts_at: "2026-12-01T00:00:00Z", ends_at: "2027-01-01T00:00:00Z" };

function txnEvent(tag, occurredAt, extra = {}) {
  return {
    event_id: `evt_${tag}`,
    event_type: "transaction.completed",
    occurred_at: occurredAt,
    data: {
      id: `txn_${tag}`,
      status: "completed",
      subscription_id: `sub_${tag}`,
      customer_id: "ctm_oa10",
      items: proItems(),
      details: { totals: { grand_total: "2900", currency_code: "USD" } },
      custom_data: { workspaceId: "ws_A", clerkUserId: "user_A" },
      origin: "web",
      ...extra,
    },
  };
}

function activatedEvent(tag, occurredAt) {
  return {
    event_id: `evt_${tag}_sub`,
    event_type: "subscription.activated",
    occurred_at: occurredAt,
    data: {
      id: `sub_${tag}`,
      status: "active",
      customer_id: "ctm_oa10",
      items: proItems(),
      current_billing_period: PERIOD,
      custom_data: { workspaceId: "ws_A", clerkUserId: "user_A" },
    },
  };
}

async function deliver(db, event) {
  await processPaddleWebhook(db, {
    eventId: event.event_id,
    eventType: event.event_type,
    data: event.data,
    payload: event,
  });
}

test("F2: a subscription transaction without billing_period records firstPaidTransactionId in either order", async () => {
  process.env.PADDLE_PRICE_ID_PRO = PRICE_ID;

  const txnFirst = billingDb();
  await deliver(txnFirst, txnEvent("order_a", "2026-12-17T00:00:00.000Z"));
  await deliver(txnFirst, activatedEvent("order_a", "2026-12-17T00:00:01.000Z"));
  assert.equal(txnFirst._subs.get("ws_A")?.firstPaidTransactionId, "txn_order_a");

  const subFirst = billingDb();
  await deliver(subFirst, activatedEvent("order_b", "2026-12-17T00:00:00.000Z"));
  await deliver(subFirst, txnEvent("order_b", "2026-12-17T00:00:02.000Z"));
  const row = subFirst._subs.get("ws_A");
  assert.equal(row?.firstPaidTransactionId, "txn_order_b");
  assert.equal(new Date(row.firstPaidAt).toISOString(), "2026-12-17T00:00:00.000Z");

  const renewal = billingDb([{
    workspaceId: "ws_A",
    plan: "pro",
    status: "active",
    provider: "paddle",
    providerSubscriptionId: "sub_order_c",
    currentPeriodStart: new Date(PERIOD.starts_at),
    currentPeriodEnd: new Date(PERIOD.ends_at),
    lastPaddleEventAt: new Date("2026-12-17T00:00:00.000Z"),
    firstPaidAt: new Date("2026-12-17T00:00:00.000Z"),
    firstPaidTransactionId: null,
  }]);
  await deliver(renewal, txnEvent("order_c", "2027-02-01T00:00:00.000Z", {
    id: "txn_renewal",
    subscription_id: "sub_order_c",
    billing_period: { starts_at: "2027-02-01T00:00:00Z", ends_at: "2027-03-01T00:00:00Z" },
  }));
  assert.equal(renewal._subs.get("ws_A").firstPaidTransactionId, null);
});

// ---------------------------------------------------------------------------
// F3 / F4 — SELECT FOR UPDATE must not lock another tenant's row.
// Not-found and wrong-tenant return the same response.
// The mock locks a foreign row only when the SQL the real function sends
// does not constrain workspaceId. That is the observable bug.
// ---------------------------------------------------------------------------

function createLockDb(seed) {
  const foreignLocks = [];
  let caller = null;
  const tx = {
    async $queryRaw(strings, ...values) {
      const sql = strings.join(" ");
      if (sql.includes('FROM "Workspace"') && sql.includes("FOR UPDATE")) {
        return [{ id: values[0], clerkUserId: "clerk" }];
      }
      if (sql.includes('FROM "VisibilityUsageOperation"') && sql.includes("FOR UPDATE")) {
        return takeLock("vuo", seed.operations, sql, values);
      }
      if (sql.includes('FROM "MonitoringExecution"') && sql.includes("FOR UPDATE")) {
        return takeLock("execution", seed.executions, sql, values);
      }
      if (sql.includes('FROM "Website"')) return [{ id: values[0] }];
      if (sql.includes('FROM "Monitoring"') && sql.includes("FOR UPDATE")) return [{ id: values[0] }];
      if (sql.includes("VisibilityRecoveryAdminGrant")) return [seed.grant];
      if (sql.includes("MonitoringRecoveryReview")) return [];
      return [{ id: "locked", lockResult: "1" }];
    },
    async $executeRaw() {
      return 1;
    },
    monitoringExecution: {
      async findUnique({ where }) {
        return seed.executions.find((row) => row.id === where.id) || null;
      },
      async updateMany() {
        return { count: 1 };
      },
    },
    monitoring: {
      async findUnique() {
        return null;
      },
      async updateMany() {
        return { count: 1 };
      },
    },
    visibilityUsageOperation: {
      async update() {
        return {};
      },
      async updateMany() {
        return { count: 0 };
      },
    },
    monitoringRecoveryReview: {
      async create({ data }) {
        return { id: "review-1", ...data };
      },
    },
  };

  function whereClause(sql) {
    const idx = sql.toUpperCase().lastIndexOf(" WHERE ");
    return idx === -1 ? "" : sql.slice(idx);
  }

  function takeLock(table, rows, sql, values) {
    const row = rows.find((item) => item.id === values[0]);
    if (!row) return [];
    // A selected "workspaceId" column is not a tenant filter. Only the WHERE
    // clause decides whether this lock can see another tenant's row.
    const scoped = whereClause(sql).includes('"workspaceId"');
    if (scoped) {
      if (row.workspaceId !== values[1]) return [];
      return [{ ...row }];
    }
    if (caller && row.workspaceId !== caller) {
      foreignLocks.push({ table, id: row.id, workspaceId: row.workspaceId });
    }
    return [{ ...row }];
  }

  return {
    foreignLocks,
    setCaller(workspaceId) {
      caller = workspaceId;
    },
    tx,
    $transaction: (fn) => fn(tx),
    $queryRaw: tx.$queryRaw,
    monitoringExecution: tx.monitoringExecution,
  };
}

function outcomeOf(result) {
  if (result && result.thrown) return { thrown: true, message: result.message, code: result.code || null };
  return result;
}

async function callOutcome(fn) {
  try {
    return await fn();
  } catch (error) {
    return { thrown: true, message: error.message, code: error.code || null };
  }
}

async function assertIsolated(db, label, missing, foreign) {
  db.foreignLocks.length = 0;
  db.setCaller("ws_B");
  const absent = outcomeOf(await callOutcome(missing));
  db.foreignLocks.length = 0;
  db.setCaller("ws_B");
  const wrong = outcomeOf(await callOutcome(foreign));
  assert.deepEqual(wrong, absent, `${label}: wrong-tenant response differs from not-found`);
  assert.deepEqual(db.foreignLocks, [], `${label}: wrong-tenant locked ${JSON.stringify(db.foreignLocks)}`);
}

const GRANT = {
  enabled: true,
  permissions: ["monitoring.recovery.resolve", "monitoring.recovery.review"],
  workspaceIds: ["ws_B"],
};

test("F3: VisibilityUsageOperation locks include workspaceId and hide cross-tenant ids", async () => {
  const opForeign = {
    id: "op-foreign", workspaceId: "ws_A", purpose: "visibility", status: "reserved",
    reservedAiTests: 1, usagePeriodId: "period-a", providerStartedAt: null, auditId: null,
  };
  const execOwned = {
    id: "exec-b", workspaceId: "ws_B", monitoringId: "mon-b", fence: "fence-b",
    usageOperationId: "op-foreign", phase: "audit_persisted", websiteId: "site-b", auditId: null,
  };
  const execOwnedMissing = { ...execOwned, id: "exec-no-op", usageOperationId: "op-missing" };
  const execClaimed = { ...execOwned, id: "exec-claimed", phase: "claimed", usageOperationId: "op-foreign" };
  const execClaimedMissing = { ...execClaimed, id: "exec-no-op-claimed", usageOperationId: "op-missing" };
  const derivedId = usageOperationIdForExecution("exec-recon");
  const missingDerivedId = usageOperationIdForExecution("exec-none");
  const execRecon = {
    id: "exec-recon", workspaceId: "ws_B", monitoringId: "mon-b", fence: "fence-r",
    usageOperationId: derivedId, phase: "claimed", websiteId: "site-b", auditId: null,
  };
  const execReconMissing = { ...execRecon, id: "exec-none", usageOperationId: missingDerivedId };
  const opRecon = { ...opForeign, id: derivedId, purpose: "monitoring", workspaceId: "ws_A" };

  const db = createLockDb({
    operations: [opForeign, opRecon],
    executions: [execOwned, execOwnedMissing, execClaimed, execClaimedMissing, execRecon, execReconMissing],
    grant: GRANT,
  });

  await assertIsolated(
    db,
    "releaseVisibilityOperation",
    () => releaseVisibilityOperation(db, { operationId: "op-missing", workspaceId: "ws_B" }),
    () => releaseVisibilityOperation(db, { operationId: "op-foreign", workspaceId: "ws_B" }),
  );
  await assertIsolated(
    db,
    "settleVisibilityOperation",
    () => settleVisibilityOperation(db, { operationId: "op-missing", workspaceId: "ws_B", actualAiTests: 0 }),
    () => settleVisibilityOperation(db, { operationId: "op-foreign", workspaceId: "ws_B", actualAiTests: 0 }),
  );
  const proof = visibilityRecoveryProof("reviewer-1");
  const hold = (operationId) => recordVisibilityRecoveryHold(db, {
    operationId, workspaceId: "ws_B", reviewerId: "reviewer-1", evidence: ["incident:1"], reason: "Manual review",
  }, proof);
  await assertIsolated(db, "recordVisibilityRecoveryHold", () => hold("op-missing"), () => hold("op-foreign"));
  await assertIsolated(
    db,
    "recoverVisibilityCapacity",
    () => recoverVisibilityCapacity(db, { operationId: "op-missing", workspaceId: "ws_B" }),
    () => recoverVisibilityCapacity(db, { operationId: "op-foreign", workspaceId: "ws_B" }),
  );
  await assertIsolated(
    db,
    "settleMonitoringOperation",
    () => settleMonitoringOperation(db, {
      operationId: "op-missing", executionId: "exec-no-op", workspaceId: "ws_B",
      monitoringId: "mon-b", fence: "fence-b", actualAiTests: 0,
    }),
    () => settleMonitoringOperation(db, {
      operationId: "op-foreign", executionId: "exec-b", workspaceId: "ws_B",
      monitoringId: "mon-b", fence: "fence-b", actualAiTests: 0,
    }),
  );
  await assertIsolated(
    db,
    "releaseMonitoringOperation",
    () => releaseMonitoringOperation(db.tx, {
      operationId: "op-missing", executionId: "exec-no-op-claimed", workspaceId: "ws_B",
      monitoringId: "mon-b", fence: "fence-b",
    }),
    () => releaseMonitoringOperation(db.tx, {
      operationId: "op-foreign", executionId: "exec-claimed", workspaceId: "ws_B",
      monitoringId: "mon-b", fence: "fence-b",
    }),
  );

  const request = (executionId) => reconcileMonitoring(db, {
    action: "release_unstarted",
    workspaceId: "ws_B",
    monitoringId: "mon-b",
    executionId,
    idempotencyKey: "oa10-recon-key-01",
    operatorId: "operator-1",
    reason: "Provider marker was never written.",
    evidence: ["execution:claimed"],
  });
  await assertIsolated(
    db,
    "reconcileMonitoring operation",
    () => request("exec-none"),
    () => request("exec-recon"),
  );
});

test("F4: MonitoringExecution locks include workspaceId and hide cross-tenant ids", async () => {
  const foreignExec = {
    id: "exec-a", workspaceId: "ws_A", monitoringId: "mon-a", fence: "fence-a",
    usageOperationId: "usage:exec-a", phase: "audit_persisted", websiteId: "site-a", auditId: null,
  };
  const db = createLockDb({
    operations: [],
    executions: [foreignExec],
    grant: GRANT,
  });

  await assertIsolated(
    db,
    "settleMonitoringOperation execution",
    () => settleMonitoringOperation(db, {
      operationId: "usage:missing", executionId: "exec-missing", workspaceId: "ws_B",
      monitoringId: "mon-b", fence: "fence-a", actualAiTests: 0,
    }),
    () => settleMonitoringOperation(db, {
      operationId: "usage:exec-a", executionId: "exec-a", workspaceId: "ws_B",
      monitoringId: "mon-a", fence: "fence-a", actualAiTests: 0,
    }),
  );
  await assertIsolated(
    db,
    "releaseMonitoringOperation execution",
    () => releaseMonitoringOperation(db.tx, {
      operationId: "usage:missing", executionId: "exec-missing", workspaceId: "ws_B",
      monitoringId: "mon-b", fence: "fence-a",
    }),
    () => releaseMonitoringOperation(db.tx, {
      operationId: "usage:exec-a", executionId: "exec-a", workspaceId: "ws_B",
      monitoringId: "mon-a", fence: "fence-a",
    }),
  );
  const persist = (executionId) => persistCompletedAudit(db, {
    clerkUserId: "user_B",
    v2Payload: { domain: "shop.example", byQuestion: [{ query: "q" }] },
    startedAt: new Date(),
    executionLink: { executionId, fence: "fence-a", workspaceId: "ws_B", monitoringId: "mon-a" },
  });
  await assertIsolated(db, "persistCompletedAudit", () => persist("exec-missing"), () => persist("exec-a"));

  const request = (executionId) => reconcileMonitoring(db, {
    action: "release_unstarted",
    workspaceId: "ws_B",
    monitoringId: "mon-a",
    executionId,
    idempotencyKey: "oa10-exec-key-001",
    operatorId: "operator-1",
    reason: "Provider marker was never written.",
    evidence: ["execution:claimed"],
  });
  await assertIsolated(db, "reconcileMonitoring execution", () => request("exec-missing"), () => request("exec-a"));
});

// ---------------------------------------------------------------------------
// F5 — tenant B reusing tenant A's idempotency key must not get `conflict`.
// The mock enforces uniqueness on (workspaceId, idempotencyKey), which is the
// constraint the hand-written migration installs. The production lookup has to
// filter by workspace or B still observes A's row and returns conflict.
// ---------------------------------------------------------------------------

test("F5: tenant B reusing tenant A's monitoring review key does not get conflict", async () => {
  const key = "shared-key-000001";
  const executionId = "exec-b";
  const operationId = usageOperationIdForExecution(executionId);
  const reviews = [{
    id: "review-a",
    idempotencyKey: key,
    workspaceId: "ws_A",
    monitoringId: "mon-a",
    executionId: "exec-a",
    operationId: "usage:exec-a",
    operatorId: "operator-1",
    action: "hold",
    requestFingerprint: "a".repeat(64),
    beforeState: {},
    afterState: {},
  }];
  const execution = {
    id: executionId, monitoringId: "mon-b", websiteId: "site-b", workspaceId: "ws_B",
    phase: "provider_started", auditId: null, fence: "fence-b", usageOperationId: operationId,
  };
  const operation = {
    id: operationId, workspaceId: "ws_B", purpose: "monitoring", status: "reserved",
    reservedAiTests: 3, usagePeriodId: "period-b",
  };
  const tx = {
    async $queryRaw(strings, ...values) {
      const sql = strings.join(" ");
      if (sql.includes("VisibilityRecoveryAdminGrant")) {
        return [{
          enabled: true,
          permissions: ["monitoring.recovery.review", "monitoring.recovery.resolve"],
          workspaceIds: ["ws_B"],
        }];
      }
      if (sql.includes("MonitoringRecoveryReview")) {
        const whereAt = sql.toUpperCase().lastIndexOf(" WHERE ");
        const where = whereAt === -1 ? "" : sql.slice(whereAt);
        const scoped = where.includes('"workspaceId"');
        return reviews.filter((row) => row.idempotencyKey === values[0] && (!scoped || row.workspaceId === values[1]));
      }
      if (sql.includes('FROM "MonitoringExecution"')) return [execution];
      if (sql.includes('FROM "VisibilityUsageOperation"')) return [operation];
      if (sql.includes('FROM "Website"')) return [{ id: "site-b" }];
      return [{ id: "locked", lockResult: "1" }];
    },
    async $executeRaw() {
      return 1;
    },
    monitoringExecution: {
      async findUnique() {
        return execution;
      },
      async updateMany() {
        return { count: 1 };
      },
    },
    monitoring: { async updateMany() { return { count: 1 }; } },
    visibilityUsageOperation: { async update() { return operation; } },
    monitoringRecoveryReview: {
      async create({ data }) {
        if (reviews.some((row) => row.workspaceId === data.workspaceId && row.idempotencyKey === data.idempotencyKey)) {
          const error = new Error("unique");
          error.code = "P2002";
          throw error;
        }
        const row = { id: "review-b", ...data };
        reviews.push(row);
        return { id: row.id };
      },
    },
  };
  const db = { $transaction: (fn) => fn(tx) };
  const result = await reconcileMonitoring(db, {
    action: "hold",
    workspaceId: "ws_B",
    monitoringId: "mon-b",
    executionId,
    idempotencyKey: key,
    operatorId: "operator-1",
    reason: "Same key, other tenant.",
    evidence: ["execution:claimed"],
  });
  assert.notEqual(result.status, "conflict");
  assert.equal(result.status, "recorded");
  assert.equal(reviews.filter((row) => row.workspaceId === "ws_B").length, 1);
  assert.equal(reviews.filter((row) => row.workspaceId === "ws_A").length, 1);
});

test("G1: a subscription_charge without billing_period leaves a null firstPaidTransactionId null", async () => {
  process.env.PADDLE_PRICE_ID_PRO = PRICE_ID;
  const origins = ["subscription_charge", "subscription_recurring", "subscription_update"];
  for (const origin of origins) {
    const db = billingDb([{
      workspaceId: "ws_A",
      plan: "pro",
      status: "active",
      provider: "paddle",
      providerSubscriptionId: "sub_legacy",
      currentPeriodStart: new Date(PERIOD.starts_at),
      currentPeriodEnd: new Date(PERIOD.ends_at),
      lastPaddleEventAt: new Date("2026-12-17T00:00:00.000Z"),
      firstPaidAt: new Date("2026-12-17T00:00:00.000Z"),
      firstPaidTransactionId: null,
    }]);
    await deliver(db, txnEvent(origin, "2026-12-18T00:00:00.000Z", {
      id: `txn_${origin}`,
      subscription_id: "sub_legacy",
      origin,
    }));
    assert.equal(db._subs.get("ws_A").firstPaidTransactionId, null, origin);
  }
});

test("G2: the review advisory lock hashes workspaceId together with the idempotency key", async () => {
  const key = "shared-key-000001";
  const workspaceId = "ws_B";
  const executionId = "exec-b";
  const operationId = usageOperationIdForExecution(executionId);
  const locks = [];
  const reviews = [];
  const execution = {
    id: executionId, monitoringId: "mon-b", websiteId: "site-b", workspaceId,
    phase: "provider_started", auditId: null, fence: "fence-b", usageOperationId: operationId,
  };
  const operation = {
    id: operationId, workspaceId, purpose: "monitoring", status: "reserved",
    reservedAiTests: 3, usagePeriodId: "period-b",
  };
  const tx = {
    async $queryRaw(strings, ...values) {
      const sql = strings.join(" ");
      if (sql.includes("hashtextextended") && sql.includes("922")) {
        locks.push({ sql, values: [...values] });
      }
      if (sql.includes("VisibilityRecoveryAdminGrant")) {
        return [{
          enabled: true,
          permissions: ["monitoring.recovery.review"],
          workspaceIds: [workspaceId],
        }];
      }
      if (sql.includes("MonitoringRecoveryReview")) return [];
      if (sql.includes('FROM "MonitoringExecution"')) return [execution];
      if (sql.includes('FROM "VisibilityUsageOperation"')) return [operation];
      if (sql.includes('FROM "Website"')) return [{ id: "site-b" }];
      return [{ id: "locked", lockResult: "1" }];
    },
    async $executeRaw() {
      return 1;
    },
    monitoringExecution: {
      async findUnique() {
        return execution;
      },
      async updateMany() {
        return { count: 1 };
      },
    },
    monitoring: { async updateMany() { return { count: 1 }; } },
    visibilityUsageOperation: { async update() { return operation; } },
    monitoringRecoveryReview: {
      async create({ data }) {
        const row = { id: "review-b", ...data };
        reviews.push(row);
        return { id: row.id };
      },
    },
  };
  const result = await reconcileMonitoring({ $transaction: (fn) => fn(tx) }, {
    action: "hold",
    workspaceId,
    monitoringId: "mon-b",
    executionId,
    idempotencyKey: key,
    operatorId: "operator-1",
    reason: "Lock must include the workspace.",
    evidence: ["execution:claimed"],
  });
  assert.equal(result.status, "recorded");
  assert.equal(locks.length, 1);
  assert.match(locks[0].sql, /\|\| ':' \|\|/);
  assert.deepEqual(locks[0].values, [workspaceId, key]);
});

test("I1: the duplicate-key retry checks the server grant before returning a stored review", async () => {
  const request = {
    action: "hold",
    workspaceId: "ws_W",
    monitoringId: "mon-w",
    executionId: "exec-w",
    idempotencyKey: "retry-key-0000001",
    operatorId: "operator-1",
    reason: "Retry after a unique race.",
    evidence: ["execution:claimed"],
  };
  const stored = {
    id: "review-w",
    workspaceId: "ws_W",
    monitoringId: "mon-w",
    executionId: "exec-w",
    operationId: "usage:exec-w",
    operatorId: "operator-1",
    action: "hold",
    requestFingerprint: requestFingerprint({ ...request, operationId: "usage:exec-w" }),
    beforeState: { operation: "reserved", secret: "before" },
    afterState: { operation: "reserved", secret: "after" },
  };
  const retryDb = (grant) => {
    let calls = 0;
    const grantReads = [];
    const tx = {
      async $queryRaw(strings, ...values) {
        const sql = strings.join(" ");
        if (sql.includes("VisibilityRecoveryAdminGrant")) {
          grantReads.push(values[0]);
          return grant ? [grant] : [];
        }
        if (sql.includes("MonitoringRecoveryReview")) {
          return values[0] === stored.idempotencyKey || values[0] === request.idempotencyKey ? [stored] : [];
        }
        return [{ lockResult: "1" }];
      },
    };
    return {
      grantReads,
      async $transaction(fn) {
        calls += 1;
        if (calls === 1) {
          const error = new Error("unique");
          error.code = "P2002";
          throw error;
        }
        return fn(tx);
      },
    };
  };

  const ungranted = retryDb(null);
  const denied = await reconcileMonitoring(ungranted, request);
  assert.equal(denied.status, "denied");
  assert.equal("beforeState" in denied, false);
  assert.equal("afterState" in denied, false);
  assert.equal("reviewId" in denied, false);
  assert.deepEqual(ungranted.grantReads, ["operator-1"]);

  const otherWorkspace = retryDb({
    enabled: true,
    permissions: ["monitoring.recovery.review"],
    workspaceIds: ["ws_other"],
  });
  const wrongScope = await reconcileMonitoring(otherWorkspace, request);
  assert.equal(wrongScope.status, "denied");
  assert.equal("beforeState" in wrongScope, false);
  assert.equal("afterState" in wrongScope, false);

  const granted = retryDb({
    enabled: true,
    permissions: ["monitoring.recovery.review"],
    workspaceIds: ["ws_W"],
  });
  const replay = await reconcileMonitoring(granted, request);
  assert.equal(replay.status, "idempotent");
  assert.equal(replay.reviewId, "review-w");
  assert.deepEqual(replay.beforeState, stored.beforeState);
});
