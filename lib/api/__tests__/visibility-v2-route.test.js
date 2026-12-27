import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateStoreUrl } from "../../ai/audit.js";
import { handleVisibilityV2Post } from "../../visibility/v2-http.js";

const workspace = {
  id: "ws-owner",
  clerkUserId: "user-owner",
  subscription: { plan: "pro", status: "active", provider: "paddle", providerSubscriptionId: "sub", currentPeriodEnd: new Date("2099-01-01") },
  _count: { websites: 1 },
};

function request(body) {
  return new Request("https://agenticaso.test/api/visibility/v2", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function deps({ userId = "user-owner", rate = { ok: true }, result } = {}) {
  const seen = [];
  return {
    seen,
    auth: async () => ({ userId }),
    clerkClient: async () => ({
      users: { getUser: async (id) => ({ id, primaryEmailAddress: { emailAddress: "owner@example.com" } }) },
    }),
    isDatabaseConfigured: () => true,
    getPrisma: () => ({
      workspace: { findUnique: async () => workspace },
    }),
    getOrCreateWorkspace: async (_db, input) => ({ id: workspace.id, clerkUserId: input.clerkUserId }),
    loadBillingContext: async () => ({
      entitlements: { isPaid: true, planId: "pro", entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 5 } },
      usage: { aiTests: 0, audits: 0, monitoringRuns: 0 },
    }),
    consumeHashedRateLimit: async () => rate,
    validateStoreUrl,
    runVisibilityAuditV2: async (input) => {
      seen.push(input);
      return result(input);
    },
  };
}

test("the route exports POST through the tested handler and live Clerk deps", () => {
  const source = readFileSync("app/api/visibility/v2/route.js", "utf8");
  assert.match(source, /export async function POST/);
  assert.match(source, /return handleVisibilityV2Post\(req, visibilityV2Deps\)/);
  assert.match(source, /auth,/);
  assert.match(source, /clerkClient,/);
  const handler = readFileSync("lib/visibility/v2-http.js", "utf8");
  assert.match(handler, /idempotencyKey,/);
  assert.match(handler, /deps\.auth\(\)/);
});

test("an unauthenticated visibility request is rejected", async () => {
  const response = await handleVisibilityV2Post(request({ url: "https://example.com", idempotencyKey: "visibility-key-0001" }), deps({ userId: null }));
  assert.equal(response.status, 401);
});

test("the authenticated workspace and original key are forwarded", async () => {
  const used = deps({
    result: () => ({ ok: true, payload: { persistence: { saved: true }, usage: { billingStatus: "confirmed", aiTestsCharged: 1 } } }),
  });
  const response = await handleVisibilityV2Post(request({
    url: "https://example.com",
    idempotencyKey: "visibility-key-0001",
    workspaceId: "ws-other",
  }), used);
  assert.equal(response.status, 200);
  assert.equal(used.seen[0].clerkUserId, "user-owner");
  assert.equal(used.seen[0].workspace.id, "ws-owner");
  assert.equal(used.seen[0].idempotencyKey, "visibility-key-0001");
  assert.equal(used.seen[0].workspaceId, undefined);
});

test("replay, conflict, allowance, rate limit, invalid input, and provider responses stay intact", async () => {
  const cases = [
    [{ ok: true, payload: { persistence: { saved: true, auditId: "audit-1" }, usage: { billingStatus: "confirmed" } } }, 200],
    [{ ok: false, status: 409, body: { code: "idempotency_conflict", error: "conflict" } }, 409],
    [{ ok: false, status: 402, body: { error: "Upgrade required.", code: "ENTITLEMENT_REQUIRED" } }, 402],
    [{ ok: false, status: 503, body: { error: "ai_execution_disabled" } }, 503],
    [{ ok: true, payload: { persistence: { saved: false, error: "persist_unconfirmed" }, usage: { billingStatus: "unconfirmed", notice: "Do not start another check for this result." } } }, 200],
  ];
  for (const [result, status] of cases) {
    const response = await handleVisibilityV2Post(
      request({ url: "https://example.com", idempotencyKey: "visibility-key-0001" }),
      deps({ result: () => result }),
    );
    assert.equal(response.status, status);
    if (result.payload?.usage?.billingStatus === "unconfirmed") {
      const body = await response.json();
      assert.equal(body.usage.billingStatus, "unconfirmed");
      assert.match(body.usage.notice, /Do not start another check/);
    }
  }
  const limited = await handleVisibilityV2Post(
    request({ url: "https://example.com", idempotencyKey: "visibility-key-0001" }),
    deps({ rate: { ok: false, unavailable: false } }),
  );
  assert.equal(limited.status, 429);
  const invalid = await handleVisibilityV2Post(
    request({ url: "not a url", idempotencyKey: "visibility-key-0001" }),
    deps(),
  );
  assert.equal(invalid.status, 422);
  const missingKey = await handleVisibilityV2Post(
    request({ url: "https://example.com" }),
    deps({ result: () => { throw new Error("provider ran"); } }),
  );
  assert.equal(missingKey.status, 400);
  const missingBody = await missingKey.json();
  assert.equal(missingBody.code, "idempotency_key_required");
});

test("Free and expired subscriptions cannot spoof Pro or start billing", async () => {
  for (const subscription of [null, { ...workspace.subscription, currentPeriodEnd: new Date(0) }]) {
    const d = deps();
    d.getPrisma = () => ({ workspace: { findUnique: async () => ({ ...workspace, subscription }) } });
    d.loadBillingContext = () => { throw new Error("unexpected usage access"); };
    const response = await handleVisibilityV2Post(request({
      url: "https://example.com", idempotencyKey: "visibility-key-0001", plan: "pro", isPaid: true,
    }), d);
    assert.equal(response.status, 402);
    assert.equal((await response.json()).billingStatus, "not_reserved");
    assert.equal(d.seen.length, 0);
  }
});

test("a lost response recovers a committed audit without another execution", async () => {
  const { resolveVisibilityResponse } = await import("../../billing/visibility-attempt.js");
  const { visibilityOperationId, visibilityRequestFingerprint } = await import("../../billing/visibility-durable.js");
  const url = "https://cartrenew.com";
  const idempotencyKey = "visibility-recovery-0001";
  const d = deps();
  const db = d.getPrisma();
  d.getPrisma = () => db;
  const operation = {
    workspaceId: workspace.id, purpose: "visibility", status: "reserved",
    requestFingerprint: visibilityRequestFingerprint({ url: validateStoreUrl(url).href }),
    auditId: "audit1", actualAiTests: 10, reservedAiTests: 17,
  };
  db.visibilityUsageOperation = { findUnique: async ({ where }) => {
    assert.equal(where.id, visibilityOperationId(workspace.id, idempotencyKey));
    return operation;
  } };
  let submits = 0;
  let checks = 0;
  const result = await resolveVisibilityResponse(async () => {
    submits++;
    return new Response("timeout", { status: 504 });
  }, { url, idempotencyKey }, {
    wait: async () => {},
    lookup: async (_, options) => {
      const body = JSON.parse(options.body);
      assert.deepEqual(body, { statusUrl: url, idempotencyKey });
      if (++checks === 2) operation.status = "committed";
      return handleVisibilityV2Post(request(body), d);
    },
  });
  assert.equal(result.body.persistence.auditId, "audit1");
  assert.equal(result.body.usage.aiTestsCharged, 10);
  assert.equal(submits, 1);
  assert.equal(checks, 2);
  for (const override of [{workspaceId:"other"}, {purpose:"monitoring"}, {requestFingerprint:"wrong"}, {actualAiTests:null}, {auditId:null}]) {
    db.visibilityUsageOperation.findUnique = async () => ({ ...operation, ...override });
    const res = await handleVisibilityV2Post(request({statusUrl:url,idempotencyKey}), d);
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), {billingStatus:"unconfirmed"});
  }
  assert.equal(d.seen.length, 0);
});
