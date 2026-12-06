import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DELETE,
  GET,
  HEAD,
  OPTIONS,
  PATCH,
  POST,
  PUT,
  monitoringCronDeps,
} from "../../../app/api/internal/monitoring/run/route.js";
import { cleanupRateLimitBuckets } from "../../api/rate-limit-cleanup.js";
import { parseUtcTimestamp } from "../../db/utc-timestamp.js";
import { processDueMonitoring } from "../run.js";

const SECRET = "cron-secret-value";
const ROUTE_SOURCE = readFileSync(
  fileURLToPath(new URL("../../../app/api/internal/monitoring/run/route.js", import.meta.url)),
  "utf8"
);

function request(method, { authorization, body } = {}) {
  return new Request("https://agenticaso.test/api/internal/monitoring/run?secret=query-secret", {
    method,
    headers: authorization ? { authorization } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("monitoring cron route", () => {
  const originalDeps = {
    getPrisma: monitoringCronDeps.getPrisma,
    processDueMonitoring: monitoringCronDeps.processDueMonitoring,
    cleanupRateLimitBuckets: monitoringCronDeps.cleanupRateLimitBuckets,
  };
  const originalSecret = process.env.CRON_SECRET;

  function resetDeps() {
    monitoringCronDeps.getPrisma = originalDeps.getPrisma;
    monitoringCronDeps.processDueMonitoring = originalDeps.processDueMonitoring;
    monitoringCronDeps.cleanupRateLimitBuckets = originalDeps.cleanupRateLimitBuckets;
    restoreEnv("CRON_SECRET", originalSecret);
  }

  it("returns 503 before database access when CRON_SECRET is missing or blank", async () => {
    let queries = 0;
    monitoringCronDeps.getPrisma = () => {
      queries += 1;
      throw new Error("database must not be opened");
    };
    monitoringCronDeps.processDueMonitoring = async () => {
      queries += 1;
      throw new Error("runner must not be called");
    };
    monitoringCronDeps.cleanupRateLimitBuckets = async () => {
      queries += 1;
      throw new Error("cleanup must not run");
    };
    try {
      delete process.env.CRON_SECRET;
      const missing = await POST(request("POST", { authorization: `Bearer ${SECRET}` }));
      assert.equal(missing.status, 503);
      process.env.CRON_SECRET = "   ";
      const blank = await POST(request("POST", { authorization: `Bearer ${SECRET}` }));
      assert.equal(blank.status, 503);
      assert.equal(queries, 0);
    } finally {
      resetDeps();
    }
  });

  it("returns the same 401 for every rejected credential", async () => {
    let queries = 0;
    monitoringCronDeps.getPrisma = () => {
      queries += 1;
      return {};
    };
    monitoringCronDeps.cleanupRateLimitBuckets = async () => {
      queries += 1;
      throw new Error("cleanup must not run");
    };
    process.env.CRON_SECRET = SECRET;
    const bodies = [];
    try {
      for (const authorization of [
        undefined,
        "Basic cron-secret-value",
        "Bearer",
        "Bearer ",
        "Bearer wrong-secret-v",
        "Bearer not-the-same-length",
      ]) {
        const response = await POST(request("POST", { authorization }));
        assert.equal(response.status, 401);
        bodies.push(await response.json());
      }
      assert.equal(new Set(bodies.map((body) => JSON.stringify(body))).size, 1);
      assert.deepEqual(bodies[0], { error: "Unauthorized." });
      assert.equal(queries, 0);
    } finally {
      resetDeps();
    }
  });

  it("runs one due monitor and returns counts only", async () => {
    let seen = null;
    monitoringCronDeps.getPrisma = () => ({ marker: "db" });
    monitoringCronDeps.cleanupRateLimitBuckets = async () => ({ requestRateBuckets: 0, mcpRateBuckets: 0 });
    monitoringCronDeps.processDueMonitoring = async (prisma, options) => {
      seen = { prisma, options };
      return {
        processed: 1,
        results: [{
          monitoringId: "mon-secret",
          websiteId: "site-secret",
          workspaceId: "ws-secret",
          ok: true,
          status: "completed",
          auditId: "audit-secret",
          reason: "provider said https://hidden.example/path",
          report: {
            website: {
              domain: "acme.example",
              url: "https://acme.example/store",
              email: "owner@acme.example",
            },
          },
        }],
      };
    };
    process.env.CRON_SECRET = SECRET;
    try {
      const response = await POST(request("POST", { authorization: `Bearer ${SECRET}` }));
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.deepEqual(seen.options, { limit: 1 });
      assert.equal(seen.prisma.marker, "db");
      assert.deepEqual(body, {
        ok: true,
        processed: 1,
        completed: 1,
        skipped: 0,
        failed: 0,
        rateLimitCleanup: { requestRateBuckets: 0, mcpRateBuckets: 0 },
      });
      const encoded = JSON.stringify(body);
      for (const secret of ["acme.example", "owner@acme.example", "audit-secret", "ws-secret", "mon-secret", "hidden.example", "report"]) {
        assert.equal(encoded.includes(secret), false);
      }
      assert.equal(ROUTE_SOURCE.includes("processDueMonitoring(prisma, { limit: 1 })"), true);
      assert.equal(ROUTE_SOURCE.includes("executeMonitoringRun"), false);
    } finally {
      resetDeps();
    }
  });

  it("rejects every non-POST method before monitoring runs", async () => {
    let runs = 0;
    monitoringCronDeps.getPrisma = () => {
      runs += 1;
      return {};
    };
    monitoringCronDeps.processDueMonitoring = async () => {
      runs += 1;
      return { processed: 1, results: [] };
    };
    process.env.CRON_SECRET = SECRET;
    try {
      for (const handler of [GET, HEAD, PUT, PATCH, DELETE, OPTIONS]) {
        const response = await handler(request("GET", { authorization: `Bearer ${SECRET}` }));
        assert.equal(response.status, 405);
        assert.deepEqual(await response.json(), { error: "Method not allowed." });
      }
      assert.equal(runs, 0);
    } finally {
      resetDeps();
    }
  });

  it("returns a generic 500 when the runner throws", async () => {
    const logs = [];
    const original = console.error;
    console.error = (...parts) => logs.push(parts.map(String).join(" "));
    monitoringCronDeps.getPrisma = () => ({ marker: "db" });
    monitoringCronDeps.processDueMonitoring = async () => {
      throw new Error("postgres://user:password@db.internal/app owner@acme.example");
    };
    process.env.CRON_SECRET = SECRET;
    try {
      const response = await POST(request("POST", { authorization: `Bearer ${SECRET}` }));
      const body = await response.json();
      assert.equal(response.status, 500);
      assert.deepEqual(body, { error: "Monitoring run failed." });
      const encoded = JSON.stringify(body);
      assert.equal(encoded.includes("password"), false);
      assert.equal(encoded.includes("acme.example"), false);
      assert.equal(logs.some((line) => line.includes("monitoring cron failed:")), true);
      assert.equal(logs.some((line) => line.includes("password")), false);
    } finally {
      console.error = original;
      resetDeps();
    }
  });

  it("reports cleanup failure instead of a successful monitoring result", async () => {
    let ran = 0;
    monitoringCronDeps.getPrisma = () => ({ marker: "db" });
    monitoringCronDeps.processDueMonitoring = async () => {
      ran += 1;
      return { processed: 1, results: [{ ok: true, status: "completed" }] };
    };
    monitoringCronDeps.cleanupRateLimitBuckets = async () => {
      throw new Error("cleanup failed for keyHash abcdef");
    };
    process.env.CRON_SECRET = SECRET;
    const logs = [];
    const original = console.error;
    console.error = (...parts) => logs.push(parts.map(String).join(" "));
    try {
      const response = await POST(request("POST", { authorization: `Bearer ${SECRET}` }));
      const body = await response.json();
      assert.equal(ran, 1);
      assert.equal(response.status, 500);
      assert.deepEqual(body, { error: "Rate limit cleanup failed." });
      assert.equal(body.ok, undefined);
      assert.equal(JSON.stringify(body).includes("abcdef"), false);
      assert.equal(logs.some((line) => line.includes("rate limit cleanup failed")), true);
      assert.equal(logs.some((line) => line.includes("abcdef")), false);
    } finally {
      console.error = original;
      resetDeps();
    }
  });

  it("deletes only buckets older than 48 hours and reports aggregate counts", async () => {
    const now = new Date("2026-11-29T12:00:00.000Z");
    const old = new Date(now.getTime() - 49 * 60 * 60 * 1000);
    const recent = new Date(now.getTime() - 47 * 60 * 60 * 1000);
    const rows = [
      { id: "old-request", table: "RequestRateBucket", windowStart: old, count: 4 },
      { id: "recent-request", table: "RequestRateBucket", windowStart: recent, count: 2 },
      { id: "old-mcp", table: "McpRateBucket", windowStart: old, count: 9, workspaceId: "ws-1" },
      { id: "recent-mcp", table: "McpRateBucket", windowStart: recent, count: 3, workspaceId: "ws-1" },
    ];
    const db = {
      $executeRaw: async (strings, ...values) => {
        const sql = strings.join("");
        const table = sql.includes('"RequestRateBucket"') ? "RequestRateBucket" : "McpRateBucket";
        const cutoff = parseUtcTimestamp(values[0]);
        assert.equal(sql.includes("::timestamp(3)"), true);
        const doomed = rows.filter((row) => row.table === table && row.windowStart < cutoff).slice(0, 500);
        const ids = new Set(doomed.map((row) => row.id));
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (ids.has(rows[i].id)) rows.splice(i, 1);
        }
        return doomed.length;
      },
    };
    monitoringCronDeps.getPrisma = () => db;
    monitoringCronDeps.processDueMonitoring = async () => ({ processed: 0, results: [] });
    monitoringCronDeps.cleanupRateLimitBuckets = (prisma) => cleanupRateLimitBuckets(prisma, now);
    process.env.CRON_SECRET = SECRET;
    try {
      const response = await POST(request("POST", { authorization: `Bearer ${SECRET}` }));
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.ok, true);
      assert.deepEqual(body.rateLimitCleanup, { requestRateBuckets: 1, mcpRateBuckets: 1 });
      assert.deepEqual(rows.map((row) => row.id).sort(), ["recent-mcp", "recent-request"]);
      assert.equal(rows.find((row) => row.id === "recent-mcp").count, 3);
      assert.equal(rows.find((row) => row.id === "recent-mcp").workspaceId, "ws-1");
      assert.equal(JSON.stringify(body).includes("old-request"), false);
    } finally {
      resetDeps();
    }
  });

  it("claims one shared due monitor and releases the losing reservation", async () => {
    const previousExecution = process.env.AI_PROVIDER_EXECUTION;
    const previousKill = process.env.AI_PROVIDER_KILL_SWITCH;
    delete process.env.AI_PROVIDER_EXECUTION;
    delete process.env.AI_PROVIDER_KILL_SWITCH;
    const db = sharedDueDb();
    monitoringCronDeps.getPrisma = () => db;
    monitoringCronDeps.processDueMonitoring = processDueMonitoring;
    process.env.CRON_SECRET = SECRET;
    let fetches = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetches += 1;
      throw new Error("provider network must not be called");
    };
    try {
      const [first, second] = await Promise.all([
        POST(request("POST", { authorization: `Bearer ${SECRET}` })),
        POST(request("POST", { authorization: `Bearer ${SECRET}` })),
      ]);
      const bodies = [await first.json(), await second.json()];
      assert.equal(db.executions.length, 1);
      assert.equal(db.period.aiTestsReserved, 0);
      const skipped = bodies.find((body) => body.skipped === 1);
      const failed = bodies.find((body) => body.failed === 1);
      assert.ok(skipped);
      assert.ok(failed);
      assert.equal(fetches, 0);
      for (const body of bodies) {
        const encoded = JSON.stringify(body);
        assert.equal(encoded.includes("acme.example"), false);
        assert.equal(encoded.includes("owner@"), false);
      }
    } finally {
      globalThis.fetch = originalFetch;
      restoreEnv("AI_PROVIDER_EXECUTION", previousExecution);
      restoreEnv("AI_PROVIDER_KILL_SWITCH", previousKill);
      resetDeps();
    }
  });
});

