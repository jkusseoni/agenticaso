import assert from "node:assert/strict";
import test from "node:test";
import { getEntitlements } from "../../billing/entitlements.js";
import { validateStoreUrl } from "../../ai/audit.js";
import { POST as visibilityPost, visibilityV2Deps } from "../../../app/api/visibility/v2/route.js";
import { GET as listAudits, auditListDeps } from "../../../app/api/audits/route.js";
import { GET as readAudit, auditDetailDeps } from "../../../app/api/audits/[id]/route.js";
import { GET as listAlerts, PATCH as markAlerts, alertRouteDeps } from "../../../app/api/alerts/route.js";

const workspace = {
  id: "ws-owner",
  clerkUserId: "user-owner",
  subscription: null,
  _count: { websites: 1 },
};

function visibilityRequest(body) {
  return new Request("https://agenticaso.test/api/visibility/v2", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function installVisibilityDeps({ subscription = { plan: "pro", provider: "paddle", providerSubscriptionId: "sub_route", status: "active", currentPeriodEnd: new Date("2099-01-01") }, userId = "user-owner", rate = { ok: true }, result } = {}) {
  const seen = [];
  const previous = { ...visibilityV2Deps };
  Object.assign(visibilityV2Deps, {
    auth: async () => ({ userId }),
    clerkClient: async () => ({
      users: { getUser: async (id) => ({ id, primaryEmailAddress: { emailAddress: "owner@example.com" } }) },
    }),
    isDatabaseConfigured: () => true,
    getPrisma: () => ({ workspace: { findUnique: async () => ({ ...workspace, subscription }) } }),
    getOrCreateWorkspace: async (_db, input) => ({ id: workspace.id, clerkUserId: input.clerkUserId }),
    loadBillingContext: async () => ({
      entitlements: { isPaid: true, planId: "pro", entitlements: { aiTestsPerMonth: 100 } },
      usage: { aiTests: 0, audits: 0, monitoringRuns: 0 },
    }),
    getEntitlements,
    consumeHashedRateLimit: async () => rate,
    validateStoreUrl,
    runVisibilityAuditV2: async (input) => {
      seen.push(input);
      return result(input);
    },
  });
  return {
    seen,
    restore() {
      Object.assign(visibilityV2Deps, previous);
    },
  };
}

test("the exported visibility POST rejects a signed-out caller", async () => {
  const installed = installVisibilityDeps({ userId: null, result: () => { throw new Error("provider ran"); } });
  try {
    const response = await visibilityPost(visibilityRequest({ url: "https://example.com", idempotencyKey: "visibility-key-0001" }));
    assert.equal(response.status, 401);
    assert.equal(installed.seen.length, 0);
  } finally {
    installed.restore();
  }
});

test("the exported visibility POST uses the server workspace and the original key", async () => {
  const installed = installVisibilityDeps({
    result: () => ({ ok: true, payload: { usage: { billingStatus: "confirmed" } } }),
  });
  try {
    const response = await visibilityPost(visibilityRequest({
      url: "https://example.com",
      idempotencyKey: "visibility-key-0001",
      workspaceId: "ws-spoofed",
    }));
    assert.equal(response.status, 200);
    assert.equal(installed.seen[0].clerkUserId, "user-owner");
    assert.equal(installed.seen[0].workspace.id, "ws-owner");
    assert.equal(installed.seen[0].idempotencyKey, "visibility-key-0001");
    assert.equal(installed.seen[0].workspaceId, undefined);
  } finally {
    installed.restore();
  }
});

test("the exported visibility POST preserves replay, conflict, allowance, rate, provider, and billing outcomes", async () => {
  const cases = [
    [{ ok: true, payload: { persistence: { auditId: "audit-1" }, usage: { billingStatus: "confirmed" } } }, 200],
    [{ ok: false, status: 409, body: { code: "idempotency_conflict" } }, 409],
    [{ ok: false, status: 402, body: { code: "ENTITLEMENT_REQUIRED" } }, 402],
    [{ ok: false, status: 503, body: { error: "ai_execution_disabled" } }, 503],
    [{ ok: true, payload: { usage: { billingStatus: "unconfirmed", notice: "Do not start another check for this result." } } }, 200],
  ];
  for (const [result, status] of cases) {
    const installed = installVisibilityDeps({ result: () => result });
    try {
      const response = await visibilityPost(visibilityRequest({ url: "https://example.com", idempotencyKey: "visibility-key-0001" }));
      assert.equal(response.status, status);
      if (result.payload?.usage?.billingStatus === "unconfirmed") {
        const body = await response.json();
        assert.equal(body.usage.billingStatus, "unconfirmed");
        assert.match(body.usage.notice, /Do not start another check/);
      }
    } finally {
      installed.restore();
    }
  }
  const limited = installVisibilityDeps({ rate: { ok: false }, result: () => { throw new Error("provider ran"); } });
  try {
    const response = await visibilityPost(visibilityRequest({ url: "https://example.com", idempotencyKey: "visibility-key-0001" }));
    assert.equal(response.status, 429);
    assert.equal(limited.seen.length, 0);
  } finally {
    limited.restore();
  }
  const missing = installVisibilityDeps({ result: () => { throw new Error("provider ran"); } });
  try {
    const response = await visibilityPost(visibilityRequest({ url: "https://example.com" }));
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.code, "idempotency_key_required");
    assert.equal(missing.seen.length, 0);
  } finally {
    missing.restore();
  }
});

test("audit and alert route wrappers forward the Clerk gate and bounded parameters", async () => {
  const previousAudits = auditListDeps.requireClerkUser;
  const previousDetail = auditDetailDeps.requireClerkUser;
  const previousAlerts = alertRouteDeps.requireClerkUser;
  const queries = [];
  const gate = {
    ok: true,
    userId: "clerk-user-a",
    entitlements: getEntitlements(null),
    prisma: {
      audit: {
        async findMany(query) {
          queries.push(query);
          return [];
        },
        async findFirst() {
          const error = new Error("missing");
          error.code = "NOT_FOUND";
          throw error;
        },
      },
      alert: {
        async findMany(query) {
          queries.push(query);
          return [];
        },
        async updateMany(query) {
          queries.push(query);
          return { count: 1 };
        },
      },
      website: {
        async findFirst() {
          return { id: "site-1", workspace: { clerkUserId: "clerk-user-a" } };
        },
      },
    },
  };
  auditListDeps.requireClerkUser = async () => gate;
  auditDetailDeps.requireClerkUser = async () => ({ ok: false, response: Response.json({ error: "Please sign in." }, { status: 401 }) });
  alertRouteDeps.requireClerkUser = async () => gate;
  try {
    const listed = await listAudits(new Request("https://agenticaso.test/api/audits?limit=999&offset=-5&websiteId=site-1"));
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get("cache-control"), "private, no-store");
    assert.equal(queries[0].where.website.workspace.clerkUserId, "clerk-user-a");
    assert.equal(queries[0].take, 50);
    assert.equal(queries[0].skip, 0);
    const denied = await readAudit(new Request("https://agenticaso.test/api/audits/audit-1"), { params: Promise.resolve({ id: "audit-1" }) });
    assert.equal(denied.status, 401);
    const alerts = await listAlerts(new Request("https://agenticaso.test/api/alerts?limit=500&websiteId=site-1"));
    assert.equal(alerts.status, 200);
    assert.equal(queries.at(-1).take, 20);
    assert.equal(queries.at(-1).where.website.workspace.clerkUserId, "clerk-user-a");
    const marked = await markAlerts(new Request("https://agenticaso.test/api/alerts", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ websiteId: "site-1", alertId: "alert-1" }),
    }));
    const markedBody = await marked.json();
    assert.equal(marked.status, 200);
    assert.equal(markedBody.updated, 1);
    assert.equal(queries.at(-1).where.id, "alert-1");
    assert.equal(queries.at(-1).where.website.workspace.clerkUserId, "clerk-user-a");
  } finally {
    auditListDeps.requireClerkUser = previousAudits;
    auditDetailDeps.requireClerkUser = previousDetail;
    alertRouteDeps.requireClerkUser = previousAlerts;
  }
});

