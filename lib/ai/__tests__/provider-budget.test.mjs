import test from "node:test";
import assert from "node:assert/strict";
import {
  applySpendCharge,
  authorizeProviderAttempt,
  budgetAuthorizationCode,
  chargeProviderAttempt,
  openProviderScanBudget,
  providerBudgetStorage,
  readProviderBudgetConfig,
  rethrowBudgetAuthorizationError,
  runBoundedProviderAttempts,
} from "../provider-budget.js";

const AUTHORIZATION_CODES = [
  "ai_execution_disabled",
  "ai_provider_kill_switch",
  "provider_budget_unverified",
  "provider_budget_config_mismatch",
  "scan_budget_exceeded",
  "daily_budget_exceeded",
];

const enabled = {
  AI_PROVIDER_EXECUTION: "enabled",
  AI_PROVIDER_MAX_CALLS_PER_SCAN: "2",
  AI_PROVIDER_ESTIMATED_CENTS_PER_CALL: "5",
  AI_PROVIDER_MAX_CENTS_PER_SCAN: "10",
  AI_PROVIDER_MAX_CENTS_PER_DAY: "10",
  AI_PROVIDER_TIMEOUT_MS: "1000",
  AI_PROVIDER_MAX_RETRIES: "0",
};

test("external AI execution is disabled by default", () => {
  const config = readProviderBudgetConfig({});
  assert.equal(config.ok, true);
  assert.equal(config.enabled, false);
  assert.equal(config.killed, false);
});

test("kill switch disables execution", () => {
  const config = readProviderBudgetConfig({ ...enabled, AI_PROVIDER_KILL_SWITCH: "1" });
  assert.equal(config.ok, true);
  assert.equal(config.enabled, false);
  assert.equal(config.killed, true);
});

test("invalid budget configuration fails closed", () => {
  const config = readProviderBudgetConfig({ ...enabled, AI_PROVIDER_MAX_CENTS_PER_DAY: "lots" });
  assert.equal(config.ok, false);
  assert.equal(config.reason, "provider_budget_unverified");
  assert.equal(readProviderBudgetConfig({ ...enabled, AI_PROVIDER_TIMEOUT_MS: "999" }).ok, false);
  assert.equal(readProviderBudgetConfig({ ...enabled, AI_PROVIDER_TIMEOUT_MS: "30001" }).ok, false);
  assert.equal(readProviderBudgetConfig({ ...enabled, AI_PROVIDER_MAX_RETRIES: "2" }).ok, false);
  assert.equal(readProviderBudgetConfig({ ...enabled, AI_PROVIDER_MAX_CALLS_PER_SCAN: "21" }).ok, false);
});

test("defaults stay inside the hard ceilings", () => {
  const config = readProviderBudgetConfig({ AI_PROVIDER_EXECUTION: "enabled" });
  assert.equal(config.ok, true);
  assert.equal(config.maxCalls, 17);
  assert.equal(config.centsPerCall, 5);
  assert.equal(config.maxCents, 85);
  assert.equal(config.dailyCents, 500);
  assert.equal(config.timeoutMs, 20_000);
  assert.equal(config.maxRetries, 0);
  assert.ok(config.maxCalls <= 20);
  assert.ok(config.maxCents <= 1000);
  assert.ok(config.dailyCents <= 100_000);
  assert.ok(config.timeoutMs <= 30_000);
  assert.ok(config.maxRetries <= 1);
});

test("concurrent claims cannot pass the same last cent", async () => {
  const current = {
    scan: { spentCalls: 0, spentCents: 0, maxCalls: 5, maxCents: 100 },
    day: { spentCalls: 0, spentCents: 0 },
  };
  let lock = Promise.resolve();
  const claim = () => {
    const previous = lock;
    let release;
    lock = new Promise((resolve) => {
      release = resolve;
    });
    return previous.then(() => {
      const result = applySpendCharge(current, { cents: 5, dailyCents: 5 });
      if (result.ok) {
        current.scan = result.scan;
        current.day = result.day;
      }
      release();
      return result;
    });
  };
  const [first, second] = await Promise.all([claim(), claim()]);
  assert.equal([first.ok, second.ok].filter(Boolean).length, 1);
  assert.equal(current.day.spentCents, 5);
  assert.equal([first.reason, second.reason].includes("daily_budget_exceeded"), true);
});