describe("processDueMonitoring continuation and scheduled budget failure", () => {
  it("continues after one monitor throws and hides the error from the result", async () => {
    const logs = [];
    const original = console.error;
    console.error = (...parts) => logs.push(parts.map(String).join(" "));
    const monitors = [dueMonitor("mon-1", "site-1"), dueMonitor("mon-2", "site-2")];
    const db = {
      $transaction: async (fn) => fn(db),
      monitoringExecution: { create: async () => ({}), updateMany: async () => ({ count: 0 }) },
      monitoring: {
        findMany: async () => monitors,
      },
      buyerQuestion: {
        findMany: async () => {
          throw new Error("relation secret_table does not exist");
        },
      },
    };
    try {
      const result = await processDueMonitoring(db, { limit: 2 });
      assert.equal(result.processed, 2);
      assert.deepEqual(result.results.map((row) => row.monitoringId), ["mon-1", "mon-2"]);
      assert.equal(result.results.every((row) => row.reason === "Monitoring run failed."), true);
      const encoded = JSON.stringify(result);
      assert.equal(encoded.includes("secret_table"), false);
      assert.equal(logs.some((line) => line.includes("secret_table")), true);
    } finally {
      console.error = original;
    }
  });

  it("stops a scheduled run before providers and advances the next run", async () => {
    const previousExecution = process.env.AI_PROVIDER_EXECUTION;
    delete process.env.AI_PROVIDER_EXECUTION;
    let fetches = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetches += 1;
      throw new Error("provider network must not be called");
    };
    const saved = {};
    const db = scheduledBudgetDb(saved);
    try {
      const result = await processDueMonitoring(db, { limit: 1 });
      assert.equal(result.processed, 1);
      assert.equal(result.results[0].status, "failed");
      assert.equal(result.results[0].reason, "ai_execution_disabled");
      assert.equal(saved.lastStatus, "failed");
      assert.ok(saved.nextRunAt instanceof Date);
      assert.equal(fetches, 0);
    } finally {
      globalThis.fetch = originalFetch;
      restoreEnv("AI_PROVIDER_EXECUTION", previousExecution);
    }
  });
});

