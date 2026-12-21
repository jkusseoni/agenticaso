import assert from "node:assert/strict";
import test from "node:test";
import { getEntitlements } from "../../billing/entitlements.js";
import {
  compareCustomerAudits,
  createCustomerFixes,
  diagnoseCustomerAudit,
  exportCustomerAudit,
  listCustomerAlerts,
  listCustomerAudits,
  listCustomerFixes,
  markCustomerAlertsRead,
  readCustomerAudit,
} from "../customer-http.js";

function auditRow(overrides = {}) {
  return {
    id: "audit-1",
    websiteId: "site-1",
    status: "completed",
    startedAt: new Date("2026-11-01T00:00:00.000Z"),
    completedAt: new Date("2026-11-01T00:05:00.000Z"),
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
    mentionShare: 10,
    recommendationShare: 0,
    top3Share: 0,
    providerMetrics: null,
    foundScore: 40,
    foundStatus: "ok",
    understoodScore: 80,
    understoodStatus: "ok",
    recommendedScore: null,
    recommendedStatus: null,
    boughtScore: null,
    boughtStatus: null,
    overallScore: 40,
    overallStatus: "ok",
    intelligenceSummary: { category: "tools", nested: [{ answer: "hidden", operatorNote: "private", rawAnswer: "text" }] },
    website: {
      id: "site-1",
      workspaceId: "ws-1",
      domain: "example.com",
      url: "https://example.com",
      brandName: "Example",
      category: "tools",
      workspace: { clerkUserId: "user-a" },
    },
    questions: [],
    aiTests: [{ id: "t1", provider: "openai", answer: "secret answer", error: null, brandMentioned: false }],
    competitors: [],
    perception: null,
    monitoringExecution: null,
    visibilityOperation: { purpose: "visibility" },
    ...overrides,
  };
}

function memoryDb(rows = [auditRow()], alerts = []) {
  const calls = [];
  const db = {
    calls,
    audit: {
      async findMany(query) {
        calls.push("audit.findMany");
        const owner = query.where.website.workspace.clerkUserId;
        const matched = rows.filter((row) => row.website.workspace.clerkUserId === owner);
        return matched.slice(query.skip || 0, (query.skip || 0) + query.take);
      },
      async findFirst(query) {
        calls.push("audit.findFirst");
        return rows.find((row) => row.id === query.where.id && row.website.workspace.clerkUserId === query.where.website.workspace.clerkUserId) || null;
      },
    },
    website: {
      async findFirst(query) {
        calls.push("website.findFirst");
        const row = rows.find((item) => item.website.id === query.where.id && item.website.workspace.clerkUserId === query.where.workspace.clerkUserId);
        return row ? row.website : null;
      },
    },
    fix: {
      async findMany() {
        calls.push("fix.findMany");
        return [];
      },
      async upsert({ create }) {
        calls.push("fix.upsert");
        return { ...create, id: "fix-1", isApplied: false, appliedAt: null, createdAt: new Date(), updatedAt: new Date() };
      },
    },
    alert: {
      async findMany(query) {
        calls.push("alert.findMany");
        return alerts
          .filter((row) => row.workspaceUserId === query.where.website.workspace.clerkUserId)
          .slice(query.skip || 0, (query.skip || 0) + query.take);
      },
      async updateMany(query) {
        calls.push("alert.updateMany");
        return { count: alerts.filter((row) => row.websiteId === query.where.websiteId && row.workspaceUserId === query.where.website.workspace.clerkUserId).length };
      },
    },
  };
  return db;
}

function gate(db, userId = "user-a", entitlements = getEntitlements(null)) {
  return { userId, prisma: db, entitlements };
}

test("audit history is bounded to the signed-in workspace and omits raw answers", async () => {
  const foreign = auditRow({
    id: "audit-2",
    website: { ...auditRow().website, id: "site-2", workspace: { clerkUserId: "user-b" } },
  });
  const db = memoryDb([auditRow(), foreign]);
  const response = await listCustomerAudits(gate(db), new Request("https://agenticaso.test/api/audits?limit=500&offset=-4"));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.audits.length, 1);
  assert.equal(body.audits[0].id, "audit-1");
  assert.equal(body.audits[0].kind, "visibility");
  assert.equal(body.limit, 50);
  assert.equal(body.offset, 0);
  assert.equal(JSON.stringify(body).includes("secret answer"), false);
  assert.deepEqual(db.calls, ["audit.findMany"]);
});

