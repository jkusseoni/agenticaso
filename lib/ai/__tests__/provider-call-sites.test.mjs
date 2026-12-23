import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { aicreditsChat } from "../aicredits.js";
import { GEMINI_MODEL, geminiProvider, resolveGeminiModel } from "../providers/gemini.js";
import { runMultiAiAudit, selectDiscoveryQueries } from "../audit.js";
import { runVisibilityAuditV2 } from "../visibility-v2.js";
import {
  openProviderScanBudget,
  providerBudgetStorage,
  readProviderBudgetConfig,
} from "../provider-budget.js";
import { visibilityProviderChat } from "../../visibility/provider-chat.js";
import { handleVisibilityRequest } from "../../visibility/handler.js";
import { runVisibilityAuditTool } from "../../mcp/tools/run-visibility-audit.js";
import { getEntitlements } from "../../billing/entitlements.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const enabled = {
  AI_PROVIDER_EXECUTION: "enabled",
  AI_PROVIDER_MAX_CALLS_PER_SCAN: "6",
  AI_PROVIDER_ESTIMATED_CENTS_PER_CALL: "5",
  AI_PROVIDER_MAX_CENTS_PER_SCAN: "100",
  AI_PROVIDER_MAX_CENTS_PER_DAY: "500",
  AI_PROVIDER_TIMEOUT_MS: "1000",
  AI_PROVIDER_MAX_RETRIES: "0",
  AICREDITS_BASE_URL: "https://example.invalid",
  AICREDITS_API_KEY: "test-key",
  GEMINI_API_KEY: "test-gemini",
};

test("Gemini keeps the RC1 model", () => {
  assert.equal(GEMINI_MODEL, "gemini-3.6-flash");
});

test("the legacy visibility route has no direct provider fetch", () => {
  const source = fs.readFileSync(path.join(repoRoot, "app/api/visibility/route.js"), "utf8");
  const tool = fs.readFileSync(path.join(repoRoot, "lib/mcp/tools/run-visibility-audit.js"), "utf8");
  const scan = fs.readFileSync(path.join(repoRoot, "app/api/scan/route.js"), "utf8");
  assert.equal(source.includes("fetch("), false);
  assert.equal(source.includes("visibilityProviderChat"), false);
  assert.match(source, /visibility_legacy_closed/);
  assert.match(scan, /scanStore/);
  assert.equal(tool.includes("openProviderScanBudget"), false);
});