function dueMonitor(id, websiteId) {
  return {
    id,
    websiteId,
    active: true,
    frequency: "weekly",
    nextRunAt: new Date(Date.now() - 60_000),
    lastStatus: "completed",
    lastScheduleKey: null,
    lastRunAt: new Date(0),
    website: {
      id: websiteId,
      domain: "acme.example",
      url: "https://acme.example",
      brandName: "Acme",
      category: "snacks",
      workspace: {
        id: "ws-a",
        clerkUserId: "user-a",
        email: "owner@acme.example",
        subscription: proSubscription(),
      },
    },
  };
}

function proSubscription() {
  return {
    plan: "pro",
    status: "active",
    provider: "paddle",
    providerSubscriptionId: "sub_paddle_1",
    currentPeriodEnd: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
  };
}

function durableDueDb(saved = null) {
  const monitor = dueMonitor("mon-1", "site-1");
  const executions = [];
  const operations = [];
  const state = {
    id: monitor.id,
    websiteId: monitor.website.id,
    workspaceId: monitor.website.workspace.id,
    lastStatus: monitor.lastStatus,
    lastScheduleKey: monitor.lastScheduleKey,
    lastRunAt: monitor.lastRunAt,
    currentExecutionId: null,
    active: true,
  };
  let period = {
    id: "up-1", workspaceId: "ws-a", aiTests: 0, aiTestsReserved: 0, audits: 0, monitoringRuns: 0,
    periodStart: new Date(), periodEnd: new Date(),
  };
  let tail = Promise.resolve();
  const exclusive = (fn) => {
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  const db = {
    executions,
    get period() { return period; },
    monitoring: {
      findMany: async () => [{ ...monitor, ...state, website: monitor.website }],
      findUnique: async () => ({ ...state, website: { id: state.websiteId, workspaceId: state.workspaceId } }),
      update: async ({ data }) => Object.assign(state, data),
      updateMany: async ({ data }) => {
        Object.assign(state, data);
        if (saved) Object.assign(saved, data);
        return { count: 1 };
      },
    },
    buyerQuestion: { findMany: async () => [{ id: "q1", question: "best snacks", category: "discovery", active: true }] },
    workspace: { findUnique: async () => monitor.website.workspace },
    usagePeriod: {
      upsert: async () => period,
      findUnique: async () => period,
      findUniqueOrThrow: async () => period,
    },
    $transaction(fn) { return exclusive(() => fn(db)); },
    $queryRaw(strings, ...values) {
      const sql = strings.join(" ");
      if (sql.includes("FROM \"VisibilityUsageOperation\"")) return Promise.resolve(operations.filter((row) => row.id === values[0]));
      return Promise.resolve([{ id: "locked" }]);
    },
    $executeRaw(strings, ...values) {
      const sql = strings.join(" ");
      if (sql.includes("UPDATE") && sql.includes("+")) period = { ...period, aiTestsReserved: period.aiTestsReserved + Number(values[0]) };
      if (sql.includes("UPDATE") && sql.includes("-")) period = { ...period, aiTestsReserved: Math.max(0, period.aiTestsReserved - Number(values[0])) };
      return Promise.resolve(1);
    },
    monitoringExecution: {
      findFirst: async ({ where }) => executions.find((row) => !where?.phase?.in || where.phase.in.includes(row.phase)) || null,
      findUnique: async ({ where }) => {
        if (where.monitoringId_scheduleKey) {
          const key = where.monitoringId_scheduleKey;
          return executions.find((row) => row.monitoringId === key.monitoringId && row.scheduleKey === key.scheduleKey) || null;
        }
        return executions.find((row) => row.id === where.id) || null;
      },
      create: async ({ data }) => {
        executions.push({ ...data, auditId: null, usageOperationId: null });
        return executions.at(-1);
      },
      update: async ({ data }) => Object.assign(executions.at(-1), data),
      updateMany: async ({ where, data }) => {
        const row = executions.find((item) => item.id === where.id);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    visibilityUsageOperation: {
      findUnique: async ({ where }) => operations.find((row) => row.id === where.id) || null,
      create: async ({ data }) => { operations.push(data); return data; },
      update: async ({ where, data }) => Object.assign(operations.find((row) => row.id === where.id), data),
    },
  };
  return db;
}

function sharedDueDb() {
  return durableDueDb();
}

function scheduledBudgetDb(saved) {
  return durableDueDb(saved);
}