test("per-scan call and spend ceilings stop the next charge", async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, enabled, {
    AI_PROVIDER_MAX_CALLS_PER_SCAN: "2",
    AI_PROVIDER_ESTIMATED_CENTS_PER_CALL: "5",
    AI_PROVIDER_MAX_CENTS_PER_SCAN: "100",
    AI_PROVIDER_MAX_CENTS_PER_DAY: "1000",
  });
  try {
    const db = memoryDb();
    const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    assert.equal(opened.ok, true);
    assert.equal((await chargeProviderAttempt(db, opened.state)).ok, true);
    assert.equal((await chargeProviderAttempt(db, opened.state)).ok, true);
    const blocked = await chargeProviderAttempt(db, opened.state);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "scan_budget_exceeded");
    assert.equal(db.scans.get(opened.state.scanId).spentCalls, 2);
  } finally {
    restoreSnapshot(previous);
  }

  Object.assign(process.env, enabled, {
    AI_PROVIDER_MAX_CALLS_PER_SCAN: "10",
    AI_PROVIDER_ESTIMATED_CENTS_PER_CALL: "5",
    AI_PROVIDER_MAX_CENTS_PER_SCAN: "50",
    AI_PROVIDER_MAX_CENTS_PER_DAY: "1000",
  });
  try {
    const db = memoryDb();
    const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    db.scans.get(opened.state.scanId).maxCents = 10;
    assert.equal((await chargeProviderAttempt(db, opened.state)).ok, true);
    assert.equal((await chargeProviderAttempt(db, opened.state)).ok, true);
    const blocked = await chargeProviderAttempt(db, opened.state);
    assert.equal(blocked.reason, "scan_budget_exceeded");
    assert.equal(db.scans.get(opened.state.scanId).spentCalls, 2);
    assert.equal(db.scans.get(opened.state.scanId).spentCents, 10);
  } finally {
    restoreSnapshot(previous);
  }
});

test("daily spend ceiling stops a later charge", async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, enabled, {
    AI_PROVIDER_MAX_CALLS_PER_SCAN: "10",
    AI_PROVIDER_ESTIMATED_CENTS_PER_CALL: "5",
    AI_PROVIDER_MAX_CENTS_PER_SCAN: "100",
    AI_PROVIDER_MAX_CENTS_PER_DAY: "10",
  });
  try {
    const db = memoryDb();
    const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    assert.equal((await chargeProviderAttempt(db, opened.state)).ok, true);
    assert.equal((await chargeProviderAttempt(db, opened.state)).ok, true);
    const blocked = await chargeProviderAttempt(db, opened.state);
    assert.equal(blocked.reason, "daily_budget_exceeded");
    assert.equal(db.days.get("2026-11-29").spentCents, 10);
  } finally {
    restoreSnapshot(previous);
  }
});

test("a failed database transaction does not authorize a provider call", async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, enabled);
  const db = {
    $transaction: async () => {
      throw new Error("connection lost");
    },
  };
  let calls = 0;
  try {
    const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    assert.equal(opened.ok, false);
    assert.equal(opened.reason, "provider_budget_unverified");
    const charged = await chargeProviderAttempt(db, {
      scanId: "missing",
      day: "2026-11-29",
      config: readProviderBudgetConfig(),
      db,
    });
    assert.equal(charged.reason, "provider_budget_unverified");
    const error = await providerBudgetStorage.run({
      scanId: "missing",
      day: "2026-11-29",
      config: readProviderBudgetConfig(),
      db,
    }, () => runBoundedProviderAttempts(async () => {
      calls += 1;
      return "outbound";
    })).catch((caught) => caught);
    assert.equal(error.code, "provider_budget_unverified");
    assert.equal(calls, 0);
  } finally {
    restoreSnapshot(previous);
  }
});

