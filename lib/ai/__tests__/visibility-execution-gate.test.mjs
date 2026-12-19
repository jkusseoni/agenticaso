import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runVisibilityAuditV2 } from "../visibility-v2.js";
import { handleVisibilityV2Post } from "../../visibility/v2-http.js";
import { runVisibilityAuditTool } from "../../mcp/tools/run-visibility-audit.js";
import { attachVisibilityLedger, visibilityLedgerDeps } from "../../testing/visibility-ledger-fake.js";
import { mockedProviderScanBudget, withMockedProviderExecution } from "../../testing/mocked-provider-execution.js";
import {
  visibilityOperationId,
  visibilityRequestFingerprint,
} from "../../billing/visibility-durable.js";
import { validateStoreUrl } from "../audit.js";
import { getEntitlements } from "../../billing/entitlements.js";
import { PLAN_IDS } from "../../billing/plans.js";

const KEY = "visibility-exec-gate-key1";
const SOURCE = readFileSync(new URL("../visibility-v2.js", import.meta.url), "utf8");
const HTTP_SOURCE = readFileSync(new URL("../../visibility/v2-http.js", import.meta.url), "utf8");
const MCP_SOURCE = readFileSync(new URL("../../mcp/tools/run-visibility-audit.js", import.meta.url), "utf8");
const MONITOR_SOURCE = readFileSync(new URL("../../monitoring/run.js", import.meta.url), "utf8");
const TECH_SOURCE = readFileSync(new URL("../../technical-report/report.js", import.meta.url), "utf8");
const SCAN_SOURCE = readFileSync(new URL("../../../app/api/scan/route.js", import.meta.url), "utf8");

function fingerprint() {
  const validated = validateStoreUrl("https://example.com");
  return visibilityRequestFingerprint({
    url: validated.href,
    brand: "Example",
    questions: ["best example tool"],
  });
}

function entitlements() {
  return {
    planId: PLAN_IDS.PRO,
    isPaid: true,
    entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 5 },
  };
}

function trackingDb() {
  const db = {
    state: {
      operations: [],
      reservations: [],
      usagePeriods: [],
      websites: [],
      subscriptions: [],
    },
  };
  attachVisibilityLedger(db);
  db.workspace = {
    findUnique: async ({ where }) => ({
      id: where.id || "ws-a",
      clerkUserId: "user-a",
      email: "a@example.com",
      subscription: { plan: PLAN_IDS.PRO, status: "active", provider: "paddle", providerSubscriptionId: "sub_test", currentPeriodEnd: new Date("2099-01-01") },
      _count: { websites: 0 },
    }),
  };
  db.usagePeriod.upsert = async () => {
    db.state.usagePeriodUpserts = (db.state.usagePeriodUpserts || 0) + 1;
    throw new Error("usage snapshot must not run");
  };
  return db;
}

function input(db, extra = {}) {
  return {
    url: "https://example.com",
    brand: "Example",
    question: "best example tool",
    idempotencyKey: KEY,
    clerkUserId: "user-a",
    workspace: { id: "ws-a", clerkUserId: "user-a" },
    entitlements: entitlements(),
    usage: { aiTests: 0, audits: 0, monitoringRuns: 0 },
    prisma: db,
    ...extra,
  };
}

function blockingDeps() {
  return {
    siteSignals: async () => {
      throw new Error("siteSignals must not run");
    },
    identifyBrand: async () => {
      throw new Error("identifyBrand must not run");
    },
    generateBuyerQueries: async () => {
      throw new Error("generateBuyerQueries must not run");
    },
    runAllProviders: async () => {
      throw new Error("providers must not run");
    },
    runMultiAiAudit: async () => {
      throw new Error("runMultiAiAudit must not run");
    },
  };
}

function restoreEnv(name, previous) {
  if (previous === undefined) delete process.env[name];
  else process.env[name] = previous;
}

async function withFlags(flags, run) {
  const names = Object.keys(flags);
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const [name, value] of Object.entries(flags)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    return await run();
  } finally {
    for (const name of names) restoreEnv(name, previous[name]);
  }
}

function assertUnadmitted(db, result, code) {
  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.equal(result.body.error, code);
  assert.equal(result.body.code, code);
  assert.equal(result.body.billingStatus, "not_reserved");
  assert.equal(db.state.operations.length, 0);
  assert.equal(db.state.reservations.length, 0);
  assert.equal(db.state.usagePeriods.length, 0);
  assert.equal(db.state.usagePeriodUpserts || 0, 0);
}

