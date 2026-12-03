import assert from "node:assert/strict";
import test from "node:test";
import {
  authorizeProviderAttempt,
  chargeProviderAttempt,
  openProviderScanBudget,
  providerBudgetStorage,
  readProviderBudgetConfig,
  runBoundedProviderAttempts,
} from "../provider-budget.js";
import {
  approvedDatabaseName,
  approvedMigrationCount, assertApprovedDatabase,
  backendPid,
  disconnectAll,
  installApprovedPostgresEnv,
  openApprovedPostgresClient,
  serial,
  waitForBlocked,
} from "../../testing/rc1-postgres-entry.mjs";

installApprovedPostgresEnv();
if (process.env.AI_PROVIDER_EXECUTION === "enabled") {
  throw new Error("Refusing to start while real provider execution is already enabled.");
}

const clients = [];
const savedEnv = {};
const client = () => {
  const db = openApprovedPostgresClient();
  clients.push(db);
  return db;
};
const days = [];

function useFakeBudget(overrides = {}) {
  const values = {
    RC1_FAKE_PROVIDER_ONLY: "1",
    AI_PROVIDER_EXECUTION: "enabled",
    AI_PROVIDER_KILL_SWITCH: "",
    AI_PROVIDER_MAX_CALLS_PER_SCAN: "4",
    AI_PROVIDER_ESTIMATED_CENTS_PER_CALL: "5",
    AI_PROVIDER_MAX_CENTS_PER_SCAN: "20",
    AI_PROVIDER_MAX_CENTS_PER_DAY: "20",
    AI_PROVIDER_MAX_RETRIES: "0",
    ...overrides,
  };
  for (const [key, value] of Object.entries(values)) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    if (value === "") delete process.env[key];
    else process.env[key] = value;
  }
}

serial("database identity is the isolated verification target", async () => {
  const identity = await assertApprovedDatabase(client(), { expectedMigrations: approvedMigrationCount() });
  assert.equal(identity.database, approvedDatabaseName());
  assert.equal(identity.migrations, approvedMigrationCount());
});

serial("daily, scan, and call ceilings stop provider callbacks", async () => {
  useFakeBudget();
  const db = clients[0];
  const now = new Date("2098-07-01T00:00:00.000Z");
  days.push("2098-07-01");
  const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), now);
  assert.equal(opened.ok, true);
  let callbacks = 0;
  const callback = async () => {
    callbacks += 1;
    return "ok";
  };
  await providerBudgetStorage.run(opened.state, async () => {
    await runBoundedProviderAttempts(callback);
    await runBoundedProviderAttempts(callback);
    await runBoundedProviderAttempts(callback);
    await runBoundedProviderAttempts(callback);
    await assert.rejects(runBoundedProviderAttempts(callback), /scan_budget_exceeded|daily_budget_exceeded/);
  });
  assert.equal(callbacks, 4);
  const scan = await db.aiProviderScanBudget.findUnique({ where: { id: opened.state.scanId } });
  const day = await db.aiProviderSpendDay.findUnique({ where: { day: "2098-07-01" } });
  assert.equal(scan.spentCalls, 4);
  assert.equal(scan.spentCents, 20);
  assert.equal(day.spentCents, 20);
});