test("every outbound attempt is charged before the network, including retries", async () => {
  const previous = snapshotEnv();
  const events = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => {
    events.push("fetch");
    const body = JSON.parse(opts.body);
    assert.equal(body.model, "openai/gpt-4o-mini");
    return jsonResponse("answer");
  };
  Object.assign(process.env, enabled);
  const db = memoryDb();
  try {
    const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    const answer = await providerBudgetStorage.run(opened.state, () => aicreditsChat("openai/gpt-4o-mini", [
      { role: "user", content: "best snacks" },
    ]));
    assert.equal(answer, "answer");
    assert.deepEqual(events, ["fetch"]);
    assert.equal(db.scans.get(opened.state.scanId).spentCalls, 1);

    events.length = 0;
    process.env.AI_PROVIDER_MAX_RETRIES = "1";
    const retryDb = memoryDb();
    const retryOpened = await openProviderScanBudget(retryDb, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    let fetches = 0;
    globalThis.fetch = async () => {
      fetches += 1;
      events.push("fetch");
      return { ok: false, status: 503, text: async () => "unavailable" };
    };
    const error = await providerBudgetStorage.run(retryOpened.state, () => aicreditsChat("openai/gpt-4o-mini", [])).catch((caught) => caught);
    assert.equal(error.status, 503);
    assert.equal(fetches, 2);
    assert.equal(retryDb.scans.get(retryOpened.state.scanId).spentCalls, 2);
  } finally {
    globalThis.fetch = original;
    restoreSnapshot(previous);
  }
});

test("Gemini charges each attempt and does not retry an incomplete answer", async () => {
  const previous = snapshotEnv();
  const originalClient = geminiProvider.createClient;
  Object.assign(process.env, enabled, { AI_PROVIDER_MAX_RETRIES: "1" });
  let calls = 0;
  geminiProvider.createClient = () => ({
    models: {
      generateContent: async (request) => {
        calls += 1;
        assert.equal(request.model, "gemini-3.6-flash");
        assert.equal(request.config.temperature, 0.3);
        assert.equal(request.config.thinkingConfig.thinkingLevel, "MINIMAL");
        assert.equal(request.config.maxOutputTokens, 1024);
        assert.equal(request.config.httpOptions.retryOptions.attempts, 1);
        return { text: "", candidates: [{ finishReason: "MAX_TOKENS" }] };
      },
    },
  });
  const db = memoryDb();
  try {
    const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    const error = await providerBudgetStorage.run(opened.state, () => geminiProvider.runBuyerQuery({
      buyerQuestion: "best snacks",
      brandName: "Acme",
      websiteUrl: "https://acme.com",
    })).catch((caught) => caught);
    assert.match(error?.error || error?.message || "", /gemini_incomplete:MAX_TOKENS/);
    assert.equal(calls, 1);
    assert.equal(db.scans.get(opened.state.scanId).spentCalls, 1);
  } finally {
    geminiProvider.createClient = originalClient;
    restoreSnapshot(previous);
  }
});

test("an unknown Gemini model fails closed and 3.8 omits temperature", async () => {
  const previous = snapshotEnv();
  const originalClient = geminiProvider.createClient;
  let calls = 0;
  geminiProvider.createClient = () => {
    calls += 1;
    return { models: { generateContent: async () => ({}) } };
  };
  try {
    Object.assign(process.env, enabled);
    process.env.GEMINI_MODEL = "gemini-2.0-flash";
    assert.equal(resolveGeminiModel(), null);
    const blocked = await geminiProvider.runBuyerQuery({ buyerQuestion: "best snacks" });
    assert.match(blocked.error, /not configured/);
    assert.equal(calls, 0);
    process.env.GEMINI_MODEL = "gemini-3.8-flash";
    const opened = await openProviderScanBudget(memoryDb(), readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    geminiProvider.createClient = () => ({
      models: {
        generateContent: async (request) => {
          calls += 1;
          assert.equal(request.model, "gemini-3.8-flash");
          assert.equal(request.config.temperature, undefined);
          assert.equal(request.config.thinkingConfig.thinkingLevel, "LOW");
          assert.equal(request.config.httpOptions.retryOptions.attempts, 1);
          return { text: "Acme is one option.", candidates: [{ finishReason: "STOP" }] };
        },
      },
    });
    const result = await providerBudgetStorage.run(opened.state, () => geminiProvider.runBuyerQuery({
      buyerQuestion: "best snacks",
      brandName: "Acme",
      websiteUrl: "https://acme.example",
    }));
    assert.equal(result.model, "gemini-3.8-flash");
    assert.equal(calls, 1);
  } finally {
    geminiProvider.createClient = originalClient;
    restoreSnapshot(previous);
  }
});

test("a database authorization failure and the kill switch send no provider request", async () => {
  const previous = snapshotEnv();
  const original = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("network must not be called");
  };
  Object.assign(process.env, enabled);
  const broken = { $transaction: async () => { throw new Error("connection lost"); } };
  try {
    const opened = await openProviderScanBudget(broken, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    assert.equal(opened.reason, "provider_budget_unverified");
    const missing = await providerBudgetStorage.run({
      scanId: "missing",
      day: "2026-11-29",
      config: readProviderBudgetConfig(),
      db: broken,
    }, () => visibilityProviderChat("openai/gpt-4o-mini", [{ role: "user", content: "hello" }])).catch((error) => error);
    assert.equal(missing.code, "provider_budget_unverified");
    process.env.AI_PROVIDER_KILL_SWITCH = "on";
    const killed = await visibilityProviderChat("perplexity/sonar", [{ role: "user", content: "hello" }], { web: true }).catch((error) => error);
    assert.equal(killed.code, "ai_provider_kill_switch");
    const gemini = await geminiProvider.runBuyerQuery({ buyerQuestion: "best snacks" }).catch((error) => error);
    assert.equal(gemini.code, "ai_provider_kill_switch");
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = original;
    restoreSnapshot(previous);
  }
});

test("the daily ceiling holds across separate scans and concurrent scans", async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, enabled, {
    AI_PROVIDER_MAX_CALLS_PER_SCAN: "4",
    AI_PROVIDER_ESTIMATED_CENTS_PER_CALL: "5",
    AI_PROVIDER_MAX_CENTS_PER_SCAN: "100",
    AI_PROVIDER_MAX_CENTS_PER_DAY: "10",
  });
  try {
    const db = memoryDb();
    const now = new Date("2026-11-29T00:00:00.000Z");
    const first = await openProviderScanBudget(db, readProviderBudgetConfig(), now);
    const { chargeProviderAttempt } = await import("../provider-budget.js");
    assert.equal((await chargeProviderAttempt(db, first.state)).ok, true);
    assert.equal((await chargeProviderAttempt(db, first.state)).ok, true);
    const second = await openProviderScanBudget(db, readProviderBudgetConfig(), now);
    const blocked = await chargeProviderAttempt(db, second.state);
    assert.equal(blocked.reason, "daily_budget_exceeded");
    assert.equal(db.days.get("2026-11-29").spentCents, 10);

    const shared = memoryDb();
    process.env.AI_PROVIDER_MAX_CENTS_PER_DAY = "5";
    const left = await openProviderScanBudget(shared, readProviderBudgetConfig(), now);
    const right = await openProviderScanBudget(shared, readProviderBudgetConfig(), now);
    const [one, two] = await Promise.all([
      chargeProviderAttempt(shared, left.state),
      chargeProviderAttempt(shared, right.state),
    ]);
    assert.equal([one.ok, two.ok].filter(Boolean).length, 1);
    assert.equal(shared.days.get("2026-11-29").spentCents, 5);
  } finally {
    restoreSnapshot(previous);
  }
});