test("the audit list route uses the Clerk auth stub when no database is configured", async () => {
  const previous = process.env.DATABASE_URL;
  const direct = process.env.DIRECT_URL;
  delete process.env.DATABASE_URL;
  delete process.env.DIRECT_URL;
  globalThis.__rc1ClerkAuth = { userId: null };
  const previousGate = auditListDeps.requireClerkUser;
  auditListDeps.requireClerkUser = (await import("../../db/auth-gate.js")).requireClerkUser;
  try {
    const signedOut = await listAudits(new Request("https://agenticaso.test/api/audits"));
    assert.equal(signedOut.status, 401);
    globalThis.__rc1ClerkAuth = { userId: "clerk-user-a" };
    const signedIn = await listAudits(new Request("https://agenticaso.test/api/audits"));
    const body = await signedIn.json();
    assert.equal(signedIn.status, 503);
    assert.match(body.error, /temporarily unavailable/);
  } finally {
    auditListDeps.requireClerkUser = previousGate;
    globalThis.__rc1ClerkAuth = { userId: null };
    if (previous == null) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
    if (direct == null) delete process.env.DIRECT_URL;
    else process.env.DIRECT_URL = direct;
  }
});

test("the exported visibility POST surfaces under-review without reservation ids", async () => {
  const installed = installVisibilityDeps({
    result: () => ({
      ok: false,
      status: 409,
      body: {
        error: "visibility_under_review",
        code: "visibility_under_review",
        billingStatus: "under_review",
        notice: "This request is under review. Do not start another check for this result.",
      },
    }),
  });
  try {
    const response = await visibilityPost(visibilityRequest({ url: "https://example.com", idempotencyKey: "visibility-key-0001" }));
    const body = await response.json();
    assert.equal(response.status, 409);
    assert.equal(body.billingStatus, "under_review");
    assert.equal(body.reservationId, undefined);
    assert.equal(body.executionFence, undefined);
    assert.equal(JSON.stringify(body).includes("wcr_"), false);
  } finally {
    installed.restore();
  }
});

