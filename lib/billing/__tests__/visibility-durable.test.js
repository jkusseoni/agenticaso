import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runVisibilityAuditV2 } from "../../ai/visibility-v2.js";
import { reviewMigrationSql } from "../../db/migration-safety-gate.js";
import { runVisibilityAuditTool } from "../../mcp/tools/run-visibility-audit.js";
import { inspectVisibilityOperation } from "../visibility-recovery.js";
import {
  beginPaidVisibility,
  claimVisibilityProviderStart,
  finishPaidVisibility,
  releaseUnstartedVisibility,
  countTrustedVisibilityResults,
  trustedVisibilityEvidence,
  visibilityOperationId,
  visibilityRequestFingerprint,
} from "../visibility-durable.js";
import { parseUtcTimestamp } from "../../db/utc-timestamp.js";
import { recordVisibilityRecoveryHold } from "../visibility-recovery-audit.js";
import { countBillableAiTests } from "../entitlements.js";
import { releaseVisibilityOperation, reserveVisibilityOperation } from "../visibility-reservation.js";
import { settleVisibilityOperation } from "../visibility-settlement.js";

const KEY = "visibility-durable-key";
const OTHER_KEY = "visibility-durable-other";

function sqlText(strings) {
  return strings.join(" ").replace(/\s+/g, " ").trim();
}