test("a budget failure stops the next buyer question", async () => {
  const previous = snapshotEnv();
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    seen.push(body.messages.at(-1).content);
    return jsonResponse("Acme is a good choice");
  };
  const originalClient = geminiProvider.createClient;
  geminiProvider.createClient = () => ({
    models: {
      generateContent: async (request) => {
        seen.push(request.contents);
        return { text: "Acme is a good choice", candidates: [{ finishReason: "STOP" }] };
      },
    },
  });
  Object.assign(process.env, enabled, {
    AI_PROVIDER_MAX_CALLS_PER_SCAN: "1",
    AI_PROVIDER_MAX_CENTS_PER_SCAN: "5",
    AI_PROVIDER_MAX_CENTS_PER_DAY: "500",
  });
  const db = memoryDb();
  try {
    const opened = await openProviderScanBudget(db, readProviderBudgetConfig(), new Date("2026-11-29T00:00:00.000Z"));
    const error = await providerBudgetStorage.run(opened.state, () => runMultiAiAudit({
      brandName: "Acme",
      websiteUrl: "https://acme.com",
      domain: "acme.com",
      questions: ["first question", "second question"],
    })).catch((caught) => caught);
    assert.equal(error.code, "scan_budget_exceeded");
    assert.equal(seen.some((item) => String(item).includes("second question")), false);
  } finally {
    globalThis.fetch = original;
    geminiProvider.createClient = originalClient;
    restoreSnapshot(previous);
  }
});