test("the exported technical report routes reject a signed-out caller and do not scan on read", async () => {
  const reports = await import("../../../app/api/technical-reports/route.js");
  const readRoute = await import("../../../app/api/technical-reports/[id]/route.js");
  let scans = 0;
  const previous = { ...reports.technicalReportDeps };
  const previousRead = { ...readRoute.technicalReportReadDeps };
  const signedOut = async () => ({ ok: false, response: Response.json({ error: "Sign in required." }, { status: 401 }) });
  reports.technicalReportDeps.requireClerkUser = signedOut;
  reports.technicalReportDeps.scanStore = async () => { scans += 1; return {}; };
  readRoute.technicalReportReadDeps.requireClerkUser = signedOut;
  try {
    const saved = await reports.POST(new Request("https://agenticaso.test/api/technical-reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com", idempotencyKey: "technical-key-0001" }),
    }));
    const listed = await reports.GET(new Request("https://agenticaso.test/api/technical-reports"));
    const read = await readRoute.GET(new Request("https://agenticaso.test/api/technical-reports/tr"), { params: Promise.resolve({ id: "tr" }) });
    assert.equal(saved.status, 401);
    assert.equal(listed.status, 401);
    assert.equal(read.status, 401);
    assert.equal(scans, 0);
  } finally {
    Object.assign(reports.technicalReportDeps, previous);
    Object.assign(readRoute.technicalReportReadDeps, previousRead);
  }
});

test("the exported visibility POST blocks a Free workspace despite client paid flags", async () => {
  const installed = installVisibilityDeps({ subscription: null });
  try {
    const response = await visibilityPost(visibilityRequest({
      url: "https://example.com", idempotencyKey: "visibility-key-0001", isPaid: true, plan: "pro",
    }));
    assert.equal(response.status, 402);
    assert.equal((await response.json()).billingStatus, "not_reserved");
    assert.equal(installed.seen.length, 0);
  } finally {
    installed.restore();
  }
});

test("free launch rejects a Pro checkout before reading the request or starting payment", async () => {
  const { POST } = await import("../../../app/api/billing/checkout/route.js");
  const request = new Request("https://agenticaso.com/api/billing/checkout", {
    method: "POST", headers: { Origin: "https://agenticaso.com" }, body: JSON.stringify({ plan: "pro" }),
  });
  const response = await POST(request);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).code, "CHECKOUT_PAUSED");
  assert.equal(request.bodyUsed, false);
});