function ledger() {
  const state = { operations: [], periods: [] };
  const tx = {
    async $queryRaw(strings, ...values) {
      const text = sqlText(strings);
      if (text.includes("pg_advisory_xact_lock")) return [{ lockResult: "1" }];
      if (text.includes('FROM "Workspace"') && text.includes("FOR UPDATE")) return [{ id: values[0] }];
      if (text.includes('FROM "Website"') && text.includes('"id" =')) return [{ id: values[0], workspaceId: values[1], domain: values[2] }];
      if (text.includes('FROM "Website"') && text.includes("count")) return [{ count: 0 }];
      if (text.includes('FROM "Website"') && text.includes('"domain"')) return [{ id: "existing", workspaceId: values[0], domain: values[1] }];
      if (text.includes("FROM \"VisibilityUsageOperation\"") || text.includes("FROM VisibilityUsageOperation")) {
        const id = values[0];
        return state.operations.filter((row) => row.id === id).map((row) => ({ ...row }));
      }
      return [];
    },
    async $executeRaw(strings, ...values) {
      const text = sqlText(strings);
      if (text.includes("INSERT INTO \"UsagePeriod\"") || text.includes("INSERT INTO UsagePeriod")) {
        const [id, workspaceId, periodStart] = values;
        if (!state.periods.some((row) => row.workspaceId === workspaceId)) {
          state.periods.push({
            id, workspaceId, periodStart: parseUtcTimestamp(periodStart), aiTests: 0, aiTestsReserved: 0, audits: 0,
          });
        }
        return 1;
      }
      if (text.includes("\"audits\" = \"audits\" +")) {
        const [reserved, actual, periodId, workspaceId, reservedGuard] = values;
        const period = state.periods.find((row) => row.id === periodId && row.workspaceId === workspaceId);
        if (!period || period.aiTestsReserved < reservedGuard) return 0;
        period.aiTestsReserved -= reserved;
        period.aiTests += actual;
        period.audits += 1;
        return 1;
      }
      if (text.includes("\"aiTestsReserved\" = \"aiTestsReserved\" +")) {
        const [amount, periodId, limit] = values;
        const period = state.periods.find((row) => row.id === periodId);
        if (!period || period.aiTests + period.aiTestsReserved + amount > limit) return 0;
        period.aiTestsReserved += amount;
        return 1;
      }
      if (text.includes("\"aiTestsReserved\" = \"aiTestsReserved\" -")) {
        const [amount, periodId, workspaceId, guard] = values;
        const period = state.periods.find((row) => row.id === periodId && row.workspaceId === workspaceId);
        if (!period || period.aiTestsReserved < guard) return 0;
        period.aiTestsReserved -= amount;
        return 1;
      }
      if (text.includes("SET \"providerStartedAt\"")) {
        const [stamp, , operationId, workspaceId, fingerprint] = values;
        const row = state.operations.find((item) => item.id === operationId && item.workspaceId === workspaceId);
        if (!row || row.purpose !== "visibility" || row.status !== "reserved" || row.requestFingerprint !== fingerprint || row.providerStartedAt || row.auditId) return 0;
        row.providerStartedAt = parseUtcTimestamp(stamp);
        return 1;
      }
      throw new Error(`unexpected sql: ${text}`);
    },
    visibilityUsageOperation: {
      async findUnique({ where }) {
        return state.operations.find((row) => row.id === where.id) || null;
      },
      async create({ data }) {
        if (state.operations.some((row) => row.workspaceId === data.workspaceId && row.purpose === "visibility" && row.status === "reserved" && data.purpose === "visibility" && data.status === "reserved")) {
          const error = new Error("duplicate unresolved visibility operation");
          error.code = "P2002";
          error.meta = { target: ["workspaceId"] };
          throw error;
        }
        state.operations.push({ providerStartedAt: null, auditId: null, websiteId: null, actualAiTests: null, billableAiTests: null, ...data });
        return state.operations.at(-1);
      },
      async update({ where, data }) {
        const row = state.operations.find((item) => item.id === where.id);
        Object.assign(row, data);
        return row;
      },
      async updateMany({ where, data }) {
        const row = state.operations.find((item) => item.id === where.id && item.workspaceId === where.workspaceId);
        if (!row || row.purpose !== where.purpose || row.status !== where.status) return { count: 0 };
        if (where.requestFingerprint && row.requestFingerprint !== where.requestFingerprint) return { count: 0 };
        if (where.providerStartedAt === null && row.providerStartedAt) return { count: 0 };
        if (where.auditId === null && row.auditId) return { count: 0 };
        if (where.billableAiTests === null && row.billableAiTests != null) return { count: 0 };
        if (where.NOT?.providerStartedAt === null && !row.providerStartedAt) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    usagePeriod: {
      async findUnique({ where }) {
        if (where.id) return state.periods.find((row) => row.id === where.id) || null;
        const key = where.workspaceId_periodStart;
        return state.periods.find((row) => row.workspaceId === key.workspaceId && row.periodStart.getTime() === key.periodStart.getTime()) || null;
      },
      async findUniqueOrThrow(args) {
        const row = await this.findUnique(args);
        if (!row) throw new Error("period missing");
        return row;
      },
      async update({ where, data }) {
        const row = state.periods.find((item) => item.id === where.id);
        if (data.aiTestsReserved?.increment) row.aiTestsReserved += data.aiTestsReserved.increment;
        return row;
      },
    },
    website: {
      async findUnique() { return { id: "existing" }; },
      async count() { return 0; },
    },
    async $transaction(fn) {
      const snapshot = {
        operations: state.operations.map((row) => ({ ...row })),
        periods: state.periods.map((row) => ({ ...row, periodStart: new Date(row.periodStart) })),
      };
      try {
        return await fn(tx);
      } catch (error) {
        state.operations = snapshot.operations;
        state.periods = snapshot.periods;
        throw error;
      }
    },
  };
  tx.state = state;
  return tx;
}

function fingerprint(url = "https://example.com", brand = "Example", questions = ["best example tool"]) {
  return visibilityRequestFingerprint({ url, brand, questions });
}

test("operation identity is workspace scoped and fingerprints cover material inputs", () => {
  assert.equal(visibilityOperationId("ws-a", KEY), visibilityOperationId("ws-a", KEY));
  assert.notEqual(visibilityOperationId("ws-a", KEY), visibilityOperationId("ws-b", KEY));
  assert.equal(visibilityOperationId("ws-a", KEY).startsWith("vis_"), true);
  assert.equal(fingerprint(), fingerprint());
  assert.notEqual(fingerprint(), fingerprint("https://example.com", "Other", ["best example tool"]));
  assert.equal(fingerprint().length, 64);
  const route = readFileSync("app/api/visibility/v2/route.js", "utf8");
  const handler = readFileSync("lib/visibility/v2-http.js", "utf8");
  const tool = readFileSync("lib/mcp/tools/run-visibility-audit.js", "utf8");
  assert.match(route, /handleVisibilityV2Post\(req, visibilityV2Deps\)/);
  assert.match(handler, /validateVisibilityIdempotencyKey\(body\.idempotencyKey\)/);
  assert.match(tool, /idempotencyKey: args\.idempotencyKey/);
});

test("the same key reserves once and a different fingerprint cannot reuse it", async () => {
  const db = ledger();
  const first = await reserveVisibilityOperation(db, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    aiTests: 3,
    requestFingerprint: fingerprint(),
  });
  const again = await reserveVisibilityOperation(db, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    aiTests: 3,
    requestFingerprint: fingerprint(),
  });
  assert.equal(first.status, "reserved");
  assert.equal(again.status, "reserved");
  assert.equal(db.state.operations.length, 1);
  assert.equal(db.state.periods[0].aiTestsReserved, 3);
  const prepared = await beginPaidVisibility(db, {
    workspaceId: "ws-a",
    idempotencyKey: KEY,
    fingerprint: fingerprint("https://example.com", "Changed", ["best example tool"]),
    aiTests: 3,
  });
  assert.equal(prepared.http, 409);
  assert.equal(prepared.body.code, "idempotency_conflict");
  assert.equal(db.state.operations.length, 1);
});