test("legacy visibility cannot bypass the budget and releases the reservation", async () => {
  const previous = snapshotEnv();
  const original = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("network must not be called");
  };
  Object.assign(process.env, enabled, { AI_PROVIDER_KILL_SWITCH: "1" });
  const events = [];
  try {
    const response = await handleVisibilityRequest({
      gate: proGate(),
      body: { url: "acme.com" },
      deps: {
        chat: visibilityProviderChat,
        configured: true,
        fetchPage: async () => ({ ok: false }),
        rateLimited: () => false,
        usageSessionFactory: () => ({
          reserve: async () => { events.push("reserve"); return { ok: true, reserved: 10 }; },
          release: async () => { events.push("release"); return true; },
          commit: async () => { events.push("commit"); return true; },
        }),
      },
    });
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.code, "visibility_legacy_closed");
    assert.equal(body.billingStatus, "not_reserved");
    assert.deepEqual(events, []);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = original;
    restoreSnapshot(previous);
  }
});

test("V2 and MCP open one budget and keep workspace isolation", async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, enabled);
  const reserved = [];
  const persisted = [];
  let opens = 0;
  const openProviderScanBudgetMock = async () => {
    opens += 1;
    return {
      ok: true,
      enabled: true,
      state: {
        scanId: `scan-${opens}`,
        day: "2026-11-29",
        config: readProviderBudgetConfig(),
        db: { $transaction: async () => ({ ok: true }) },
      },
    };
  };
  const deps = {
    openProviderScanBudget: openProviderScanBudgetMock,
    siteSignals: async () => ({ ok: false }),
    runAllProviders: async () => {
      assert.equal(providerBudgetStorage.getStore()?.scanId, `scan-${opens}`);
      const error = new Error("scan_budget_exceeded");
      error.code = "scan_budget_exceeded";
      throw error;
    },
    reserveVisibilityOperation: async (prisma, args) => {
      reserved.push(args.workspaceId);
      prisma.operations = prisma.operations || [];
      prisma.operations.push({
        id: args.operationId,
        workspaceId: args.workspaceId,
        purpose: "visibility",
        status: "reserved",
        reservedAiTests: args.aiTests,
        requestFingerprint: args.requestFingerprint,
        providerStartedAt: null,
        auditId: null,
      });
      prisma.visibilityUsageOperation = {
        findUnique: async ({ where }) => prisma.operations.find((row) => row.id === where.id) || null,
        updateMany: async ({ where, data }) => {
          const row = prisma.operations.find((item) => item.id === where.id);
          if (!row || (where.providerStartedAt === null && row.providerStartedAt)) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      };
      return { status: "reserved" };
    },
    persistCompletedAudit: async () => {
      persisted.push("saved");
    },
  };
  try {
    const plan = proGate().entitlements;
    const first = await runVisibilityAuditV2(v2Input("ws-a", plan), deps);
    assert.equal(first.ok, false);
    assert.equal(first.body.error, "scan_budget_exceeded");
    assert.equal(first.body.billingStatus, "under_review");
    assert.deepEqual(persisted, []);

    const tool = await runVisibilityAuditTool(mcpContext("ws-b", plan, deps), {
      url: "https://beta.example",
      brand: "Beta",
      question: "best snacks",
      idempotencyKey: "provider-budget-key-ws-b1",
    });
    const parsed = JSON.parse(tool.content[0].text);
    assert.equal(parsed.error, "scan_budget_exceeded");
    assert.equal(opens, 2);
    assert.deepEqual(reserved, ["ws-a", "ws-b"]);
  } finally {
    restoreSnapshot(previous);
  }
});

