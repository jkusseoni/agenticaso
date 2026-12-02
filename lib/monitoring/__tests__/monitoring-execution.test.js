import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { releaseVisibilityOperation } from "../../billing/visibility-reservation.js";
import { settleMonitoringOperation } from "../../billing/monitoring-settlement.js";
import {
  acquireRecoveryLease,
  claimMonitoringAttempt,
  manualExecutionId,
  markReconciliation,
  releaseUnstartedMonitoringExecution,
  scheduledExecutionId,
  transitionOwnedPhase,
  usageOperationIdForExecution,
  validateAttemptKey,
} from "../execution.js";
import { weeklyScheduleKey } from "../schedule.js";

function memoryDb() {
  const executions = [];
  const operations = [];
  const monitors = new Map();
  const audits = [];
  let period = { id: "period-1", workspaceId: "ws-1", aiTests: 0, aiTestsReserved: 0, audits: 0, monitoringRuns: 0 };
  let tail = Promise.resolve();
  const exclusive = (fn) => {
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  const api = {
    executions,
    operations,
    audits,
    monitors,
    get period() { return period; },
    monitor(id, data) { monitors.set(id, { id, lastStatus: null, currentExecutionId: null, ...data }); },
    $transaction(fn) { return exclusive(() => fn(api)); },
    $queryRaw(strings, ...values) {
      const sql = strings.join(" ");
      if (sql.includes("FROM \"VisibilityUsageOperation\"")) {
        return Promise.resolve(operations.filter((row) => row.id === values[0]));
      }
      return Promise.resolve([{ id: "locked" }]);
    },
    $executeRaw(strings, ...values) {
      const sql = Array.isArray(strings) ? strings.join(" ") : String(strings);
      if (sql.includes("UPDATE") && sql.includes("\"audits\"")) {
        period = {
          ...period,
          aiTestsReserved: period.aiTestsReserved - Number(values[0]),
          aiTests: period.aiTests + Number(values[1]),
          audits: period.audits + 1,
          monitoringRuns: period.monitoringRuns + 1,
        };
        return Promise.resolve(1);
      }
      if (sql.includes("UPDATE") && sql.includes("+")) {
        period = { ...period, aiTestsReserved: period.aiTestsReserved + Number(values[0]) };
        return Promise.resolve(1);
      }
      if (sql.includes("UPDATE") && sql.includes("-")) {
        period = { ...period, aiTestsReserved: Math.max(0, period.aiTestsReserved - Number(values[0])) };
        return Promise.resolve(1);
      }
      return Promise.resolve(1);
    },
    usagePeriod: {
      findUnique: async () => period,
      findUniqueOrThrow: async () => period,
    },
    monitoring: {
      findUnique: async ({ where }) => {
        const row = monitors.get(where.id);
        return row ? {
          ...row,
          websiteId: row.websiteId || "site-1",
          website: { id: row.websiteId || "site-1", workspaceId: row.workspaceId || "ws-1" },
        } : null;
      },
      update: async ({ where, data }) => {
        const row = monitors.get(where.id);
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({ where, data }) => {
        const row = monitors.get(where.id);
        if (!row) return { count: 0 };
        if (where.currentExecutionId && row.currentExecutionId !== where.currentExecutionId) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    monitoringExecution: {
      findFirst: async ({ where }) => executions.find((row) => matches(row, where)) || null,
      findUnique: async ({ where }) => {
        if (where.id) return executions.find((row) => row.id === where.id) || null;
        const key = where.monitoringId_scheduleKey;
        return executions.find((row) => row.monitoringId === key.monitoringId && row.scheduleKey === key.scheduleKey) || null;
      },
      create: async ({ data }) => {
        if (executions.some((row) => row.id === data.id || (row.monitoringId === data.monitoringId && row.scheduleKey === data.scheduleKey))) {
          const error = new Error("unique");
          error.code = "P2002";
          throw error;
        }
        executions.push({ ...data, auditId: null, usageOperationId: null });
        return executions.at(-1);
      },
      update: async ({ where, data }) => {
        const row = executions.find((item) => item.id === where.id);
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({ where, data }) => {
        const row = executions.find((item) => item.id === where.id);
        if (!row || !matches(row, where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    visibilityUsageOperation: {
      findUnique: async ({ where }) => operations.find((row) => row.id === where.id) || null,
      create: async ({ data }) => {
        operations.push({ ...data });
        return data;
      },
      update: async ({ where, data }) => {
        const row = operations.find((item) => item.id === where.id);
        Object.assign(row, data);
        return row;
      },
    },
  };
  return api;
}

function matches(row, where) {
  return Object.entries(where).every(([key, value]) => {
    if (key === "phase" && value?.in) return value.in.includes(row.phase);
    if (key === "leaseExpiresAt" && value?.lte) return new Date(row.leaseExpiresAt).getTime() <= value.lte.getTime();
    if (key === "leaseExpiresAt" && value?.gt) return new Date(row.leaseExpiresAt).getTime() > value.gt.getTime();
    if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) return true;
    return row[key] === value;
  });
}

function args(id = "mon-1", scheduleKey = "2026-W48") {
  return {
    executionId: scheduledExecutionId(id, scheduleKey),
    monitoringId: id,
    workspaceId: "ws-1",
    scheduleKey,
    aiTests: 3,
    limit: 3000,
  };
}

describe("durable monitoring execution", () => {
  it("rejects an unbounded manual attempt key and accepts one click key", () => {
    assert.equal(validateAttemptKey(`${Date.now()}`), null);
    assert.equal(validateAttemptKey("attempt-key-0001"), "attempt-key-0001");
    assert.equal(manualExecutionId("mon-1", "attempt-key-0001"), "manual:mon-1:attempt-key-0001");
  });

  it("creates one linked reservation for concurrent and duplicate scheduled claims", async () => {
    const db = memoryDb();
    db.monitor("mon-1", { workspaceId: "ws-1" });
    const [first, second] = await Promise.all([
      claimMonitoringAttempt(db, args()),
      claimMonitoringAttempt(db, args()),
    ]);
    assert.equal(first.ok && second.ok, true);
    assert.equal(db.executions.length, 1);
    assert.equal(db.operations.length, 1);
    assert.equal(db.executions[0].usageOperationId, usageOperationIdForExecution(db.executions[0].id));
    assert.equal(db.period.aiTestsReserved, 3);
    const again = await claimMonitoringAttempt(db, args());
    assert.equal(again.resumed, true);
    assert.equal(db.operations.length, 1);
  });

  it("reuses a manual attempt key and blocks a second live attempt", async () => {
    const db = memoryDb();
    db.monitor("mon-1", { workspaceId: "ws-1" });
    const firstKey = "attempt-key-0001";
    const first = await claimMonitoringAttempt(db, {
      ...args("mon-1", `manual:${firstKey}`),
      executionId: manualExecutionId("mon-1", firstKey),
      manual: true,
    });
    const retry = await claimMonitoringAttempt(db, {
      ...args("mon-1", `manual:${firstKey}`),
      executionId: manualExecutionId("mon-1", firstKey),
      manual: true,
    });
    const second = await claimMonitoringAttempt(db, {
      ...args("mon-1", "manual:attempt-key-0002"),
      executionId: manualExecutionId("mon-1", "attempt-key-0002"),
      manual: true,
    });
    assert.equal(first.resumed, false);
    assert.equal(retry.resumed, true);
    assert.equal(second.status, "already_running");
    assert.equal(db.executions.length, 1);
  });

  it("blocks a manual claim while a scheduled attempt is unresolved", async () => {
    const db = memoryDb();
    db.monitor("mon-1", { workspaceId: "ws-1" });
    await claimMonitoringAttempt(db, args());
    const manual = await claimMonitoringAttempt(db, {
      ...args("mon-1", "manual:attempt-key-0002"),
      executionId: manualExecutionId("mon-1", "attempt-key-0002"),
      manual: true,
    });
    assert.equal(manual.status, "already_running");
  });

  it("does not start a provider when the fence or lease does not match", async () => {
    const db = memoryDb();
    db.monitor("mon-1", { workspaceId: "ws-1" });
    const claim = await claimMonitoringAttempt(db, args());
    const started = await transitionOwnedPhase(db, {
      executionId: claim.execution.id,
      workspaceId: "ws-1",
      fence: "stale-fence",
      from: "claimed",
      to: "provider_started",
    });
    assert.equal(started, false);
    assert.equal(db.executions[0].phase, "claimed");
  });

  it("moves an expired provider marker to reconciliation without releasing usage", async () => {
    const db = memoryDb();
    db.monitor("mon-1", { workspaceId: "ws-1", currentExecutionId: "sched:mon-1:2026-W48" });
    db.executions.push({
      id: "sched:mon-1:2026-W48",
      monitoringId: "mon-1",
      workspaceId: "ws-1",
      scheduleKey: "2026-W48",
      phase: "provider_started",
      fence: "fence-a",
      auditId: null,
      usageOperationId: "usage:sched:mon-1:2026-W48",
      leaseExpiresAt: new Date(Date.now() - 60_000),
    });
    db.operations.push({
      id: "usage:sched:mon-1:2026-W48", workspaceId: "ws-1", purpose: "monitoring",
      status: "reserved", reservedAiTests: 3, usagePeriodId: "period-1",
    });
    db.period.aiTestsReserved = 3;
    assert.equal(await markReconciliation(db, { executionId: db.executions[0].id, workspaceId: "ws-1" }), true);
    assert.equal(db.executions[0].phase, "reconciliation_required");
    assert.equal(db.period.aiTestsReserved, 3);
    assert.equal(monitorsStatus(db, "mon-1"), "reconciliation_required");
  });

  it("settles once when the response is lost and does not release committed usage", async () => {
    const db = memoryDb();
    const execution = seedSettling(db, "audit_persisted");
    const request = {
      operationId: execution.usageOperationId,
      executionId: execution.id,
      workspaceId: "ws-1",
      monitoringId: "mon-1",
      fence: execution.fence,
      actualAiTests: 2,
    };
    assert.equal((await settleMonitoringOperation(db, request)).status, "committed");
    assert.equal((await settleMonitoringOperation(db, request)).status, "already_committed");
    assert.equal(db.period.aiTests, 2);
    assert.equal(db.period.audits, 1);
    assert.equal(db.period.monitoringRuns, 1);
    assert.equal(db.period.aiTestsReserved, 0);
    assert.equal(db.executions[0].phase, "settled");
    const release = await releaseVisibilityOperation(db, { operationId: execution.usageOperationId, workspaceId: "ws-1" });
    assert.equal(release.status, "monitoring_owned");
    assert.equal(db.period.aiTests, 2);
  });

  it("acquires recovery ownership only for expired recoverable phases", async () => {
    const db = memoryDb();
    const execution = seedSettling(db, "audit_persisted");
    execution.leaseExpiresAt = new Date(Date.now() - 1000);
    const fence = await acquireRecoveryLease(db, {
      executionId: execution.id, workspaceId: "ws-1", phase: "audit_persisted",
    });
    assert.equal(typeof fence, "string");
    assert.notEqual(fence, "fence-a");
    const provider = await transitionOwnedPhase(db, {
      executionId: execution.id, workspaceId: "ws-1", fence, from: "claimed", to: "provider_started",
    });
    assert.equal(provider, false);
    assert.equal(db.executions[0].phase, "audit_persisted");
  });

  it("does not let an older execution overwrite a newer monitor pointer", async () => {
    const db = memoryDb();
    db.monitor("mon-1", { workspaceId: "ws-1", currentExecutionId: "newer", lastStatus: "running", lastScheduleKey: "2026-W49" });
    const updated = await db.monitoring.updateMany({
      where: { id: "mon-1", currentExecutionId: "older" },
      data: { lastStatus: "completed", lastScheduleKey: "2026-W48" },
    });
    assert.equal(updated.count, 0);
    assert.equal(monitorsStatus(db, "mon-1"), "running");
    assert.equal(db.monitoring.findUnique ? (await db.monitoring.findUnique({ where: { id: "mon-1" } })).lastScheduleKey : "", "2026-W49");
  });

  it("rejects a cross-workspace claim and an unconfirmed unstarted release", async () => {
    const db = memoryDb();
    db.monitor("mon-1", { workspaceId: "ws-1" });
    const mismatch = await claimMonitoringAttempt(db, { ...args(), workspaceId: "ws-other" });
    assert.equal(mismatch.status, "workspace_mismatch");
    const claim = await claimMonitoringAttempt(db, args());
    const missing = await releaseUnstartedMonitoringExecution(db, {
      executionId: claim.execution.id, workspaceId: "ws-1", fence: claim.execution.fence, confirm: "no",
    });
    assert.equal(missing.status, "confirmation_required");
    assert.equal(db.period.aiTestsReserved, 3);
    const released = await releaseUnstartedMonitoringExecution(db, {
      executionId: claim.execution.id, workspaceId: "ws-1", fence: claim.execution.fence, confirm: "release_unstarted",
    });
    assert.equal(released.status, "released");
    assert.equal(db.period.aiTestsReserved, 0);
    assert.equal(db.executions[0].phase, "failed");
  });

  it("keeps a legacy running monitor out of provider replay", async () => {
    const db = memoryDb();
    db.monitor("mon-1", { workspaceId: "ws-1", lastStatus: "running" });
    const claim = await claimMonitoringAttempt(db, args());
    assert.equal(claim.legacy, true);
    assert.equal(claim.status, "reconciliation_required");
    assert.equal(db.executions.length, 0);
    assert.equal(db.period.aiTestsReserved, 0);
  });

  it("uses one UTC schedule key on the week boundary", () => {
    assert.equal(weeklyScheduleKey(new Date("2025-12-28T23:30:00.000Z")), "2025-W52");
    assert.equal(scheduledExecutionId("mon-1", "2025-W52"), "sched:mon-1:2025-W52");
  });

  it("retains unresolved executions by database restriction", () => {
    const sql = readFileSync(new URL("../../../prisma/migrations/20261129220000_monitoring_execution/migration.sql", import.meta.url), "utf8");
    for (const column of ["monitoringId", "workspaceId", "usageOperationId", "auditId", "currentExecutionId"]) {
      assert.match(sql, new RegExp(`${column}[\\s\\S]*ON DELETE RESTRICT`));
    }
    assert.match(sql, /VisibilityUsageOperation_purpose_check/);
    assert.match(sql, /MonitoringExecution_phase_check/);
    assert.match(sql, /MonitoringExecution_one_unresolved_monitor/);
    assert.match(sql, /Monitoring_currentExecution_same_monitor_fkey/);
    assert.match(sql, /MonitoringExecution_usageOperationId_workspaceId_fkey/);
    assert.match(sql, /MonitoringExecution_auditId_websiteId_fkey/);
    assert.match(sql, /CURRENT_TIMESTAMP AT TIME ZONE 'UTC'/);
    assert.equal(sql.includes("DROP TABLE"), false);
  });
});

function seedSettling(db, phase) {
  const execution = {
    id: "sched:mon-1:2026-W48",
    monitoringId: "mon-1",
    workspaceId: "ws-1",
    scheduleKey: "2026-W48",
    phase,
    fence: "fence-a",
    auditId: "audit-1",
    usageOperationId: "usage:sched:mon-1:2026-W48",
    leaseExpiresAt: new Date(Date.now() + 60_000),
  };
  db.executions.push(execution);
  db.operations.push({
    id: execution.usageOperationId,
    workspaceId: "ws-1",
    purpose: "monitoring",
    status: "reserved",
    reservedAiTests: 3,
    actualAiTests: null,
    usagePeriodId: "period-1",
  });
  db.period.aiTestsReserved = 3;
  return execution;
}

function monitorsStatus(db, id) {
  return db.monitors.get(id)?.lastStatus || null;
}