test("a second open visibility request for the same workspace is rejected", async () => {
  const db = ledger();
  await reserveVisibilityOperation(db, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    aiTests: 3,
    requestFingerprint: fingerprint(),
  });
  const other = await reserveVisibilityOperation(db, {
    operationId: visibilityOperationId("ws-a", OTHER_KEY),
    workspaceId: "ws-a",
    aiTests: 3,
    requestFingerprint: fingerprint("https://other.example", "Other", ["other question"]),
  });
  assert.equal(other.status, "workspace_busy");
  assert.equal(db.state.operations.length, 1);
  assert.equal(db.state.periods[0].aiTestsReserved, 3);
});

test("provider start is exclusive and an ambiguous marker does not authorize execution", async () => {
  const db = ledger();
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  const first = await claimVisibilityProviderStart(db, {
    operationId, workspaceId: "ws-a", requestFingerprint: fingerprint(),
  });
  const second = await claimVisibilityProviderStart(db, {
    operationId, workspaceId: "ws-a", requestFingerprint: fingerprint(),
  });
  assert.equal(first.status, "authorized");
  assert.equal(second.status, "under_review");
  db.$executeRaw = async () => { throw new Error("marker acknowledgement lost"); };
  const lost = await claimVisibilityProviderStart(db, {
    operationId, workspaceId: "ws-a", requestFingerprint: fingerprint(),
  });
  assert.equal(lost.status, "unconfirmed");
});

test("cross-workspace reads do not disclose another workspace operation", async () => {
  const db = ledger();
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  const hidden = await inspectVisibilityOperation(db, { operationId, workspaceId: "ws-b" });
  assert.deepEqual(hidden, { status: "not_found", action: "none" });
  const owned = await inspectVisibilityOperation(db, { operationId, workspaceId: "ws-a" });
  assert.equal(owned.eligibility, "release_unstarted");
  assert.equal(owned.operation.workspaceId, "ws-a");
});

test("unstarted reservations release and provider-started reservations stay held", async () => {
  const db = ledger();
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  const released = await releaseUnstartedVisibility(db, db.state.operations[0]);
  assert.equal(released.status, "released");
  assert.equal(db.state.periods[0].aiTestsReserved, 0);
  const heldId = visibilityOperationId("ws-b", KEY);
  await reserveVisibilityOperation(db, {
    operationId: heldId, workspaceId: "ws-b", aiTests: 3, requestFingerprint: fingerprint(),
  });
  await claimVisibilityProviderStart(db, {
    operationId: heldId, workspaceId: "ws-b", requestFingerprint: fingerprint(),
  });
  const held = await releaseVisibilityOperation(db, { operationId: heldId, workspaceId: "ws-b" });
  assert.equal(held.status, "under_review");
  assert.equal(db.state.periods.find((row) => row.workspaceId === "ws-b").aiTestsReserved, 3);
  const review = await inspectVisibilityOperation(db, { operationId: heldId, workspaceId: "ws-b" });
  assert.equal(review.eligibility, "hold_provider_started");
  assert.equal(review.action, "manual_review");
});