function allocationPrisma(workspaceId) {
  const prisma = {
    async $transaction(fn) {
      const inner = {
        $queryRaw: prisma.$queryRaw,
        $executeRaw: prisma.$executeRaw,
        visibilityUsageOperation: prisma.visibilityUsageOperation,
        website: prisma.website,
        operations: prisma.operations,
      };
      return fn(inner);
    },
    $queryRaw: async (strings, ...values) => {
      const sql = Array.isArray(strings) ? strings.join(" ") : "";
      if (sql.includes("WebsiteCapacityReservation")) return [];
      if (sql.includes("Workspace")) return [{ id: values[0] || workspaceId }];
      if (sql.includes("count")) return [{ count: 0 }];
      if (sql.includes("Website")) return [{ id: "existing", workspaceId: values[0] || workspaceId, domain: values[1] || "acme.com" }];
      return [];
    },
    website: { findUnique: async () => ({ id: "existing" }) },
  };
  return prisma;
}

function v2Input(workspaceId, plan) {
  return {
    url: "https://acme.com",
    brand: "Acme",
    question: "best snacks",
    idempotencyKey: `provider-budget-key-${workspaceId}`,
    entitlements: plan,
    usage: { aiTests: 0, aiTestsEffective: 0, audits: 0, monitoringRuns: 0 },
    workspace: { id: workspaceId, clerkUserId: `clerk-${workspaceId}` },
    prisma: allocationPrisma(workspaceId),
    clerkUserId: `clerk-${workspaceId}`,
  };
}

function mcpContext(workspaceId, plan, visibilityAudit) {
  const db = allocationPrisma(workspaceId);
  db.mcpRateBucket = { upsert: async () => ({ count: 1 }) };
  return {
    workspace: { id: workspaceId, clerkUserId: `clerk-${workspaceId}`, email: null },
    db,
    entitlements: plan,
    billing: { usage: { aiTests: 0, aiTestsEffective: 0, audits: 0, monitoringRuns: 0 } },
    visibilityAudit,
  };
}

function proGate() {
  return {
    ok: true,
    userId: "user_pro",
    prisma: {},
    workspace: { id: "ws_1" },
    usage: { aiTests: 0, aiTestsEffective: 0, audits: 0, monitoringRuns: 0 },
    entitlements: getEntitlements({
      plan: "pro",
      status: "active",
      provider: "paddle",
      providerSubscriptionId: "sub_paddle_1",
      currentPeriodEnd: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
    }),
  };
}

function jsonResponse(content) {
  return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
}