test("the execution gate sits after lookup and before usage snapshot or admission", () => {
  const lookup = SOURCE.indexOf("lookupPaidVisibility(");
  const gate = SOURCE.indexOf("if (!budgetConfig.enabled)");
  const snapshot = SOURCE.indexOf("getUsageSnapshot(");
  const admit = SOURCE.indexOf("beginPaidVisibility(");
  assert.ok(lookup > 0 && gate > lookup);
  assert.ok(snapshot > gate && admit > gate);
  assert.equal(HTTP_SOURCE.includes("readProviderBudgetConfig"), false);
  assert.match(MCP_SOURCE, /runVisibilityAuditV2\(/);
  assert.match(MONITOR_SOURCE, /failClaimed/);
  assert.match(MONITOR_SOURCE, /ai_execution_disabled/);
  assert.equal(TECH_SOURCE.includes("beginPaidVisibility"), false);
  assert.equal(SCAN_SOURCE.includes("beginPaidVisibility"), false);
  assert.match(SCAN_SOURCE, /scanStore/);
});

test("disabled execution rejects a new request before admission", async () => {
  const db = trackingDb();
  await withFlags({ AI_PROVIDER_EXECUTION: undefined, AI_PROVIDER_KILL_SWITCH: undefined }, async () => {
    const result = await runVisibilityAuditV2(input(db), blockingDeps());
    assertUnadmitted(db, result, "ai_execution_disabled");
  });
});

test("kill switch rejects a new request before admission", async () => {
  const db = trackingDb();
  await withFlags({
    AI_PROVIDER_EXECUTION: "enabled",
    AI_PROVIDER_KILL_SWITCH: "on",
  }, async () => {
    const result = await runVisibilityAuditV2(input(db), blockingDeps());
    assertUnadmitted(db, result, "ai_provider_kill_switch");
  });
});

test("invalid provider budget configuration stays fail-closed before admission", async () => {
  const db = trackingDb();
  await withFlags({
    AI_PROVIDER_EXECUTION: "enabled",
    AI_PROVIDER_KILL_SWITCH: undefined,
    AI_PROVIDER_MAX_CENTS_PER_DAY: "lots",
  }, async () => {
    const result = await runVisibilityAuditV2(input(db), blockingDeps());
    assert.equal(result.ok, false);
    assert.equal(result.status, 503);
    assert.equal(result.body.error, "provider_budget_unverified");
    assert.equal(result.body.billingStatus, undefined);
    assert.equal(db.state.operations.length, 0);
    assert.equal(db.state.reservations.length, 0);
    assert.equal(db.state.usagePeriodUpserts || 0, 0);
  });
});

test("a completed operation still replays while execution is disabled", async () => {
  const db = trackingDb();
  const operationId = visibilityOperationId("ws-a", KEY);
  db.state.operations.push({
    id: operationId,
    workspaceId: "ws-a",
    purpose: "visibility",
    status: "committed",
    reservedAiTests: 3,
    actualAiTests: 3,
    billableAiTests: 3,
    requestFingerprint: fingerprint(),
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    auditId: "audit-1",
    websiteId: "web-1",
  });
  await withFlags({ AI_PROVIDER_EXECUTION: undefined, AI_PROVIDER_KILL_SWITCH: undefined }, async () => {
    const result = await runVisibilityAuditV2(input(db), blockingDeps());
    assert.equal(result.ok, true);
    assert.equal(result.payload.usage.billingStatus, "confirmed");
    assert.equal(result.payload.usage.aiTestsCharged, 3);
    assert.equal(db.state.operations.length, 1);
    assert.equal(db.state.reservations.length, 0);
    assert.equal(db.state.usagePeriodUpserts || 0, 0);
  });
});

test("an already held operation replays under_review and is not rewritten", async () => {
  const db = trackingDb();
  const operationId = visibilityOperationId("ws-a", KEY);
  db.state.operations.push({
    id: operationId,
    workspaceId: "ws-a",
    purpose: "visibility",
    status: "reserved",
    reservedAiTests: 3,
    requestFingerprint: fingerprint(),
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    auditId: null,
    websiteId: null,
  });
  db.state.reservations.push({
    id: "wcr_held",
    workspaceId: "ws-a",
    domain: "example.com",
    purpose: "visibility",
    status: "held",
    visibilityOperationId: operationId,
    requestFingerprint: fingerprint(),
    websiteId: null,
    leaseExpiresAt: null,
  });
  await withFlags({ AI_PROVIDER_EXECUTION: undefined, AI_PROVIDER_KILL_SWITCH: undefined }, async () => {
    const result = await runVisibilityAuditV2(input(db), blockingDeps());
    assert.equal(result.ok, true);
    assert.equal(result.payload.usage.billingStatus, "under_review");
    assert.equal(db.state.operations[0].providerStartedAt != null, true);
    assert.equal(db.state.operations[0].status, "reserved");
    assert.equal(db.state.reservations[0].status, "held");
    assert.equal(db.state.usagePeriodUpserts || 0, 0);
  });
});

test("an admitted unstarted reservation is not held or labeled not_reserved", async () => {
  const db = trackingDb();
  const operationId = visibilityOperationId("ws-a", KEY);
  db.state.operations.push({
    id: operationId,
    workspaceId: "ws-a",
    purpose: "visibility",
    status: "reserved",
    reservedAiTests: 3,
    requestFingerprint: fingerprint(),
    providerStartedAt: null,
    auditId: null,
    websiteId: null,
  });
  db.state.reservations.push({
    id: "wcr_open",
    workspaceId: "ws-a",
    domain: "example.com",
    purpose: "visibility",
    status: "reserved",
    visibilityOperationId: operationId,
    requestFingerprint: fingerprint(),
    websiteId: null,
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  await withFlags({ AI_PROVIDER_EXECUTION: undefined, AI_PROVIDER_KILL_SWITCH: undefined }, async () => {
    const result = await runVisibilityAuditV2(input(db), blockingDeps());
    assert.equal(result.ok, false);
    assert.equal(result.status, 503);
    assert.equal(result.body.code, "ai_execution_disabled");
    assert.equal(result.body.billingStatus, "unconfirmed");
    assert.equal(db.state.operations[0].providerStartedAt, null);
    assert.equal(db.state.reservations[0].status, "reserved");
    assert.equal(db.state.usagePeriodUpserts || 0, 0);
  });
});

test("enabled execution with mocked providers still admits and persists", async () => {
  const db = trackingDb();
  db.usagePeriod.upsert = async ({ create }) => {
    const row = { ...create, id: create.id || "period-1", aiTests: 0, aiTestsReserved: 0, audits: 0, monitoringRuns: 0 };
    db.state.usagePeriods.push(row);
    return row;
  };
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("live provider fetch must not run");
  };
  try {
    await withMockedProviderExecution(async () => {
      const result = await runVisibilityAuditV2(input(db), {
        ...visibilityLedgerDeps(),
        openProviderScanBudget: async () => mockedProviderScanBudget(),
        siteSignals: async () => ({ ok: true, title: "T", desc: "D", h1: "H", bodyText: "body" }),
        getPreviousCompletedAudit: async () => null,
        reserveVisibilityOperation: async (prisma, args) => {
          prisma.state.operations.push({
            id: args.operationId,
            workspaceId: args.workspaceId,
            requestFingerprint: args.requestFingerprint,
            purpose: "visibility",
            status: "reserved",
            reservedAiTests: args.aiTests,
            providerStartedAt: null,
            auditId: null,
          });
          return { status: "reserved", created: true };
        },
        claimVisibilityProviderStart: async (prisma, args) => {
          const row = prisma.state.operations.find((item) => item.id === args.operationId);
          row.providerStartedAt = new Date();
          prisma.state.reservations.push({
            id: "wcr_mock",
            workspaceId: args.workspaceId,
            visibilityOperationId: args.operationId,
            purpose: "visibility",
            status: "held",
            requestFingerprint: args.requestFingerprint,
          });
          return { status: "authorized" };
        },
        runAllProviders: async () => [{
          provider: "openai", model: "mock", answer: "Example", brandMentioned: true, error: null,
        }, {
          provider: "perplexity", model: "mock", answer: "Example", brandMentioned: true, error: null,
        }, {
          provider: "gemini", model: "mock", answer: "Example", brandMentioned: true, error: null,
        }],
        persistCompletedAudit: async () => ({
          audit: { id: "audit-ok" },
          website: { id: "web-ok" },
          billableAiTests: 3,
        }),
      });
      assert.equal(result.ok, true);
      assert.equal(result.payload.usage.billingStatus, "confirmed");
      assert.equal(db.state.operations.length, 1);
      assert.equal(db.state.operations[0].providerStartedAt != null, true);
      assert.equal(db.state.reservations.length, 1);
      assert.equal(fetches, 0);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("HTTP status, error code, and billingStatus stay consistent", async () => {
  const db = trackingDb();
  const request = new Request("https://agenticaso.test/api/visibility/v2", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "https://example.com", brand: "Example", question: "best example tool", idempotencyKey: KEY }),
  });
  await withFlags({ AI_PROVIDER_EXECUTION: undefined, AI_PROVIDER_KILL_SWITCH: undefined }, async () => {
    const response = await handleVisibilityV2Post(request, {
      auth: async () => ({ userId: "user-a" }),
      clerkClient: async () => ({
        users: { getUser: async () => ({ primaryEmailAddress: { emailAddress: "a@example.com" } }) },
      }),
      isDatabaseConfigured: () => true,
      getPrisma: () => db,
      getOrCreateWorkspace: async () => ({ id: "ws-a", clerkUserId: "user-a" }),
      loadBillingContext: async () => ({
        entitlements: entitlements(),
        usage: { aiTests: 0, audits: 0, monitoringRuns: 0 },
      }),
      consumeHashedRateLimit: async () => ({ ok: true }),
      validateStoreUrl,
      runVisibilityAuditV2,
    });
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.code, "ai_execution_disabled");
    assert.equal(body.error, "ai_execution_disabled");
    assert.equal(body.billingStatus, "not_reserved");
    assert.equal(db.state.operations.length, 0);
    assert.equal(db.state.reservations.length, 0);
  });
});

test("MCP cannot bypass the execution gate", async () => {
  const db = trackingDb();
  db.mcpRateBucket = {
    upsert: async () => ({ count: 1 }),
  };
  await withFlags({ AI_PROVIDER_EXECUTION: undefined, AI_PROVIDER_KILL_SWITCH: undefined }, async () => {
    const tool = await runVisibilityAuditTool({
      workspace: { id: "ws-a", clerkUserId: "user-a" },
      db,
      entitlements: getEntitlements({
        plan: PLAN_IDS.PRO,
        status: "active",
        provider: "paddle",
        providerSubscriptionId: "sub_verified_test",
        currentPeriodEnd: new Date(Date.now() + 86400_000),
      }),
      visibilityAudit: blockingDeps(),
    }, {
      url: "https://example.com",
      brand: "Example",
      question: "best example tool",
      idempotencyKey: KEY,
    });
    assert.equal(tool.isError, true);
    const body = JSON.parse(tool.content[0].text);
    assert.equal(body.code, "ai_execution_disabled");
    assert.equal(body.error, "ai_execution_disabled");
    assert.equal(body.billingStatus, "not_reserved");
    assert.equal(db.state.operations.length, 0);
    assert.equal(db.state.reservations.length, 0);
  });
});

test("the mocked-provider helper restores every flag it changes", async () => {
  const previous = {
    AI_PROVIDER_EXECUTION: process.env.AI_PROVIDER_EXECUTION,
    AI_PROVIDER_KILL_SWITCH: process.env.AI_PROVIDER_KILL_SWITCH,
    RC1_FAKE_PROVIDER_ONLY: process.env.RC1_FAKE_PROVIDER_ONLY,
  };
  delete process.env.AI_PROVIDER_EXECUTION;
  process.env.AI_PROVIDER_KILL_SWITCH = "on";
  delete process.env.RC1_FAKE_PROVIDER_ONLY;
  try {
    await withMockedProviderExecution(async () => {
      assert.equal(process.env.AI_PROVIDER_EXECUTION, "enabled");
      assert.equal(process.env.RC1_FAKE_PROVIDER_ONLY, "1");
      assert.equal(process.env.AI_PROVIDER_KILL_SWITCH, undefined);
    });
    assert.equal(process.env.AI_PROVIDER_EXECUTION, undefined);
    assert.equal(process.env.AI_PROVIDER_KILL_SWITCH, "on");
    assert.equal(process.env.RC1_FAKE_PROVIDER_ONLY, undefined);
  } finally {
    restoreEnv("AI_PROVIDER_EXECUTION", previous.AI_PROVIDER_EXECUTION);
    restoreEnv("AI_PROVIDER_KILL_SWITCH", previous.AI_PROVIDER_KILL_SWITCH);
    restoreEnv("RC1_FAKE_PROVIDER_ONLY", previous.RC1_FAKE_PROVIDER_ONLY);
  }
});

test("the mocked-provider helper refuses production and Vercel environments", async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await assert.rejects(() => withMockedProviderExecution(async () => {}), /test-only/);
  } finally {
    restoreEnv("NODE_ENV", previous);
  }
});

test("generated audits reserve five questions plus two setup calls, even on Pro", async () => {
  await withMockedProviderExecution(async () => {
    for (const buyerQuestions of [5, 50]) {
      const db = trackingDb();
      const plan = entitlements();
      plan.entitlements.buyerQuestions = buyerQuestions;
      let reserved;
      await runVisibilityAuditV2(input(db, { entitlements: plan, question: "" }), {
        ...blockingDeps(), ...visibilityLedgerDeps(),
        reserveVisibilityOperation: async (_, args) => {
          reserved = args.aiTests;
          return { status: "limit_exceeded" };
        },
      });
      assert.equal(reserved, 17);
    }
  });
});

test("an oversized custom audit stops before a usage reservation", async () => {
  await withMockedProviderExecution(async () => {
    const db = trackingDb();
    const plan = entitlements();
    plan.entitlements.buyerQuestions = 50;
    const result = await runVisibilityAuditV2(input(db, {
      entitlements: plan, questions: Array.from({ length: 10 }, (_, i) => "question " + i),
    }), blockingDeps());
    assert.equal(result.status, 422);
    assert.equal(result.body.code, "audit_question_capacity");
    assert.equal(db.state.operations.length, 0);
  });
});
