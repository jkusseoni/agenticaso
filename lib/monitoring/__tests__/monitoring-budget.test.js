import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { claimMonitoringExecution, executeMonitoringRun } from "../run.js";

describe("monitoring provider budget failures", () => {
  it("stops before any provider call when execution is disabled", async () => {
    const previous = process.env.AI_PROVIDER_EXECUTION;
    const kill = process.env.AI_PROVIDER_KILL_SWITCH;
    delete process.env.AI_PROVIDER_EXECUTION;
    delete process.env.AI_PROVIDER_KILL_SWITCH;
    let fetches = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async () => {
      fetches += 1;
      throw new Error("network must not be called");
    };
    process.env.AICREDITS_BASE_URL = "https://example.invalid";
    process.env.AICREDITS_API_KEY = "test-key";
    process.env.GEMINI_API_KEY = "test-gemini";
    const db = durableDb();
    try {
      const result = await executeMonitoringRun(db, monitoringRecord(), { manual: true, attemptKey: "attempt-key-000001" });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "ai_execution_disabled");
      assert.equal(result.billingStatus, "released");
      assert.equal(result.monitoringStatus, "failed");
      assert.equal(db.monitorRow().lastError, "ai_execution_disabled");
      assert.equal(db.period.aiTestsReserved, 0);
      assert.equal(fetches, 0);
    } finally {
      globalThis.fetch = original;
      restore("AI_PROVIDER_EXECUTION", previous);
      restore("AI_PROVIDER_KILL_SWITCH", kill);
      delete process.env.AICREDITS_BASE_URL;
      delete process.env.AICREDITS_API_KEY;
      delete process.env.GEMINI_API_KEY;
    }
  });

  it("preserves the budget error when usage release throws", async () => {
    const db = durableDb({ releaseError: new Error("release down") });
    const result = await executeMonitoringRun(db, monitoringRecord(), { manual: true, attemptKey: "attempt-key-000002" });
    assert.equal(result.reason, "ai_execution_disabled");
    assert.equal(result.billingStatus, "untouched");
    assert.equal(result.monitoringStatus, "unconfirmed");
    assert.equal(db.period.aiTestsReserved, 3);
    assert.equal(db.monitorRow().lastStatus, "running");
  });

  it("preserves the original error when finishFailed cannot write", async () => {
    const db = durableDb({ finishError: new Error("status down") });
    const result = await executeMonitoringRun(db, monitoringRecord(), { manual: true, attemptKey: "attempt-key-000003" });
    assert.equal(result.reason, "ai_execution_disabled");
    assert.equal(result.billingStatus, "untouched");
    assert.equal(result.monitoringStatus, "unconfirmed");
    assert.equal(db.period.aiTestsReserved, 3);
    assert.equal(db.monitorRow().lastStatus, "running");
  });

  it("does not reserve or call providers when durable storage is missing", async () => {
    let queries = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async () => {
      queries += 1;
      throw new Error("network must not be called");
    };
    try {
      const result = await executeMonitoringRun({
        workspace: { findUnique: async () => { queries += 1; return null; } },
        $executeRaw: async () => { queries += 1; return 1; },
      }, monitoringRecord(), { manual: true, attemptKey: "attempt-key-000004" });
      assert.equal(result.reason, "durable_execution_unavailable");
      assert.equal(result.billingStatus, "untouched");
      assert.equal(queries, 0);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("reclaims a stale running lock for a new schedule key", async () => {
    const state = {
      active: true,
      lastStatus: "running",
      lastScheduleKey: "2026-W32",
      lastRunAt: new Date(Date.now() - 20 * 60 * 1000),
    };
    const claim = await claimMonitoringExecution(claimDb(state), { id: "mon-1", active: true }, {
      scheduleKey: "2026-W33",
      manual: false,
    });
    assert.equal(claim.claimed, true);
    assert.equal(state.lastStatus, "running");
    assert.equal(state.lastScheduleKey, "2026-W33");
  });

  it("does not run the same schedule key twice", async () => {
    const state = {
      active: true,
      lastStatus: "completed",
      lastScheduleKey: "2026-W33",
      lastRunAt: new Date(),
    };
    const claim = await claimMonitoringExecution(claimDb(state), { id: "mon-1", active: true }, {
      scheduleKey: "2026-W33",
      manual: false,
    });
    assert.equal(claim.claimed, false);
    assert.equal(claim.reason, "skipped_idempotent");
    assert.equal(state.lastScheduleKey, "2026-W33");
  });
});

describe("stale running lock recovery", () => {
  it("reclaims a stale running lock with the same schedule key", async () => {
    const state = runningState("2026-W33", new Date(Date.now() - 20 * 60 * 1000));
    const claim = await claimMonitoringExecution(claimDb(state), { id: "mon-1", active: true }, {
      scheduleKey: "2026-W33",
      manual: false,
    });
    assert.equal(claim.claimed, true);
    assert.equal(state.lastScheduleKey, "2026-W33");
    assert.equal(state.lastStatus, "running");
  });

  it("reclaims a running lock with a null lastRunAt", async () => {
    const state = runningState("2026-W33", null);
    const claim = await claimMonitoringExecution(claimDb(state), { id: "mon-1", active: true }, {
      scheduleKey: "2026-W33",
      manual: false,
    });
    assert.equal(claim.claimed, true);
    assert.ok(state.lastRunAt instanceof Date);
  });

  it("keeps a fresh running lock as already_running", async () => {
    const started = new Date();
    const state = runningState("2026-W33", started);
    const claim = await claimMonitoringExecution(claimDb(state), { id: "mon-1", active: true }, {
      scheduleKey: "2026-W33",
      manual: false,
    });
    assert.equal(claim.claimed, false);
    assert.equal(claim.reason, "already_running");
    assert.equal(state.lastRunAt, started);
  });

  it("does not repeat a failed window for the same schedule key", async () => {
    const state = {
      active: true,
      lastStatus: "failed",
      lastScheduleKey: "2026-W33",
      lastRunAt: new Date(Date.now() - 20 * 60 * 1000),
    };
    const claim = await claimMonitoringExecution(claimDb(state), { id: "mon-1", active: true }, {
      scheduleKey: "2026-W33",
      manual: false,
    });
    assert.equal(claim.claimed, false);
    assert.equal(claim.reason, "skipped_idempotent");
    assert.equal(state.lastStatus, "failed");
  });

  it("still lets a manual run claim a completed window", async () => {
    const state = {
      active: true,
      lastStatus: "completed",
      lastScheduleKey: "manual:mon-1:1",
      lastRunAt: new Date(),
    };
    const claim = await claimMonitoringExecution(claimDb(state), { id: "mon-1", active: true }, {
      scheduleKey: "manual:mon-1:2",
      manual: true,
    });
    assert.equal(claim.claimed, true);
  });

  it("quarantines a legacy running monitor instead of replaying providers", async () => {
    const previousExecution = process.env.AI_PROVIDER_EXECUTION;
    delete process.env.AI_PROVIDER_EXECUTION;
    const record = staleRecord();
    const db = durableDb({ record });
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = async () => {
      fetches += 1;
      throw new Error("provider network must not be called");
    };
    try {
      const [first, second] = await Promise.all([
        executeMonitoringRun(db, record, { manual: false, scheduleKey: "2026-W33" }),
        executeMonitoringRun(db, record, { manual: false, scheduleKey: "2026-W34" }),
      ]);
      assert.equal(first.status, "reconciliation_required");
      assert.equal(second.status, "reconciliation_required");
      assert.equal(db.executions.length, 0);
      assert.equal(db.period.aiTestsReserved, 0);
      assert.equal(db.monitorRow().lastError, "legacy_running_unreconciled");
      assert.equal(fetches, 0);
    } finally {
      globalThis.fetch = originalFetch;
      if (previousExecution === undefined) delete process.env.AI_PROVIDER_EXECUTION;
      else process.env.AI_PROVIDER_EXECUTION = previousExecution;
    }
  });
});

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function monitoringRecord() {
  return {
    id: "mon-1",
    active: true,
    frequency: "weekly",
    lastStatus: "completed",
    lastScheduleKey: null,
    lastRunAt: new Date(0),
    website: {
      id: "site-1",
      domain: "acme.com",
      url: "https://acme.com",
      brandName: "Acme",
      category: "snacks",
      workspace: {
        id: "ws-a",
        clerkUserId: "user-a",
        email: null,
        subscription: {
          plan: "pro",
          status: "active",
          provider: "paddle",
          providerSubscriptionId: "sub_paddle_1",
          currentPeriodEnd: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
        },
      },
    },
  };
}

function durableDb({ releaseError = null, finishError = null, record = null } = {}) {
  const source = record || monitoringRecord();
  const executions = [];
  const operations = [];
  const monitors = new Map([[source.id, {
    id: source.id,
    websiteId: source.website.id,
    workspaceId: source.website.workspace.id,
    lastStatus: source.lastStatus,
    lastScheduleKey: source.lastScheduleKey,
    lastRunAt: source.lastRunAt,
    currentExecutionId: null,
    active: source.active,
  }]]);
  let period = {
    id: "up-1",
    workspaceId: source.website.workspace.id,
    aiTests: 0,
    aiTestsReserved: 0,
    audits: 0,
    monitoringRuns: 0,
    periodStart: new Date(Date.UTC(2026, 10, 1)),
    periodEnd: new Date(Date.UTC(2026, 11, 1)),
  };
  let tail = Promise.resolve();
  const exclusive = (fn) => {
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  const api = {
    executions,
    get period() { return period; },
    monitorRow: () => monitors.get(source.id),
    buyerQuestion: { findMany: async () => [{ id: "q1", question: "best snacks", category: "discovery", active: true }] },
    workspace: { findUnique: async () => source.website.workspace },
    usagePeriod: {
      upsert: async () => period,
      findUnique: async () => period,
      findUniqueOrThrow: async () => period,
    },
    $transaction(fn) {
      return exclusive(async () => {
        const periodSnap = { ...period };
        const operationSnap = operations.map((row) => ({ ...row }));
        const executionSnap = executions.map((row) => ({ ...row }));
        const monitorSnap = [...monitors.entries()].map(([key, value]) => [key, { ...value }]);
        try {
          return await fn(api);
        } catch (error) {
          period = periodSnap;
          operations.splice(0, operations.length, ...operationSnap);
          executions.splice(0, executions.length, ...executionSnap);
          monitors.clear();
          for (const [key, value] of monitorSnap) monitors.set(key, value);
          throw error;
        }
      });
    },
    $queryRaw(strings, ...values) {
      const sql = strings.join(" ");
      if (sql.includes("FROM \"VisibilityUsageOperation\"")) {
        return Promise.resolve(operations.filter((row) => row.id === values[0]));
      }
      return Promise.resolve([{ id: "locked", count: 1 }]);
    },
    $executeRaw(strings, ...values) {
      const sql = Array.isArray(strings) ? strings.join(" ") : "";
      if (sql.includes("UPDATE") && sql.includes("+")) {
        period = { ...period, aiTestsReserved: period.aiTestsReserved + Number(values[0]) };
        return Promise.resolve(1);
      }
      if (sql.includes("UPDATE") && sql.includes("-")) {
        if (releaseError) throw releaseError;
        period = { ...period, aiTestsReserved: Math.max(0, period.aiTestsReserved - Number(values[0])) };
        return Promise.resolve(1);
      }
      return Promise.resolve(1);
    },
    monitoring: {
      findUnique: async ({ where }) => {
        const row = monitors.get(where.id);
        return row ? { ...row, website: { id: row.websiteId, workspaceId: row.workspaceId } } : null;
      },
      update: async ({ where, data }) => {
        Object.assign(monitors.get(where.id), data);
        return monitors.get(where.id);
      },
      updateMany: async ({ where, data }) => {
        if (finishError) throw finishError;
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
        operations.push({ ...data, actualAiTests: null });
        return data;
      },
      update: async ({ where, data }) => {
        Object.assign(operations.find((row) => row.id === where.id), data);
      },
    },
  };
  return api;
}

function matches(row, where) {
  return Object.entries(where).every(([key, value]) => {
    if (key === "phase" && value?.in) return value.in.includes(row.phase);
    if (value && typeof value === "object" && !(value instanceof Date)) return true;
    return row[key] === value;
  });
}

function runningState(scheduleKey, lastRunAt) {
  return {
    active: true,
    lastStatus: "running",
    lastScheduleKey: scheduleKey,
    lastRunAt,
  };
}

function staleRecord() {
  const record = monitoringRecord();
  record.lastStatus = "running";
  record.lastScheduleKey = "2026-W33";
  record.lastRunAt = new Date(Date.now() - 20 * 60 * 1000);
  return record;
}

function scheduleKeyExcludedBy(where) {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.NOT && Object.prototype.hasOwnProperty.call(node.NOT, "lastScheduleKey")) {
      found.push(node.NOT.lastScheduleKey);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") walk(value);
    }
  };
  walk(where);
  return found.length ? found[0] : null;
}

function claimDb(state) {
  return {
    monitoring: {
      async updateMany({ where, data }) {
        const notKey = scheduleKeyExcludedBy(where);
        const staleBefore = Date.now() - 15 * 60 * 1000;
        const staleRunning = state.lastStatus === "running"
          && (state.lastRunAt == null || state.lastRunAt.getTime() < staleBefore);
        if (!state.active) return { count: 0 };
        if (state.lastStatus === "running" && !staleRunning) return { count: 0 };
        if (!staleRunning && notKey != null && state.lastScheduleKey === notKey) return { count: 0 };
        state.lastScheduleKey = data.lastScheduleKey;
        state.lastStatus = data.lastStatus;
        state.lastRunAt = data.lastRunAt;
        return { count: 1 };
      },
      async findUnique() {
        return { id: "mon-1", ...state };
      },
    },
  };
}