test("configuration mismatch in the same UTC day fails closed and keeps the first snapshot", async () => {
  const previous = snapshotEnv();
  const now = new Date("2026-11-29T03:00:00.000Z");
  Object.assign(process.env, enabled, {
    AI_PROVIDER_ESTIMATED_CENTS_PER_CALL: "5",
    AI_PROVIDER_MAX_CENTS_PER_DAY: "500",
    AI_PROVIDER_MAX_CENTS_PER_SCAN: "85",
    AI_PROVIDER_MAX_CALLS_PER_SCAN: "17",
  });
  try {
    const db = memoryDb();
    const firstConfig = readProviderBudgetConfig();
    const first = await openProviderScanBudget(db, firstConfig, now);
    assert.equal(first.ok, true);
    process.env.AI_PROVIDER_ESTIMATED_CENTS_PER_CALL = "9";
    process.env.AI_PROVIDER_MAX_CENTS_PER_DAY = "900";
    const second = await openProviderScanBudget(db, readProviderBudgetConfig(), now);
    assert.equal(second.ok, false);
    assert.equal(second.reason, "provider_budget_config_mismatch");
    assert.equal(db.scans.size, 1);
    const day = db.days.get("2026-11-29");
    assert.equal(day.centsPerCall, 5);
    assert.equal(day.maxCents, 500);
    const charged = await chargeProviderAttempt(db, first.state);
    assert.equal(charged.ok, true);
    assert.equal(day.spentCents, 5);
    assert.equal(day.centsPerCall, 5);
    assert.equal(day.maxCents, 500);
    assert.equal(db.scans.get(first.state.scanId).centsPerCall, 5);
  } finally {
    restoreSnapshot(previous);
  }
});

test("concurrent charges authorize only one of the last cents", async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, enabled, {
    AI_PROVIDER_MAX_CALLS_PER_SCAN: "4",
    AI_PROVIDER_ESTIMATED_CENTS_PER_CALL: "5",
    AI_PROVIDER_MAX_CENTS_PER_SCAN: "20",
    AI_PROVIDER_MAX_CENTS_PER_DAY: "5",
  });
  try {
    const db = memoryDb();
    const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    const [first, second] = await Promise.all([
      chargeProviderAttempt(db, opened.state),
      chargeProviderAttempt(db, opened.state),
    ]);
    assert.equal([first.ok, second.ok].filter(Boolean).length, 1);
    assert.equal(db.days.get("2026-11-29").spentCents, 5);
  } finally {
    restoreSnapshot(previous);
  }
});

test("timeout and retry limits are frozen on the opened scan", async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, enabled, {
    AI_PROVIDER_TIMEOUT_MS: "1000",
    AI_PROVIDER_MAX_RETRIES: "1",
    AI_PROVIDER_MAX_CALLS_PER_SCAN: "4",
    AI_PROVIDER_MAX_CENTS_PER_SCAN: "40",
    AI_PROVIDER_MAX_CENTS_PER_DAY: "40",
  });
  try {
    const db = memoryDb();
    const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    process.env.AI_PROVIDER_TIMEOUT_MS = "30000";
    process.env.AI_PROVIDER_MAX_RETRIES = "0";
    let attempts = 0;
    let seenTimeout = 0;
    const error = await providerBudgetStorage.run(opened.state, () => runBoundedProviderAttempts(async ({ timeoutMs }) => {
      attempts += 1;
      seenTimeout = timeoutMs;
      throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    })).catch((caught) => caught);
    assert.equal(error.name, "TimeoutError");
    assert.equal(seenTimeout, 1000);
    assert.equal(attempts, 2);
    assert.equal(db.scans.get(opened.state.scanId).spentCalls, 2);
  } finally {
    restoreSnapshot(previous);
  }
});

test("every authorization error propagates and blocks later provider execution", async () => {
  for (const code of AUTHORIZATION_CODES) {
    const error = new Error("provider failed");
    error.code = code;
    assert.equal(budgetAuthorizationCode(error), code);
    await assert.rejects(async () => {
      rethrowBudgetAuthorizationError(error);
    }, (caught) => caught.code === code && caught.message === "provider failed");
  }

  const previous = snapshotEnv();
  try {
    delete process.env.AI_PROVIDER_EXECUTION;
    delete process.env.AI_PROVIDER_KILL_SWITCH;
    await assertBlocked(null, "ai_execution_disabled");

    Object.assign(process.env, enabled, { AI_PROVIDER_KILL_SWITCH: "true" });
    await assertBlocked(null, "ai_provider_kill_switch");
    delete process.env.AI_PROVIDER_KILL_SWITCH;

    Object.assign(process.env, enabled);
    await assertBlocked(null, "provider_budget_unverified");

    const db = memoryDb();
    const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    await assertBlocked({ ...opened.state, db: denyDb("scan_budget_exceeded") }, "scan_budget_exceeded");
    await assertBlocked({ ...opened.state, db: denyDb("daily_budget_exceeded") }, "daily_budget_exceeded");
    await assertBlocked({ ...opened.state, db: denyDb("provider_budget_config_mismatch") }, "provider_budget_config_mismatch");
    await assertBlocked({ ...opened.state, db: denyDb("provider_budget_unverified") }, "provider_budget_unverified");
  } finally {
    restoreSnapshot(previous);
  }
});

