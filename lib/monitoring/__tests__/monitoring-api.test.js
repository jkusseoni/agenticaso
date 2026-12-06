import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMonitoringHandlers } from "../customer-api.js";

const pro = {
  planId: "pro",
  isPaid: true,
  entitlements: { monitoring: 3, aiTestsPerMonth: 3000, buyerQuestions: 50 },
};

function request(body) {
  return new Request("https://agenticaso.test/api/monitoring/mon-1", {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

function apiDb() {
  const monitors = [{
    id: "mon-1",
    websiteId: "site-1",
    frequency: "weekly",
    active: true,
    nextRunAt: new Date("2026-12-01T00:00:00.000Z"),
    lastRunAt: null,
    lastStatus: "completed",
    lastError: null,
    currentExecutionId: null,
    website: {
      id: "site-1",
      workspaceId: "ws-1",
      domain: "acme.com",
      url: "https://acme.com",
      workspace: {
        id: "ws-1",
        clerkUserId: "user-1",
        subscription: {
          plan: "pro",
          status: "active",
          provider: "paddle",
          providerSubscriptionId: "sub_1",
          currentPeriodEnd: new Date(Date.now() + 86400000),
        },
      },
    },
  }];
  const executions = [];
  const operations = [];
  let period = { id: "period-1", workspaceId: "ws-1", aiTests: 0, aiTestsReserved: 0, audits: 0, monitoringRuns: 0, periodStart: new Date(), periodEnd: new Date() };
  let tail = Promise.resolve();
  const exclusive = (fn) => {
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  const db = {
    executions,
    $transaction(fn) { return exclusive(() => fn(db)); },
    $queryRaw(strings, ...values) {
      const sql = strings.join(" ");
      if (sql.includes("RequestRateBucket")) return Promise.resolve([{ count: 1 }]);
      if (sql.includes("FROM \"VisibilityUsageOperation\"")) return Promise.resolve(operations.filter((row) => row.id === values[0]));
      return Promise.resolve([{ id: "locked", count: 1 }]);
    },
    $executeRaw(strings, ...values) {
      const sql = strings.join(" ");
      if (sql.includes("UPDATE") && sql.includes("+")) period = { ...period, aiTestsReserved: period.aiTestsReserved + Number(values[0]) };
      if (sql.includes("UPDATE") && sql.includes("-")) period = { ...period, aiTestsReserved: Math.max(0, period.aiTestsReserved - Number(values[0])) };
      return Promise.resolve(1);
    },
    buyerQuestion: { findMany: async () => [{ id: "q1", question: "best snacks" }] },
    workspace: { findUnique: async () => monitors[0].website.workspace },
    usagePeriod: { upsert: async () => period, findUnique: async () => period, findUniqueOrThrow: async () => period },
    website: { findFirst: async () => ({ id: "site-1", workspaceId: "ws-1", monitorings: [], workspace: monitors[0].website.workspace }) },
    monitoring: {
      findMany: async () => monitors,
      findFirst: async ({ where }) => monitors.find((row) => row.id === where.id) || null,
      findUnique: async () => monitors[0],
      count: async () => monitors.length,
      update: async ({ data }) => Object.assign(monitors[0], data),
      updateMany: async ({ data }) => { Object.assign(monitors[0], data); return { count: 1 }; },
      create: async ({ data }) => { const row = { id: "mon-2", ...data }; monitors.push(row); return row; },
    },
    monitoringExecution: {
      findFirst: async ({ where }) => executions.find((row) => !where?.phase?.in || where.phase.in.includes(row.phase)) || null,
      findUnique: async ({ where }) => executions.find((row) => row.id === where.id || (where.monitoringId_scheduleKey && row.scheduleKey === where.monitoringId_scheduleKey.scheduleKey)) || null,
      create: async ({ data }) => { executions.push({ ...data, auditId: null, usageOperationId: null }); return executions.at(-1); },
      update: async ({ data }) => Object.assign(executions.at(-1), data),
      updateMany: async ({ data }) => { if (executions.at(-1)) Object.assign(executions.at(-1), data); return { count: executions.length ? 1 : 0 }; },
    },
    visibilityUsageOperation: {
      findUnique: async ({ where }) => operations.find((row) => row.id === where.id) || null,
      create: async ({ data }) => { operations.push(data); return data; },
      update: async ({ where, data }) => Object.assign(operations.find((row) => row.id === where.id), data),
    },
  };
  return db;
}

function handlers(db, userId = "user-1") {
  return createMonitoringHandlers({
    resolveActor: async () => (userId ? { userId, entitlements: pro } : null),
    getDb: async () => db,
  });
}

describe("monitoring customer route", () => {
  it("rejects an anonymous request before storage", async () => {
    let opened = 0;
    const route = createMonitoringHandlers({
      resolveActor: async () => null,
      getDb: async () => { opened += 1; return apiDb(); },
    });
    const response = await route.PATCH(request({ action: "run_now", attemptKey: "attempt-key-000001" }), "mon-1");
    assert.equal(response.status, 401);
    assert.equal(opened, 0);
  });

  it("does not disclose another workspace monitor", async () => {
    const db = apiDb();
    db.monitoring.findFirst = async () => null;
    const response = await handlers(db, "user-2").PATCH(request({ action: "pause" }), "mon-1");
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "Monitoring not found." });
  });

  it("pauses and resumes without a provider call", async () => {
    const db = apiDb();
    const paused = await handlers(db).PATCH(request({ action: "pause" }), "mon-1");
    assert.equal(paused.status, 200);
    assert.equal((await paused.json()).monitoring.active, false);
    const resumed = await handlers(db).PATCH(request({ action: "resume" }), "mon-1");
    assert.equal((await resumed.json()).monitoring.active, true);
  });

  it("reuses one attempt key and keeps a second key blocked while unresolved", async () => {
    const previous = process.env.AI_PROVIDER_EXECUTION;
    delete process.env.AI_PROVIDER_EXECUTION;
    const db = apiDb();
    try {
      const first = await handlers(db).PATCH(request({ action: "run_now", attemptKey: "attempt-key-000001" }), "mon-1");
      const second = await handlers(db).PATCH(request({ action: "run_now", attemptKey: "attempt-key-000001" }), "mon-1");
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal((await second.json()).run.status, "skipped_idempotent");
      assert.equal(db.executions.length, 1);
      const other = await handlers(db).PATCH(request({ action: "run_now", attemptKey: "attempt-key-000002" }), "mon-1");
      const separate = await other.json();
      assert.equal(db.executions.length, 2);
      assert.notEqual(separate.run.status, "skipped_idempotent");
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_EXECUTION;
      else process.env.AI_PROVIDER_EXECUTION = previous;
    }
  });

  it("rejects an unbounded attempt key", async () => {
    const response = await handlers(apiDb()).PATCH(request({ action: "run_now", attemptKey: String(Date.now()) }), "mon-1");
    assert.equal(response.status, 422);
  });
});