serial("two charges compete for the last daily budget slot", async () => {
  useFakeBudget({
    AI_PROVIDER_MAX_CALLS_PER_SCAN: "5",
    AI_PROVIDER_MAX_CENTS_PER_SCAN: "100",
    AI_PROVIDER_MAX_CENTS_PER_DAY: "5",
  });
  const now = new Date("2098-07-02T00:00:00.000Z");
  days.push("2098-07-02");
  const holder = client();
  const left = client();
  const right = client();
  const watch = client();
  const first = await openProviderScanBudget(left, readProviderBudgetConfig(), now);
  const second = await openProviderScanBudget(right, readProviderBudgetConfig(), now);
  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  let locked;
  const lockedPromise = new Promise((resolve) => {
    locked = resolve;
  });
  const hold = holder.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "day" FROM "AiProviderSpendDay" WHERE "day" = ${"2098-07-02"} FOR UPDATE`;
    locked();
    await released;
  }, { timeout: 20000, maxWait: 5000 });
  await lockedPromise;
  const leftPid = await backendPid(left);
  const rightPid = await backendPid(right);
  const race = Promise.all([
    chargeProviderAttempt(left, first.state, now),
    chargeProviderAttempt(right, second.state, now),
  ]);
  const blocked = await waitForBlocked(watch, [leftPid, rightPid]);
  release();
  const results = await race;
  await hold;
  assert.equal(blocked.length >= 2, true);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(results.filter((result) => result.reason === "daily_budget_exceeded").length, 1);
  const day = await watch.aiProviderSpendDay.findUnique({ where: { day: "2098-07-02" } });
  assert.equal(Number(day.spentCents), 5);
});

serial("a changed daily configuration and database errors authorize no callback", async () => {
  useFakeBudget({ AI_PROVIDER_MAX_CENTS_PER_DAY: "30" });
  const db = clients[0];
  const now = new Date("2098-07-03T00:00:00.000Z");
  days.push("2098-07-03");
  const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), now);
  assert.equal(opened.ok, true);
  useFakeBudget({ AI_PROVIDER_MAX_CENTS_PER_DAY: "40" });
  const mismatch = await openProviderScanBudget(db, readProviderBudgetConfig(), now);
  assert.equal(mismatch.reason, "provider_budget_config_mismatch");
  assert.equal(await db.aiProviderScanBudget.count({ where: { day: "2098-07-03" } }), 1);

  let callbacks = 0;
  const broken = {
    ...opened.state,
    db: { $transaction: async () => { throw new Error("database unavailable"); } },
  };
  const denied = await providerBudgetStorage.run(broken, () => authorizeProviderAttempt());
  assert.equal(denied.allow, false);
  assert.equal(denied.reason, "provider_budget_unverified");
  assert.equal(callbacks, 0);
});

serial("the kill switch prevents execution and a retry is charged separately", async () => {
  useFakeBudget({ AI_PROVIDER_MAX_RETRIES: "1", AI_PROVIDER_MAX_CENTS_PER_DAY: "50", AI_PROVIDER_MAX_CENTS_PER_SCAN: "50" });
  const db = clients[0];
  const now = new Date("2098-07-04T00:00:00.000Z");
  days.push("2098-07-04");
  const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), now);
  let callbacks = 0;
  await providerBudgetStorage.run(opened.state, async () => {
    await runBoundedProviderAttempts(async () => {
      callbacks += 1;
      if (callbacks === 1) throw new Error("fetch failed");
      return "ok";
    });
  });
  const charged = await db.aiProviderScanBudget.findUnique({ where: { id: opened.state.scanId } });
  assert.equal(callbacks, 2);
  assert.equal(charged.spentCalls, 2);
  assert.equal(charged.spentCents, 10);

  process.env.AI_PROVIDER_KILL_SWITCH = "1";
  let killedCallbacks = 0;
  await providerBudgetStorage.run(opened.state, async () => {
    await assert.rejects(runBoundedProviderAttempts(async () => {
      killedCallbacks += 1;
      return "ok";
    }), /ai_provider_kill_switch/);
  });
  const afterKill = await db.aiProviderScanBudget.findUnique({ where: { id: opened.state.scanId } });
  assert.equal(killedCallbacks, 0);
  assert.equal(afterKill.spentCalls, 2);
});

test.after(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete process.env.AI_PROVIDER_EXECUTION;
  delete process.env.RC1_FAKE_PROVIDER_ONLY;
  const db = clients[0] || client();
  if (days.length) {
    await db.aiProviderScanBudget.deleteMany({ where: { day: { in: days } } });
    await db.aiProviderSpendDay.deleteMany({ where: { day: { in: days } } });
  }
  await disconnectAll(clients);
});