async function assertBlocked(state, code) {
  const calls = [0, 0];
  for (const index of [0, 1]) {
    const run = () => runBoundedProviderAttempts(async () => {
      calls[index] += 1;
      return "outbound";
    });
    const error = await (state ? providerBudgetStorage.run(state, run) : run()).catch((caught) => caught);
    assert.equal(error.code, code);
  }
  assert.deepEqual(calls, [0, 0]);
}

function denyDb(reason) {
  return {
    $transaction: async () => ({ ok: false, reason }),
  };
}

function memoryDb() {
  const days = new Map();
  const scans = new Map();
  let tail = Promise.resolve();
  const tx = {
    async $executeRaw(strings, ...values) {
      const text = sqlText(strings);
      if (text.startsWith('INSERT INTO "AiProviderSpendDay"')) {
        const [day, maxCents, centsPerCall] = values;
        if (!days.has(day)) days.set(day, { day, spentCalls: 0, spentCents: 0, maxCents, centsPerCall });
        return 1;
      }
      if (text.startsWith('INSERT INTO "AiProviderScanBudget"')) {
        const [id, day, maxCalls, maxCents, centsPerCall] = values;
        if (scans.has(id)) throw new Error("duplicate scan");
        scans.set(id, { id, day, spentCalls: 0, spentCents: 0, maxCalls, maxCents, centsPerCall });
        return 1;
      }
      if (text.startsWith('UPDATE "AiProviderScanBudget"')) {
        const [spentCalls, spentCents, id] = values;
        const row = scans.get(id);
        row.spentCalls = spentCalls;
        row.spentCents = spentCents;
        return 1;
      }
      if (text.startsWith('UPDATE "AiProviderSpendDay"')) {
        const [spentCalls, spentCents, day] = values;
        const row = days.get(day);
        row.spentCalls = spentCalls;
        row.spentCents = spentCents;
        return 1;
      }
      throw new Error(`unexpected execute: ${text}`);
    },
    async $queryRaw(strings, ...values) {
      const text = sqlText(strings);
      if (text.includes('FROM "AiProviderSpendDay"')) {
        const row = days.get(values[0]);
        return row ? [{ ...row }] : [];
      }
      if (text.includes('FROM "AiProviderScanBudget"')) {
        const row = scans.get(values[0]);
        return row ? [{ ...row }] : [];
      }
      throw new Error(`unexpected query: ${text}`);
    },
  };
  return {
    days,
    scans,
    $transaction(fn) {
      const run = tail.then(() => fn(tx));
      tail = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

function sqlText(strings) {
  return String.raw({ raw: strings }).replace(/\s+/g, " ").trim();
}

function snapshotEnv() {
  return {
    AI_PROVIDER_EXECUTION: process.env.AI_PROVIDER_EXECUTION,
    AI_PROVIDER_KILL_SWITCH: process.env.AI_PROVIDER_KILL_SWITCH,
    AI_PROVIDER_MAX_CALLS_PER_SCAN: process.env.AI_PROVIDER_MAX_CALLS_PER_SCAN,
    AI_PROVIDER_ESTIMATED_CENTS_PER_CALL: process.env.AI_PROVIDER_ESTIMATED_CENTS_PER_CALL,
    AI_PROVIDER_MAX_CENTS_PER_SCAN: process.env.AI_PROVIDER_MAX_CENTS_PER_SCAN,
    AI_PROVIDER_MAX_CENTS_PER_DAY: process.env.AI_PROVIDER_MAX_CENTS_PER_DAY,
    AI_PROVIDER_TIMEOUT_MS: process.env.AI_PROVIDER_TIMEOUT_MS,
    AI_PROVIDER_MAX_RETRIES: process.env.AI_PROVIDER_MAX_RETRIES,
  };
}

function restoreSnapshot(snapshot) {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