function memoryDb() {
  const days = new Map();
  const scans = new Map();
  let tail = Promise.resolve();
  const tx = {
    async $executeRaw(strings, ...values) {
      const text = String.raw({ raw: strings }).replace(/\s+/g, " ").trim();
      if (text.startsWith('INSERT INTO "AiProviderSpendDay"')) {
        const [day, maxCents, centsPerCall] = values;
        if (!days.has(day)) days.set(day, { day, spentCalls: 0, spentCents: 0, maxCents, centsPerCall });
        return 1;
      }
      if (text.startsWith('INSERT INTO "AiProviderScanBudget"')) {
        const [id, day, maxCalls, maxCents, centsPerCall] = values;
        scans.set(id, { id, day, spentCalls: 0, spentCents: 0, maxCalls, maxCents, centsPerCall });
        return 1;
      }
      if (text.startsWith('UPDATE "AiProviderScanBudget"')) {
        const [spentCalls, spentCents, id] = values;
        Object.assign(scans.get(id), { spentCalls, spentCents });
        return 1;
      }
      if (text.startsWith('UPDATE "AiProviderSpendDay"')) {
        const [spentCalls, spentCents, day] = values;
        Object.assign(days.get(day), { spentCalls, spentCents });
        return 1;
      }
      throw new Error(`unexpected execute: ${text}`);
    },
    async $queryRaw(strings, ...values) {
      const text = String.raw({ raw: strings }).replace(/\s+/g, " ").trim();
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
    AICREDITS_BASE_URL: process.env.AICREDITS_BASE_URL,
    AICREDITS_API_KEY: process.env.AICREDITS_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  };
}

function restoreSnapshot(snapshot) {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test("Gemini distinguishes transient outages from aborts without extra attempts", async () => {
  const previous = snapshotEnv();
  const original = geminiProvider.createClient;
  Object.assign(process.env, enabled, { AI_PROVIDER_MAX_RETRIES: "0" });
  try {
    for (const [err, expected] of [
      [Object.assign(new Error("busy"), { status: 503 }), "gemini_unavailable:503"],
      [new Error('{"error":{"code":503}}'), "gemini_unavailable:503"],
      [new DOMException("This operation was aborted", "AbortError"), "gemini_timeout"],
    ]) {
      const db = memoryDb();
      geminiProvider.createClient = () => ({ models: { generateContent: async () => { throw err; } } });
      const opened = await openProviderScanBudget(db, readProviderBudgetConfig());
      const result = await providerBudgetStorage.run(opened.state, () => geminiProvider.runBuyerQuery({ buyerQuestion: "test" }));
      assert.equal(result.error, expected);
      assert.equal(db.scans.get(opened.state.scanId).spentCalls, 1);
    }
  } finally {
    geminiProvider.createClient = original;
    restoreSnapshot(previous);
  }
});

test("automatic discovery drops target aliases and duplicates and fills gaps without another call", () => {
  const input = { brand: "CartRenew", domain: "www.cart-renew.com", category: "cart recovery tools" };
  const questions = selectDiscoveryQueries(["Cart Renew?", "CART-RENEW.com?", "Compare tools?", "compare tools!", null, {}], input);
  assert.equal(questions.length, 5);
  assert.equal(questions[0], "Compare tools?");
  assert.ok(questions.slice(1).every(q => q.includes(input.category)));
  const fallback = selectDiscoveryQueries(null, { ...input, brand: "Other", category: "CartRenew" });
  assert.equal(fallback.length, 5);
  assert.ok(fallback.every(q => !/cartrenew/i.test(q)));
});

test("short names match whole words and country suffixes do not exclude comparisons", () => {
  const result = selectDiscoveryQueries(["Compare recovery tools?", "Is AI good?", "Try acme.co.uk?"], {
    brand: "AI", domain: "shop.acme.co.uk", category: "hair care products",
  });
  assert.equal(result[0], "Compare recovery tools?");
  assert.equal(result.length, 5);
  assert.ok(result.slice(1).every(q => q.includes("hair care products")));
});

test("Gemini cooldown is bounded, resets on success and ignores permanent errors", async () => {
  const { nextGeminiDelay } = await import("../audit.js");
  let delay = 0;
  for (const expected of [1000, 2000, 4000, 4000]) {
    delay = nextGeminiDelay("gemini_unavailable:503", delay);
    assert.equal(delay, expected);
  }
  assert.equal(nextGeminiDelay(null, delay), 0);
  assert.equal(nextGeminiDelay("gemini_timeout", 0), 1000);
  assert.equal(nextGeminiDelay("gemini_blocked:SAFETY", delay), 0);
});

test("a Gemini 503 delays only its next question without repeating calls", async t => {
  const { PROVIDERS } = await import("../run-provider.js");
  const events = [];
  for (const [provider, client] of Object.entries(PROVIDERS)) {
    t.mock.method(client, "runBuyerQuery", async ({ buyerQuestion }) => {
      events.push(provider + buyerQuestion);
      return { provider, error: provider === "gemini" && buyerQuestion === "1" ? "gemini_unavailable:503" : null };
    });
  }
  t.mock.method(globalThis, "setTimeout", (resolve, ms) => {
    events.push("wait" + ms);
    queueMicrotask(resolve);
  });
  await runMultiAiAudit({ questions: ["1", "2", "3"] });
  assert.deepEqual(events, [
    "openai1", "perplexity1", "gemini1",
    "openai2", "perplexity2", "wait1000", "gemini2",
    "openai3", "perplexity3", "gemini3",
  ]);
});
