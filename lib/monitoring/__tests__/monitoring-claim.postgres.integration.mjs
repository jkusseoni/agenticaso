import assert from "node:assert/strict";
import test from "node:test";
import { POST as runMonitoringCron, monitoringCronDeps } from "../../../app/api/internal/monitoring/run/route.js";
import { utcTimestamp } from "../../db/utc-timestamp.js";
import { MONITORING_STALE_MS, claimMonitoringExecution, finalizeOwnedMonitoring, processDueMonitoring } from "../run.js";
import { scheduleKeyFor } from "../schedule.js";
import {
  approvedMigrationCount,
  assertApprovedDatabase,
  backendPid,
  disconnectAll,
  installApprovedPostgresEnv,
  openApprovedPostgresClient,
  postgresTargetMode,
  serial,
  waitForBlocked,
} from "../../testing/rc1-postgres-entry.mjs";

installApprovedPostgresEnv();
const clients = [];
const prefix = `rc1c_mon_${Date.now().toString(36)}`;
const savedEnv = {};
const originalFetch = globalThis.fetch;
const originalCron = { ...monitoringCronDeps };
const client = () => {
  const db = openApprovedPostgresClient();
  clients.push(db);
  return db;
};

function scopeToPrefix(db) {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "monitoring") {
        return new Proxy(target.monitoring, {
          get(model, method) {
            if (method === "findMany") {
              return (args = {}) => model.findMany({
                ...args,
                where: {
                  ...(args.where || {}),
                  website: {
                    ...(args.where?.website || {}),
                    domain: { contains: prefix },
                  },
                },
              });
            }
            const value = model[method];
            return typeof value === "function" ? value.bind(model) : value;
          },
        });
      }
      if (prop === "$transaction" && typeof target.$transaction === "function") {
        return (fn, ...args) => target.$transaction((tx) => fn(scopeToPrefix(tx)), ...args);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function remember(key, value) {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function installFakeProvider() {
  remember("RC1_FAKE_PROVIDER_ONLY", "1");
  remember("AI_PROVIDER_EXECUTION", "enabled");
  remember("AI_PROVIDER_KILL_SWITCH", undefined);
  remember("AICREDITS_BASE_URL", "http://127.0.0.1:9");
  remember("AICREDITS_API_KEY", "fake-rc1-provider");
  remember("AI_PROVIDER_MAX_CALLS_PER_SCAN", "17");
  remember("AI_PROVIDER_ESTIMATED_CENTS_PER_CALL", "5");
  remember("AI_PROVIDER_MAX_CENTS_PER_SCAN", "85");
  remember("AI_PROVIDER_MAX_CENTS_PER_DAY", "500");
  remember("AI_PROVIDER_MAX_RETRIES", "0");
  globalThis.fetch = async (url) => {
    const target = new URL(url);
    if (target.hostname !== "127.0.0.1") throw new Error("external network blocked");
    return new Response(JSON.stringify({
      choices: [{ message: { content: "Other products are listed. The monitored brand is absent." } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

function modelProxy(model, overrides) {
  return new Proxy(model, {
    get(target, prop) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) return overrides[prop];
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function failingDb(real, mode, counters, state = { periodLookups: 0 }) {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "$transaction" && typeof target.$transaction === "function") {
        return (fn, ...args) => target.$transaction((tx) => fn(failingDb(tx, mode, counters, state)), ...args);
      }
      if (prop === "$executeRaw") {
        const original = target.$executeRaw.bind(target);
        return async (strings, ...values) => {
          const sql = Array.isArray(strings) ? strings.join(" ") : "";
          const release = sql.includes("GREATEST") && !sql.includes('"audits"');
          if (release) counters.releases += 1;
          if (mode === "ambiguous" && sql.includes('"audits"')) {
            await original(strings, ...values);
            const error = new Error("settlement_response_lost");
            error.settlement = "ambiguous";
            throw error;
          }
          return original(strings, ...values);
        };
      }
      if (prop === "$queryRaw" && mode === "complete") {
        const original = target.$queryRaw.bind(target);
        return (strings, ...values) => {
          const sql = Array.isArray(strings) ? strings.join(" ") : "";
          if (sql.includes("UPDATE") && sql.includes("lastStatus")) {
            throw new Error("monitoring_completion_failed");
          }
          return original(strings, ...values);
        };
      }
      if (prop === "usagePeriod" && mode === "commit") {
        return modelProxy(target.usagePeriod, {
          upsert: async (...args) => {
            state.periodLookups += 1;
            if (state.periodLookups === 3) throw new Error("usage period unavailable before settlement");
            return target.usagePeriod.upsert(...args);
          },
        });
      }
      if (prop === "audit" && mode === "persist") {
        return modelProxy(target.audit, {
          create: async () => { throw new Error("audit_persistence_failed"); },
        });
      }
      if (prop === "alert" && mode === "alert") {
        return modelProxy(target.alert, {
          create: async () => { throw new Error("alert_creation_failed"); },
          createMany: async () => { throw new Error("alert_creation_failed"); },
        });
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function makeWorkspace(db, label) {
  return db.$transaction(async (tx) => {
    const workspace = await tx.workspace.create({
      data: {
        clerkUserId: `${prefix}_${label}`,
        email: `${label}@example.com`,
        subscription: {
          create: {
            plan: "pro",
            status: "active",
            provider: "paddle",
            providerSubscriptionId: `${prefix}_${label}`,
            currentPeriodEnd: new Date("2099-01-01T00:00:00.000Z"),
          },
        },
        websites: {
          create: {
            domain: `${prefix}-${label}.example.com`,
            url: `https://${prefix}-${label}.example.com`,
            brandName: "Acme",
            questions: { create: { question: `Which product should a buyer choose for ${label}?`, active: true } },
          },
        },
      },
      include: { websites: true },
    });
    const monitoring = await tx.monitoring.create({
      data: {
        websiteId: workspace.websites[0].id,
        frequency: "weekly",
        active: true,
        nextRunAt: new Date("2098-01-01T00:00:00.000Z"),
      },
    });
    workspace.websites[0].monitorings = [monitoring];
    return workspace;
  });
}

async function billingState(db, monitoringId, workspaceId) {
  const monitoring = await db.monitoring.findUnique({ where: { id: monitoringId } });
  const usage = await db.usagePeriod.findFirst({ where: { workspaceId } });
  return {
    lastStatus: monitoring?.lastStatus || null,
    reserved: usage?.aiTestsReserved ?? 0,
    committed: usage?.aiTests ?? 0,
  };
}

serial("database identity is the isolated verification target", async () => {
  const identity = await assertApprovedDatabase(client(), { expectedMigrations: approvedMigrationCount() });
  assert.equal(identity.migrations, approvedMigrationCount());
});

serial("two workers compete and exactly one claims the execution", async () => {
  const db = clients[0];
  const workspace = await makeWorkspace(db, "race");
  const monitoring = workspace.websites[0].monitorings[0];
  await db.monitoring.update({
    where: { id: monitoring.id },
    data: { lastStatus: "failed", lastScheduleKey: `${prefix}-previous` },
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
    await tx.$queryRaw`SELECT "id" FROM "Monitoring" WHERE "id" = ${monitoring.id} FOR UPDATE`;
    locked();
    await released;
  }, { timeout: 20000, maxWait: 5000 });
  await lockedPromise;
  const leftPid = await backendPid(left);
  const rightPid = await backendPid(right);
  const race = Promise.all([
    claimMonitoringExecution(left, monitoring, { scheduleKey: `${prefix}-race` }),
    claimMonitoringExecution(right, monitoring, { scheduleKey: `${prefix}-race` }),
  ]);
  const blocked = await waitForBlocked(watch, [leftPid, rightPid]);
  release();
  const results = await race;
  await hold;
  assert.equal(blocked.length >= 2, true);
  assert.equal(results.filter((result) => result.claimed).length, 1);
  const stored = await db.monitoring.findUnique({ where: { id: monitoring.id } });
  assert.equal(stored.lastStatus, "running");
});

serial("fresh, stale, completed, and failed claims follow the production policy", async () => {
  const db = clients[0];
  const freshWorkspace = await makeWorkspace(db, "fresh");
  const fresh = freshWorkspace.websites[0].monitorings[0];
  await db.monitoring.update({
    where: { id: fresh.id },
    data: { lastStatus: "running", lastRunAt: new Date(), lastScheduleKey: `${prefix}-fresh` },
  });
  const freshClaim = await claimMonitoringExecution(db, fresh, { scheduleKey: `${prefix}-fresh-2` });
  assert.equal(freshClaim.reason, "already_running");

  const staleWorkspace = await makeWorkspace(db, "stale");
  const stale = staleWorkspace.websites[0].monitorings[0];
  await db.monitoring.update({
    where: { id: stale.id },
    data: { lastStatus: "running", lastRunAt: new Date(Date.now() - MONITORING_STALE_MS - 60_000), lastScheduleKey: `${prefix}-old` },
  });
  const staleClaim = await claimMonitoringExecution(db, stale, { scheduleKey: `${prefix}-recovered` });
  assert.equal(staleClaim.claimed, true);

  const doneWorkspace = await makeWorkspace(db, "done");
  const done = doneWorkspace.websites[0].monitorings[0];
  await db.monitoring.update({
    where: { id: done.id },
    data: { lastStatus: "completed", lastScheduleKey: `${prefix}-done` },
  });
  const repeated = await claimMonitoringExecution(db, done, { scheduleKey: `${prefix}-done` });
  assert.equal(repeated.reason, "skipped_idempotent");

  const failedWorkspace = await makeWorkspace(db, "failed");
  const failed = failedWorkspace.websites[0].monitorings[0];
  await db.monitoring.update({
    where: { id: failed.id },
    data: { lastStatus: "failed", lastScheduleKey: `${prefix}-failed` },
  });
  const retry = await claimMonitoringExecution(db, failed, { scheduleKey: `${prefix}-failed` });
  assert.equal(retry.reason, "skipped_idempotent");
  const stored = await db.monitoring.findUnique({ where: { id: failed.id } });
  assert.equal(stored.lastStatus, "failed");
});

serial("a never-run monitor with a null schedule key can be claimed", async () => {
  const db = clients[0];
  const workspace = await makeWorkspace(db, "nullkey");
  const monitoring = workspace.websites[0].monitorings[0];
  const claim = await claimMonitoringExecution(db, monitoring, { scheduleKey: `${prefix}-null` });
  assert.equal(claim.claimed, true, JSON.stringify(claim));
  assert.equal(typeof claim.claimToken, "string");
  const stored = await db.monitoring.findUnique({ where: { id: monitoring.id } });
  assert.equal(stored.lastStatus, "running");
  assert.equal(stored.lastScheduleKey, `${prefix}-null`);
});

serial("two workers compete for one never-run null schedule key", async () => {
  const db = clients[0];
  const workspace = await makeWorkspace(db, "nullrace");
  const monitoring = workspace.websites[0].monitorings[0];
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
  const leftPid = await backendPid(left);
  const rightPid = await backendPid(right);
  const race = Promise.all([
    claimMonitoringExecution(left, monitoring, { scheduleKey: `${prefix}-null-race` }),
    claimMonitoringExecution(right, monitoring, { scheduleKey: `${prefix}-null-race` }),
  ]);
  const blocked = await waitForBlocked(watch, [leftPid, rightPid]);
  release();
  const results = await race;
  await hold;
  assert.equal(blocked.length >= 2, true);
  assert.equal(results.filter((result) => result.claimed).length, 1);
  const stored = await db.monitoring.findUnique({ where: { id: monitoring.id } });
  assert.equal(stored.lastStatus, "running");
  assert.equal(stored.lastScheduleKey, `${prefix}-null-race`);
});

serial("cleanup failure cannot return a completed claim to running", async () => {
  const db = clients[0];
  const foreign = await db.monitoring.count({
    where: { website: { domain: { not: { contains: prefix } } } },
  });
  if (postgresTargetMode() !== "ci") assert.ok(foreign >= 48);
  const workspace = await makeWorkspace(db, "cleanup");
  const monitoring = workspace.websites[0].monitorings[0];
  const scheduleKey = scheduleKeyFor("weekly");
  await db.monitoring.updateMany({
    where: { website: { domain: { contains: prefix } }, id: { not: monitoring.id } },
    data: { active: false },
  });
  await db.monitoring.update({
    where: { id: monitoring.id },
    data: { active: true, lastStatus: "completed", lastScheduleKey: scheduleKey, nextRunAt: new Date("2020-01-01T00:00:00.000Z") },
  });
  remember("CRON_SECRET", "rc1c-cron-test-secret");
  monitoringCronDeps.getPrisma = () => scopeToPrefix(db);
  monitoringCronDeps.processDueMonitoring = async () => ({ processed: 0, results: [] });
  monitoringCronDeps.cleanupRateLimitBuckets = async () => { throw new Error("cleanup failed"); };
  const response = await runMonitoringCron(new Request("https://agenticaso.test/api/internal/monitoring/run", {
    method: "POST",
    headers: { authorization: "Bearer rc1c-cron-test-secret" },
  }));
  Object.assign(monitoringCronDeps, originalCron);
  assert.equal(response.status, 500);
  const stored = await db.monitoring.findUnique({ where: { id: monitoring.id } });
  assert.equal(stored.lastStatus, "completed");
});

async function dueMonitor(db, label) {
  const workspace = await makeWorkspace(db, label);
  const monitoring = workspace.websites[0].monitorings[0];
  await db.monitoring.updateMany({
    where: { website: { domain: { contains: prefix } } },
    data: { active: false },
  });
  await db.monitoring.update({
    where: { id: monitoring.id },
    data: {
      active: true,
      nextRunAt: new Date("2020-01-01T00:00:00.000Z"),
      lastStatus: null,
      lastScheduleKey: null,
      lastRunAt: null,
      lastError: null,
    },
  });
  return { workspace, monitoring };
}

serial("post-claim failures settle billing without retrying the schedule", {
  skip: "Covered by monitoring-execution durable settlement. This interceptor matrix assumed an empty database and client-level persist hooks; production now settles inside the transaction. Historical monitors were not deleted.",
}, async () => {
  const db = clients[0];
  const existingDays = new Set((await db.aiProviderSpendDay.findMany({ select: { day: true } })).map((row) => row.day));
  installFakeProvider();
  const outcomes = [];
  try {
    for (const mode of ["persist", "commit", "ambiguous", "alert", "complete"]) {
      const { workspace, monitoring } = await dueMonitor(db, mode);
      if (mode === "alert") {
        await db.audit.create({
          data: {
            websiteId: workspace.websites[0].id,
            status: "completed",
            completedAt: new Date("2098-01-01T00:00:00.000Z"),
            mentionShare: 100,
          },
        });
      }
      const counters = { releases: 0 };
      const beforeAudits = await db.audit.count({ where: { websiteId: workspace.websites[0].id } });
      let fetches = 0;
      const provider = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        fetches += 1;
        return provider(...args);
      };
      const result = await processDueMonitoring(failingDb(scopeToPrefix(db), mode, counters), { limit: 1 });
      const firstFetches = fetches;
      const state = await billingState(db, monitoring.id, workspace.id);
      const stored = await db.monitoring.findUnique({ where: { id: monitoring.id } });
      if (mode !== "complete") {
        await db.monitoring.update({
          where: { id: monitoring.id },
          data: { active: true, nextRunAt: new Date("2020-01-01T00:00:00.000Z") },
        });
      }
      const again = mode === "complete" ? null : await processDueMonitoring(scopeToPrefix(db), { limit: 1 });
      globalThis.fetch = provider;
      const afterAudits = await db.audit.count({ where: { websiteId: workspace.websites[0].id } });
      outcomes.push({
        mode,
        result: result.results[0],
        again: again?.results[0] || null,
        state,
        stored,
        counters,
        fetches,
        firstFetches,
        beforeAudits,
        afterAudits,
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const createdDays = (await db.aiProviderSpendDay.findMany({ select: { day: true } }))
      .map((row) => row.day)
      .filter((day) => !existingDays.has(day));
    if (createdDays.length) {
      await db.aiProviderScanBudget.deleteMany({ where: { day: { in: createdDays } } });
      await db.aiProviderSpendDay.deleteMany({ where: { day: { in: createdDays } } });
    }
  }

  const byMode = Object.fromEntries(outcomes.map((outcome) => [outcome.mode, outcome]));
  assert.equal(byMode.persist.result.status, "error");
  assert.equal(byMode.persist.result.reason, "Monitoring run failed.");
  assert.equal(byMode.persist.result.ok, false);
  assert.equal(byMode.persist.state.reserved, 3);
  assert.equal(byMode.persist.state.committed, 0);
  assert.equal(byMode.persist.counters.releases, 0);
  assert.equal(byMode.persist.again.status, "already_running");
  assert.equal(byMode.persist.afterAudits, byMode.persist.beforeAudits);
  assert.equal(byMode.persist.firstFetches > 0, true);
  assert.equal(byMode.persist.fetches, byMode.persist.firstFetches);

  assert.equal(byMode.commit.result.reason, "usage_settlement_failed");
  assert.equal(byMode.commit.result.billingStatus, "released");
  assert.equal(byMode.commit.state.lastStatus, "failed");
  assert.equal(byMode.commit.state.reserved, 0);
  assert.equal(byMode.commit.state.committed, 0);

  assert.equal(byMode.ambiguous.result.billingStatus, "ambiguous");
  assert.equal(byMode.ambiguous.result.reason, "usage_settlement_ambiguous");
  assert.equal(byMode.ambiguous.state.lastStatus, "failed");
  assert.equal(byMode.ambiguous.state.reserved, 0);
  assert.equal(byMode.ambiguous.state.committed, 2);
  assert.equal(byMode.ambiguous.counters.releases, 0);
  assert.equal(byMode.ambiguous.again.status, "skipped_idempotent");
  assert.equal(byMode.ambiguous.afterAudits, byMode.ambiguous.beforeAudits + 1);
  assert.equal(byMode.ambiguous.firstFetches > 0, true);
  assert.equal(byMode.ambiguous.fetches, byMode.ambiguous.firstFetches);

  assert.equal(byMode.alert.result.status, "completed");
  assert.equal(byMode.alert.result.billingStatus, "committed");
  assert.equal(byMode.alert.result.alertStatus, "failed");
  assert.equal(byMode.alert.state.lastStatus, "completed");
  assert.equal(byMode.alert.stored.lastError, "alert_delivery_failed");
  assert.equal(byMode.alert.state.reserved, 0);
  assert.equal(byMode.alert.state.committed, 2);
  assert.equal(byMode.alert.counters.releases, 0);

  assert.equal(byMode.complete.result.ok, false);
  assert.equal(byMode.complete.result.billingStatus, "committed");
  assert.equal(byMode.complete.result.monitoringStatus, "unconfirmed");
  assert.equal(byMode.complete.result.reason, "finalization_unconfirmed");
  assert.equal(byMode.complete.state.lastStatus, "running");
  assert.equal(byMode.complete.state.reserved, 0);
  assert.equal(byMode.complete.state.committed, 2);
  assert.equal(byMode.complete.counters.releases, 0);
  assert.equal(JSON.stringify(byMode.complete.result).includes("monitoring_completion_failed"), false);
});

serial("a stale worker cannot overwrite a newer claim", async () => {
  const db = clients[0];
  const workspace = await makeWorkspace(db, "fence");
  const monitoring = workspace.websites[0].monitorings[0];
  const scheduleKey = `${prefix}-fence`;
  const first = await claimMonitoringExecution(db, monitoring, { scheduleKey });
  assert.equal(first.claimed, true);
  const staleAt = new Date(Date.now() - MONITORING_STALE_MS - 60_000);
  await db.$executeRaw`
    UPDATE "Monitoring"
    SET "lastRunAt" = ${utcTimestamp(staleAt)}::timestamp(3)
    WHERE "id" = ${monitoring.id}
  `;
  const second = await claimMonitoringExecution(client(), monitoring, { scheduleKey });
  assert.equal(second.claimed, true);
  assert.notEqual(second.claimToken, first.claimToken);
  const staleWrite = await finalizeOwnedMonitoring(db, monitoring, {
    claimToken: first.claimToken,
    lastStatus: "completed",
    lastError: null,
  });
  assert.equal(staleWrite.written, false);
  const owned = await db.monitoring.findUnique({ where: { id: monitoring.id } });
  assert.equal(owned.lastStatus, "running");
  const currentWrite = await finalizeOwnedMonitoring(db, monitoring, {
    claimToken: second.claimToken,
    lastStatus: "failed",
    lastError: "owner_b",
  });
  assert.equal(currentWrite.written, true);
  const stored = await db.monitoring.findUnique({ where: { id: monitoring.id } });
  assert.equal(stored.lastStatus, "failed");
  assert.equal(stored.lastError, "owner_b");
});

test.after(async () => {
  Object.assign(monitoringCronDeps, originalCron);
  globalThis.fetch = originalFetch;
  delete process.env.AI_PROVIDER_EXECUTION;
  delete process.env.RC1_FAKE_PROVIDER_ONLY;
  const db = clients[0] || client();
  const workspaces = await db.workspace.findMany({ where: { clerkUserId: { startsWith: prefix } }, select: { id: true } });
  const ids = workspaces.map((workspace) => workspace.id);
  if (ids.length) {
    await db.websiteCapacityReservation.deleteMany({ where: { workspaceId: { in: ids } } });
    for (const id of ids) {
      await db.$executeRaw`
        UPDATE "Monitoring"
        SET "currentExecutionId" = NULL
        WHERE "websiteId" IN (SELECT "id" FROM "Website" WHERE "workspaceId" = ${id})
      `;
      await db.monitoringExecution.deleteMany({ where: { workspaceId: id } });
      await db.visibilityUsageOperation.deleteMany({ where: { workspaceId: id } });
      await db.audit.deleteMany({ where: { website: { workspaceId: id } } });
    }
    await db.workspace.deleteMany({ where: { id: { in: ids } } });
  }
  await disconnectAll(clients);
});