test("audit detail and comparison stay inside the workspace", async () => {
  const db = memoryDb([auditRow(), auditRow({
    id: "audit-old",
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
  })]);
  const detail = await readCustomerAudit(gate(db), "audit-1");
  const detailBody = await detail.json();
  assert.equal(detail.status, 200);
  assert.equal(detailBody.audit.kind, "visibility");
  assert.deepEqual(detailBody.audit.intelligenceSummary, { category: "tools", nested: [{}] });
  assert.equal(detailBody.audit.aiTests[0].answer, undefined);
  assert.equal(detailBody.audit.aiTests[0].hasAnswer, true);
  const missing = await readCustomerAudit(gate(db, "user-b"), "audit-1");
  assert.equal(missing.status, 404);
  const other = auditRow({
    id: "audit-other",
    websiteId: "site-9",
    website: { ...auditRow().website, id: "site-9" },
  });
  const mixed = memoryDb([auditRow(), other]);
  const rejected = await compareCustomerAudits(gate(mixed), "audit-1", "audit-other");
  assert.equal(rejected.status, 404);
});

test("saved report retrieval does not reserve usage or call providers", async () => {
  const db = memoryDb();
  db.visibilityUsageOperation = { create() { throw new Error("reserved"); } };
  await readCustomerAudit(gate(db), "audit-1");
  await diagnoseCustomerAudit(gate(db), "audit-1");
  assert.equal(db.calls.includes("audit.findMany"), false);
  assert.equal(db.calls.every((name) => name === "audit.findFirst"), true);
});

test("fixes require ownership and do not call a provider", async () => {
  const db = memoryDb();
  const denied = await createCustomerFixes(gate(db), "audit-1", {});
  assert.equal(denied.status, 402);
  const pro = getEntitlements({ plan: "pro", status: "active", provider: "paddle", providerSubscriptionId: "sub", currentPeriodEnd: new Date("2099-01-01") });
  const created = await createCustomerFixes(gate(db, "user-a", pro), "audit-1", { issueId: "missing-issue" });
  assert.equal(created.status, 404);
  const listed = await listCustomerFixes(gate(db), "audit-1");
  const listedBody = await listed.json();
  assert.equal(listed.status, 200);
  assert.deepEqual(listedBody.fixes, []);
  assert.equal(listedBody.providerExecution, "not_used");
  const hidden = await listCustomerFixes(gate(db, "user-b"), "audit-1");
  assert.equal(hidden.status, 404);
});

test("alerts are workspace scoped and do not claim delivery", async () => {
  const alerts = [{
    id: "alert-1",
    websiteId: "site-1",
    auditId: null,
    type: "run_failed",
    severity: "high",
    title: "Run failed",
    description: "Providers failed.",
    read: false,
    createdAt: new Date("2026-11-02T00:00:00.000Z"),
    workspaceUserId: "user-a",
    website: { domain: "example.com" },
    data: { operatorNote: "secret" },
  }];
  const db = memoryDb([auditRow()], alerts);
  const response = await listCustomerAlerts(gate(db), new Request("https://agenticaso.test/api/alerts?websiteId=site-1&limit=100"));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.alerts.length, 1);
  assert.equal(body.alerts[0].deliveryStatus, "unknown");
  assert.equal(body.alerts[0].delivered, undefined);
  assert.equal(JSON.stringify(body).includes("secret"), false);
  const denied = await markCustomerAlertsRead(gate(db, "user-b"), { websiteId: "site-1" });
  assert.equal(denied.status, 404);
  const empty = await listCustomerAlerts(gate(memoryDb([])), new Request("https://agenticaso.test/api/alerts"));
  const emptyBody = await empty.json();
  assert.deepEqual(emptyBody.alerts, []);
});

test("unavailable database and export entitlement fail closed", async () => {
  const missing = await listCustomerAudits({ userId: "user-a", prisma: null, entitlements: getEntitlements(null) }, new Request("https://agenticaso.test/api/audits"));
  assert.equal(missing.status, 503);
  const db = memoryDb();
  const blocked = await exportCustomerAudit(gate(db), "audit-1");
  assert.equal(blocked.status, 402);
});

test("missing ownership filters never reach Prisma", async () => {
  const { assertAuditOwnership, assertWebsiteOwnership } = await import("../../db/ownership.js");
  const { listAuditsForUser } = await import("../../db/persist.js");
  for (const value of [undefined, null, "", " ", {}]) {
    for (const [check, key] of [[assertAuditOwnership, "auditId"], [assertWebsiteOwnership, "websiteId"]]) {
      await assert.rejects(check({}, { [key]: "valid", clerkUserId: value }), { code: "NOT_FOUND" });
      await assert.rejects(check({}, { [key]: value, clerkUserId: "user-a" }), { code: "NOT_FOUND" });
    }
    assert.deepEqual(await listAuditsForUser({}, { clerkUserId: value }), []);
  }
});