test("settlement is idempotent, rejects a conflicting amount, and charges once", async () => {
  const db = ledger();
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  db.state.operations[0].auditId = "audit-1";
  db.state.operations[0].websiteId = "web-1";
  db.state.operations[0].providerStartedAt = new Date("2026-11-30T00:00:00.000Z");
  db.state.operations[0].billableAiTests = 2;
  const settled = await finishPaidVisibility(db, db.state.operations[0], 2);
  const replay = await settleVisibilityOperation(db, { operationId, workspaceId: "ws-a", actualAiTests: 2 });
  const conflict = await settleVisibilityOperation(db, { operationId, workspaceId: "ws-a", actualAiTests: 1 });
  assert.equal(settled.payload.usage.billingStatus, "confirmed");
  assert.equal(settled.payload.usage.aiTestsCharged, 2);
  assert.equal(replay.status, "already_committed");
  assert.equal(conflict.status, "amount_conflict");
  assert.equal(db.state.periods[0].aiTests, 2);
  assert.equal(db.state.periods[0].aiTestsReserved, 0);
  assert.equal(db.state.periods[0].audits, 1);
  const lost = ledger();
  await reserveVisibilityOperation(lost, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  lost.state.operations[0].auditId = "audit-1";
  lost.state.operations[0].websiteId = "web-1";
  lost.state.operations[0].billableAiTests = 2;
  lost.visibilityUsageOperation.update = async () => { throw Object.assign(new Error("lost"), { settlement: "ambiguous" }); };
  const ambiguous = await finishPaidVisibility(lost, lost.state.operations[0], 2);
  assert.equal(ambiguous.payload.usage.billingStatus, "unconfirmed");
  assert.equal(ambiguous.payload.usage.aiTestsCharged, 0);
});

test("monitoring operations and legacy aggregate reservations stay outside visibility settlement", async () => {
  const db = ledger();
  await reserveVisibilityOperation(db, {
    operationId: "mon-op", workspaceId: "ws-a", aiTests: 3, requestFingerprint: null,
  });
  db.state.operations[0].purpose = "monitoring";
  const settled = await settleVisibilityOperation(db, { operationId: "mon-op", workspaceId: "ws-a", actualAiTests: 1 });
  assert.equal(settled.status, "monitoring_owned");
  assert.equal(db.state.periods[0].aiTests, 0);
  let aggregateCalled = 0;
  const result = await runVisibilityAuditV2({
    url: "https://example.com",
    brand: "Example",
    question: "best example tool",
    clerkUserId: "user-a",
    workspace: { id: "ws-a", clerkUserId: "user-a" },
    entitlements: { planId: "pro", isPaid: true, entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 5 } },
    usage: { aiTests: 0, audits: 0, monitoringRuns: 0 },
    prisma: db,
  }, {
    siteSignals: async () => ({ ok: true, title: "T", desc: "D", h1: "H", bodyText: "body" }),
    reserveUsage: async () => { aggregateCalled += 1; return { ok: true, reserved: 3 }; },
    runAllProviders: async () => { throw new Error("providers must not run"); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.body.code, "idempotency_key_required");
  assert.equal(aggregateCalled, 0);
  assert.equal(db.state.operations.filter((row) => row.purpose === "visibility").length, 0);
});

test("MCP paid execution fails closed without a retry key and replays a committed operation", async () => {
  const db = ledger();
  db.mcpRateBucket = { upsert: async () => ({ count: 1 }) };
  db.website = { findUnique: async () => ({ id: "existing" }) };
  const ctx = {
    workspace: { id: "ws-a", clerkUserId: "user-a" },
    db,
    entitlements: { planId: "pro", isPaid: true, entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 5, advancedCompetitors: true } },
    billing: { usage: { aiTests: 0, audits: 0, monitoringRuns: 0 } },
    visibilityAudit: {
      siteSignals: async () => ({ ok: true, title: "T", desc: "D", h1: "H", bodyText: "body" }),
      runAllProviders: async () => { throw new Error("providers must not run"); },
    },
  };
  const missing = await runVisibilityAuditTool(ctx, { url: "https://example.com", brand: "Example", question: "best example tool" });
  assert.equal(missing.isError, true);
  assert.equal(JSON.parse(missing.content[0].text).code, "idempotency_key_required");
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  db.state.operations[0].status = "committed";
  db.state.operations[0].auditId = "audit-1";
  db.state.operations[0].websiteId = "web-1";
  db.state.operations[0].actualAiTests = 3;
  db.state.operations[0].providerStartedAt = new Date("2026-11-30T00:00:00.000Z");
  const replay = await runVisibilityAuditTool(ctx, {
    url: "https://example.com", brand: "Example", question: "best example tool", idempotencyKey: KEY,
  });
  const body = JSON.parse(replay.content[0].text);
  assert.equal(replay.isError, undefined);
  assert.equal(body.auditId, "audit-1");
  assert.equal(body.usage.billingStatus, "confirmed");
  assert.equal(body.usage.aiTestsCharged, 3);
  assert.equal(db.state.operations.length, 1);
});

test("an existing committed operation replays before fetch, provider setup, or allowance", async () => {
  const db = ledger();
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  Object.assign(db.state.operations[0], {
    status: "committed",
    auditId: "audit-1",
    websiteId: "web-1",
    actualAiTests: 3,
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
  });
  let fetched = 0;
  const result = await runVisibilityAuditV2({
    url: "https://example.com",
    brand: "Example",
    question: "best example tool",
    idempotencyKey: KEY,
    clerkUserId: "user-a",
    workspace: { id: "ws-a", clerkUserId: "user-a" },
    entitlements: { planId: "pro", isPaid: true, entitlements: { aiTestsPerMonth: 1, buyerQuestions: 5, websites: 0 } },
    usage: { aiTests: 1, audits: 1, monitoringRuns: 0 },
    prisma: db,
  }, {
    siteSignals: async () => { fetched += 1; throw new Error("website fetch must not run"); },
    runAllProviders: async () => { throw new Error("providers must not run"); },
  });
  assert.equal(fetched, 0);
  assert.equal(result.ok, true);
  assert.equal(result.payload.usage.billingStatus, "confirmed");
  assert.equal(result.payload.usage.aiTestsCharged, 3);
  assert.equal(db.state.periods[0].aiTests, 0);
});

test("recovery review mutation requires authorization proof", async () => {
  let writes = 0;
  const denied = await recordVisibilityRecoveryHold({ $transaction: async () => { writes += 1; } }, {
    operationId: "op-1", workspaceId: "ws-a", reviewerId: "operator-1",
    evidence: ["incident:1"], reason: "Review the held reservation",
  });
  assert.equal(denied.status, "denied");
  assert.equal(writes, 0);
});

test("trusted visibility evidence is counted before raw-answer suppression", () => {
  const normalized = {
    byQuestion: [{
      query: "best snacks",
      providers: [
        { provider: "openai", answer: "Acme is recommended", error: null },
        { provider: "openai", answer: "Acme is recommended again", error: null },
        { provider: "perplexity", answer: "   ", error: null },
        { provider: "gemini", answer: "hidden failure", error: "timeout" },
        { provider: "gemini", answer: "not called", error: null, meta: { providerCalled: false } },
        { provider: "openai", answer: "", error: null, ok: false },
      ],
    }],
  };
  assert.equal(countTrustedVisibilityResults(normalized), 1);
  assert.equal(countTrustedVisibilityResults({ byQuestion: [{ query: "q", providers: [{ provider: "openai", answer: "", error: null }] }] }), 0);
  const suppressed = { byQuestion: [{ query: "best snacks", providers: [{ provider: "openai", answer: null, error: null, storeAnswer: false }] }] };
  assert.equal(countTrustedVisibilityResults(suppressed), 0);
  assert.equal(countTrustedVisibilityResults(normalized), countTrustedVisibilityResults(normalized));
  assert.equal(countBillableAiTests({ byQuestion: [{ providers: [{ provider: "openai", answer: "", error: null }] }] }), 1);
});

test("an existing linked operation settles from stored evidence and does not start providers", async () => {
  const db = ledger();
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  Object.assign(db.state.operations[0], {
    auditId: "audit-1",
    websiteId: "web-1",
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    billableAiTests: 2,
  });
  assert.equal(trustedVisibilityEvidence(db.state.operations[0]), 2);
  const replay = await beginPaidVisibility(db, {
    workspaceId: "ws-a", idempotencyKey: KEY, fingerprint: fingerprint(), aiTests: 3,
  });
  assert.equal(replay.replay.payload.usage.billingStatus, "confirmed");
  assert.equal(replay.replay.payload.usage.aiTestsCharged, 2);
  assert.equal(db.state.operations[0].status, "committed");
  const missing = ledger();
  await reserveVisibilityOperation(missing, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  Object.assign(missing.state.operations[0], {
    auditId: "audit-1",
    websiteId: "web-1",
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    billableAiTests: null,
  });
  missing.aiTest = { async findMany() { return [{ provider: "openai", question: "q", answer: "Acme", error: null }]; } };
  const unresolved = await beginPaidVisibility(missing, {
    workspaceId: "ws-a", idempotencyKey: KEY, fingerprint: fingerprint(), aiTests: 3,
  });
  assert.equal(unresolved.replay.payload.usage.billingStatus, "unconfirmed");
  assert.equal(missing.state.operations[0].status, "reserved");
  assert.equal(missing.state.periods[0].aiTests, 0);
});

test("zero billable evidence commits the audit and charges no provider result", async () => {
  const db = ledger();
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  Object.assign(db.state.operations[0], {
    auditId: "audit-1",
    websiteId: "web-1",
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    billableAiTests: 0,
  });
  const settled = await finishPaidVisibility(db, db.state.operations[0], 0);
  const review = await inspectVisibilityOperation(db, { operationId, workspaceId: "ws-a" });
  assert.equal(settled.payload.usage.billingStatus, "confirmed");
  assert.equal(settled.payload.usage.aiTestsCharged, 0);
  assert.equal(db.state.operations[0].status, "committed");
  assert.equal(db.state.periods[0].aiTests, 0);
  assert.equal(db.state.periods[0].audits, 1);
  assert.equal(review.eligibility, "settled");
});

test("missing or excessive evidence does not settle", async () => {
  const db = ledger();
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  Object.assign(db.state.operations[0], {
    auditId: "audit-1",
    websiteId: "web-1",
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    billableAiTests: 4,
  });
  assert.equal(trustedVisibilityEvidence(db.state.operations[0]), null);
  const excessive = await settleVisibilityOperation(db, { operationId, workspaceId: "ws-a", actualAiTests: 4 });
  assert.equal(excessive.status, "invalid_amount");
  db.state.operations[0].billableAiTests = null;
  const missing = await settleVisibilityOperation(db, { operationId, workspaceId: "ws-a", actualAiTests: 1 });
  assert.equal(missing.status, "evidence_missing");
  const review = await inspectVisibilityOperation(db, { operationId, workspaceId: "ws-a" });
  assert.equal(review.eligibility, "evidence_missing");
  assert.equal(db.state.operations[0].status, "reserved");
  assert.equal(db.state.periods[0].aiTests, 0);
});

test("migration 23 is additive and the safety gate protects its index", () => {
  const sql = readFileSync("prisma/migrations/20261130153000_visibility_durable_settlement/migration.sql", "utf8");
  assert.deepEqual(reviewMigrationSql(sql), []);
  assert.match(sql, /visibility_unresolved_operation_preflight_failed/);
  assert.match(sql, /LOCK TABLE "VisibilityUsageOperation"/);
  assert.match(sql, /VisibilityUsageOperation_state_check/);
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/im);
  assert.doesNotMatch(sql, /^\s*COMMIT\s*;/im);
  const lockAt = sql.indexOf("LOCK TABLE");
  const preflightAt = sql.indexOf("visibility_unresolved_operation_preflight_failed");
  const alterAt = sql.indexOf("ALTER TABLE");
  assert.equal(lockAt < preflightAt && preflightAt < alterAt, true);
  assert.doesNotMatch(sql, /\bUPDATE\s+"/i);
  assert.doesNotMatch(sql, /\bDELETE\s+FROM\b/i);
  assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
  assert.notEqual(reviewMigrationSql('DROP INDEX "VisibilityUsageOperation_one_unresolved_workspace";').length, 0);
  const hash = createHash("sha256").update(sql).digest("hex");
  assert.equal(hash.length, 64);
});
