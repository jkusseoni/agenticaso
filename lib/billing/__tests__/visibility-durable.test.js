import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runVisibilityAuditV2 } from "../../ai/visibility-v2.js";
import { reviewMigrationSql } from "../../db/migration-safety-gate.js";
import { runVisibilityAuditTool } from "../../mcp/tools/run-visibility-audit.js";
import { recoverVisibilityCapacity } from "../visibility-capacity-recovery.js";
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
import { withMockedProviderExecution } from "../../testing/mocked-provider-execution.js";
import { recordVisibilityRecoveryHold } from "../visibility-recovery-audit.js";
import { countBillableAiTests } from "../entitlements.js";
import { releaseVisibilityOperation, reserveVisibilityOperation } from "../visibility-reservation.js";
import { settleVisibilityOperation } from "../visibility-settlement.js";

const KEY = "visibility-durable-key";
const OTHER_KEY = "visibility-durable-other";

function sqlText(strings) {
  return strings.join(" ").replace(/\s+/g, " ").trim();
}

function occupiedDomains(state, workspaceId) {
  const domains = new Set();
  for (const row of state.websites) {
    if (row.workspaceId === workspaceId) domains.add(String(row.domain).toLowerCase());
  }
  for (const row of state.reservations) {
    if (row.workspaceId === workspaceId && (row.status === "reserved" || row.status === "held")) {
      domains.add(row.domain);
    }
  }
  return [...domains];
}

function ledger() {
  const state = { operations: [], periods: [], reservations: [], websites: [], subscriptions: [] };
  let chain = Promise.resolve();
  const tx = {
    async $queryRaw(strings, ...values) {
      const text = sqlText(strings);
      if (text.includes("pg_advisory_xact_lock")) return [{ lockResult: "1" }];
      if (text.includes('FROM "Workspace"') && text.includes("FOR UPDATE")) return [{ id: values[0], clerkUserId: "user-a" }];
      if (text.includes('FROM "Subscription"')) {
        const row = state.subscriptions.find((item) => item.workspaceId === values[0]);
        return row ? [{ ...row }] : [];
      }
      if (text.includes("UNION") && text.includes("WebsiteCapacityReservation")) {
        const domains = occupiedDomains(state, values[0]);
        if (text.includes("count(*)")) return [{ occupied: domains.length }];
        return domains.map((domain) => ({ domain }));
      }
      if (text.includes("THEN 'active'") && text.includes("leaseExpiresAt")) {
        const now = values[0] instanceof Date ? values[0] : parseUtcTimestamp(values[0]);
        const row = state.reservations.find((item) => (
          item.workspaceId === values[1] && item.visibilityOperationId === values[2]
          && item.purpose === "visibility" && item.status === "reserved"
        ));
        if (!row) return [];
        if (!row.leaseExpiresAt) return [{ lease: "unreadable" }];
        return [{ lease: new Date(row.leaseExpiresAt).getTime() > now.getTime() ? "active" : "expired" }];
      }
      if (text.includes('FROM "WebsiteCapacityReservation"') && text.includes("'reserved'") && text.includes("leaseExpiresAt") && !text.includes("UPDATE")) {
        const workspaceId = values[0];
        const now = values[1] instanceof Date ? values[1] : parseUtcTimestamp(values[1]);
        const take = Number(values[2]) || 20;
        const nowMs = now.getTime();
        return state.reservations.filter((item) => (
          item.workspaceId === workspaceId
          && item.purpose === "visibility"
          && item.status === "reserved"
          && item.leaseExpiresAt
          && new Date(item.leaseExpiresAt).getTime() <= nowMs
        )).slice(0, take).map((item) => ({ ...item }));
      }
      if (text.includes('FROM "TechnicalReport"') && text.includes("'pending'")) {
        return [];
      }
      if (text.includes('INSERT INTO "WebsiteCapacityReservation"')) {
        const [
          id, workspaceId, domain, sourceUrl, purpose, idempotencyKey, requestFingerprint,
          technicalReportId, visibilityOperationId, leaseExpiresAt,
        ] = values;
        const row = {
          id, workspaceId, domain, sourceUrl, purpose, status: "reserved",
          idempotencyKey, requestFingerprint, technicalReportId, visibilityOperationId,
          websiteId: null, leaseExpiresAt,
        };
        state.reservations.push(row);
        return [{ ...row }];
      }
      if (text.includes('UPDATE "WebsiteCapacityReservation"') && text.includes(`SET "status" = 'held'`)) {
        const [, workspaceId, visibilityOperationId, fingerprint] = values;
        const row = state.reservations.find((item) => (
          item.workspaceId === workspaceId && item.visibilityOperationId === visibilityOperationId
          && item.requestFingerprint === fingerprint && item.status === "reserved" && item.websiteId == null
        ));
        if (!row) return [];
        row.status = "held";
        row.leaseExpiresAt = null;
        return [{ ...row }];
      }
      if (text.includes('UPDATE "WebsiteCapacityReservation"') && text.includes(`SET "status" = 'released'`)) {
        const [, workspaceId, visibilityOperationId, fingerprint] = values;
        const row = state.reservations.find((item) => (
          item.workspaceId === workspaceId && item.visibilityOperationId === visibilityOperationId
          && item.requestFingerprint === fingerprint && item.status === "reserved"
        ));
        if (!row) return [];
        row.status = "released";
        row.websiteId = null;
        row.leaseExpiresAt = null;
        return [{ ...row }];
      }
      if (text.includes('UPDATE "WebsiteCapacityReservation"') && text.includes(`SET "status" = 'materialized'`)) {
        const [websiteId, , workspaceId, visibilityOperationId, fingerprint, domain] = values;
        const row = state.reservations.find((item) => (
          item.workspaceId === workspaceId && item.visibilityOperationId === visibilityOperationId
          && item.requestFingerprint === fingerprint && item.domain === domain
          && item.status === "held" && item.websiteId == null
        ));
        if (!row) return [];
        row.status = "materialized";
        row.websiteId = websiteId;
        row.leaseExpiresAt = null;
        return [{ ...row }];
      }
      if (text.includes('FROM "WebsiteCapacityReservation"') && text.includes('"idempotencyKey" =')) {
        const row = state.reservations.find((item) => (
          item.workspaceId === values[0] && item.purpose === values[1] && item.idempotencyKey === values[2]
        ));
        return row ? [{ ...row }] : [];
      }
      if (text.includes('FROM "WebsiteCapacityReservation"') && text.includes('"visibilityOperationId" =')) {
        const row = state.reservations.find((item) => (
          item.workspaceId === values[0] && item.visibilityOperationId === values[1] && item.purpose === "visibility"
        ));
        return row ? [{ ...row }] : [];
      }
      if (text.includes('INSERT INTO "Website"')) {
        const [id, workspaceId, domain, url] = values;
        let site = state.websites.find((item) => item.workspaceId === workspaceId && item.domain === domain);
        if (!site) {
          site = { id, workspaceId, domain, url };
          state.websites.push(site);
        }
        return [site];
      }
      if (text.includes('FROM "Website"') && text.includes('"id" =')) {
        const row = state.websites.find((item) => (
          item.id === values[0] && item.workspaceId === values[1] && (!values[2] || item.domain === values[2])
        ));
        return row ? [{ ...row }] : [];
      }
      if (text.includes('FROM "Website"') && text.includes("count")) {
        return [{ count: state.websites.filter((item) => item.workspaceId === values[0]).length }];
      }
      if (text.includes('FROM "Website"') && text.includes('"domain"')) {
        return state.websites.filter((item) => item.workspaceId === values[0] && item.domain === values[1]);
      }
      if (text.includes("FROM \"VisibilityUsageOperation\"") || text.includes("FROM VisibilityUsageOperation")) {
        const id = values[0];
        const workspaceId = values[1];
        return state.operations.filter((row) => row.id === id && (!workspaceId || row.workspaceId === workspaceId)).map((row) => ({ ...row }));
      }
      if (text.includes("_prisma_migrations")) {
        const name = values[0];
        return (state.migrations || []).filter((item) => (
          item.migration_name === name && item.finished_at && !item.rolled_back_at
        )).map((item) => ({ finished_at: item.finished_at }));
      }
      if (text.includes("to_regclass")) {
        if (state.reservationCatalog === false) return [{ name: null }];
        return [{ name: state.reservationCatalog === true ? "WebsiteCapacityReservation" : null }];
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
      const run = chain.then(async () => {
        const snapshot = {
          operations: state.operations.map((row) => ({ ...row })),
          periods: state.periods.map((row) => ({ ...row, periodStart: new Date(row.periodStart) })),
          reservations: state.reservations.map((row) => ({ ...row })),
          websites: state.websites.map((row) => ({ ...row })),
        };
        const inner = {
          $queryRaw: tx.$queryRaw.bind(tx),
          $executeRaw: tx.$executeRaw.bind(tx),
          visibilityUsageOperation: tx.visibilityUsageOperation,
          usagePeriod: tx.usagePeriod,
          website: tx.website,
          state: tx.state,
        };
        try {
          return await fn(inner);
        } catch (error) {
          state.operations = snapshot.operations;
          state.periods = snapshot.periods;
          state.reservations = snapshot.reservations;
          state.websites = snapshot.websites;
          throw error;
        }
      });
      chain = run.then(() => {}, () => {});
      return run;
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

test("a full workspace rejects a new-domain visibility admit before any provider call", async () => withMockedProviderExecution(async () => {
  const db = ledger();
  db.state.websites.push({ id: "site_taken", workspaceId: "ws-a", domain: "taken.example" });
  let providers = 0;
  let fetched = 0;
  const result = await runVisibilityAuditV2({
    url: "https://example.com",
    brand: "Example",
    question: "best example tool",
    idempotencyKey: KEY,
    clerkUserId: "user-a",
    workspace: { id: "ws-a", clerkUserId: "user-a" },
    entitlements: { planId: "free", isPaid: false, entitlements: { aiTestsPerMonth: 15, buyerQuestions: 5, websites: 1 } },
    usage: { aiTests: 0, audits: 0, monitoringRuns: 0 },
    prisma: db,
  }, {
    siteSignals: async () => { fetched += 1; throw new Error("fetch must not run"); },
    runAllProviders: async () => { providers += 1; throw new Error("providers must not run"); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 402);
  assert.equal(result.body.feature, "websites");
  assert.equal(fetched, 0);
  assert.equal(providers, 0);
  assert.equal(db.state.operations.length, 0);
  assert.equal(db.state.reservations.length, 0);
  assert.equal(db.state.periods[0]?.aiTestsReserved || 0, 0);
  assert.equal(db.state.websites.length, 1);
}));

test("same-domain visibility admission is allowed at full Free capacity", async () => {
  const db = ledger();
  db.state.websites.push({ id: "site_existing", workspaceId: "ws-a", domain: "example.com" });
  const prepared = await beginPaidVisibility(db, {
    workspaceId: "ws-a",
    idempotencyKey: KEY,
    fingerprint: fingerprint(),
    aiTests: 3,
    sourceUrl: "https://example.com",
    domain: "example.com",
  });
  assert.equal(prepared.operation.status, "reserved");
  assert.equal(db.state.reservations.length, 1);
  assert.equal(db.state.reservations[0].status, "held");
  assert.equal(db.state.reservations[0].websiteId, null);
  assert.equal(db.state.websites.length, 1);
  assert.equal(db.state.periods[0].aiTestsReserved, 3);
});

test("capacity rejection rolls back usage reservation and does not write a Website", async () => {
  const db = ledger();
  db.state.websites.push({ id: "site_taken", workspaceId: "ws-a", domain: "taken.example" });
  const blocked = await beginPaidVisibility(db, {
    workspaceId: "ws-a",
    idempotencyKey: KEY,
    fingerprint: fingerprint(),
    aiTests: 3,
    sourceUrl: "https://example.com",
    domain: "example.com",
  });
  assert.equal(blocked.http, 402);
  assert.equal(db.state.operations.length, 0);
  assert.equal(db.state.reservations.length, 0);
  assert.equal(db.state.periods[0]?.aiTestsReserved || 0, 0);
  assert.equal(db.state.websites.length, 1);
});

test("concurrent same-key visibility claims serialize on one reservation", async () => {
  const db = ledger();
  const first = beginPaidVisibility(db, {
    workspaceId: "ws-a", idempotencyKey: KEY, fingerprint: fingerprint(), aiTests: 3,
    sourceUrl: "https://example.com", domain: "example.com",
  });
  const second = beginPaidVisibility(db, {
    workspaceId: "ws-a", idempotencyKey: KEY, fingerprint: fingerprint(), aiTests: 3,
    sourceUrl: "https://example.com", domain: "example.com",
  });
  const [a, b] = await Promise.all([first, second]);
  const statuses = [a.operation ? "authorized" : a.replay?.payload?.usage?.billingStatus, b.operation ? "authorized" : b.replay?.payload?.usage?.billingStatus].sort();
  assert.equal(db.state.operations.length, 1);
  assert.equal(db.state.reservations.length, 1);
  assert.ok(statuses.includes("authorized"));
  assert.ok(statuses.includes("under_review") || statuses.includes("unconfirmed"));
});

test("provider start holds capacity atomically and a lost acknowledgement does not re-execute", async () => {
  const db = ledger();
  await reserveVisibilityOperation(db, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    aiTests: 3,
    requestFingerprint: fingerprint(),
  });
  db.state.reservations.push({
    id: "wcr_vis",
    workspaceId: "ws-a",
    domain: "example.com",
    sourceUrl: "https://example.com",
    purpose: "visibility",
    status: "reserved",
    idempotencyKey: KEY,
    requestFingerprint: fingerprint(),
    technicalReportId: null,
    visibilityOperationId: visibilityOperationId("ws-a", KEY),
    websiteId: null,
  });
  const first = await claimVisibilityProviderStart(db, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    requestFingerprint: fingerprint(),
  });
  assert.equal(first.status, "authorized");
  assert.equal(db.state.reservations[0].status, "held");
  const second = await claimVisibilityProviderStart(db, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    requestFingerprint: fingerprint(),
  });
  assert.equal(second.status, "under_review");
  db.$executeRaw = async () => { throw new Error("marker acknowledgement lost"); };
  const lost = await claimVisibilityProviderStart(db, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    requestFingerprint: fingerprint(),
  });
  assert.equal(lost.status, "unconfirmed");
  assert.equal(db.state.reservations[0].status, "held");
});

test("unstarted visibility release drops usage and reserved capacity together", async () => {
  const db = ledger();
  const prepared = await beginPaidVisibility(db, {
    workspaceId: "ws-a",
    idempotencyKey: OTHER_KEY,
    fingerprint: fingerprint("https://other.example", "Other", ["other question"]),
    aiTests: 3,
    sourceUrl: "https://other.example",
    domain: "other.example",
  });
  assert.equal(prepared.operation.providerStartedAt != null, true);
  const held = await releaseVisibilityOperation(db, {
    operationId: visibilityOperationId("ws-a", OTHER_KEY),
    workspaceId: "ws-a",
  });
  assert.equal(held.status, "under_review");
  assert.equal(db.state.reservations[0].status, "held");

  const unstarted = ledger();
  await reserveVisibilityOperation(unstarted, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    aiTests: 3,
    requestFingerprint: fingerprint(),
  });
  unstarted.state.reservations.push({
    id: "wcr_open",
    workspaceId: "ws-a",
    domain: "example.com",
    sourceUrl: "https://example.com",
    purpose: "visibility",
    status: "reserved",
    idempotencyKey: KEY,
    requestFingerprint: fingerprint(),
    visibilityOperationId: visibilityOperationId("ws-a", KEY),
    websiteId: null,
  });
  const released = await releaseUnstartedVisibility(unstarted, unstarted.state.operations[0]);
  assert.equal(released.status, "released");
  assert.equal(unstarted.state.periods[0].aiTestsReserved, 0);
  assert.equal(unstarted.state.reservations[0].status, "released");
});

test("historical visibility operations replay without a capacity reservation", async () => {
  const db = ledger();
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  Object.assign(db.state.operations[0], {
    status: "committed",
    auditId: "audit-hist",
    websiteId: "web-hist",
    actualAiTests: 3,
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
  });
  assert.equal(db.state.reservations.length, 0);
  let fetched = 0;
  const result = await runVisibilityAuditV2({
    url: "https://example.com",
    brand: "Example",
    question: "best example tool",
    idempotencyKey: KEY,
    clerkUserId: "user-a",
    workspace: { id: "ws-a", clerkUserId: "user-a" },
    entitlements: { planId: "free", isPaid: false, entitlements: { aiTestsPerMonth: 1, buyerQuestions: 5, websites: 0 } },
    usage: { aiTests: 1, audits: 1, monitoringRuns: 0 },
    prisma: db,
  }, {
    siteSignals: async () => { fetched += 1; throw new Error("website fetch must not run"); },
    runAllProviders: async () => { throw new Error("providers must not run"); },
  });
  assert.equal(fetched, 0);
  assert.equal(result.ok, true);
  assert.equal(result.payload.usage.billingStatus, "confirmed");
  assert.equal(db.state.reservations.length, 0);
});

test("visibility recovery releases unstarted usage and reserved capacity together", async () => {
  const db = ledger();
  const prepared = await beginPaidVisibility(db, {
    workspaceId: "ws-a",
    idempotencyKey: KEY,
    fingerprint: fingerprint(),
    aiTests: 3,
    sourceUrl: "https://example.com",
    domain: "example.com",
  });
  assert.equal(prepared.operation.providerStartedAt != null, true);
  const held = await recoverVisibilityCapacity(db, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
  });
  assert.equal(held.status, "reserved");
  assert.equal(held.blocker, "held_capacity_release_not_authorized");
  assert.equal(db.state.reservations[0].status, "held");
  assert.equal(db.state.periods[0].aiTestsReserved, 3);

  const unstarted = ledger();
  await reserveVisibilityOperation(unstarted, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    aiTests: 3,
    requestFingerprint: fingerprint(),
  });
  unstarted.state.reservations.push({
    id: "wcr_open",
    workspaceId: "ws-a",
    domain: "example.com",
    sourceUrl: "https://example.com",
    purpose: "visibility",
    status: "reserved",
    idempotencyKey: KEY,
    requestFingerprint: fingerprint(),
    visibilityOperationId: visibilityOperationId("ws-a", KEY),
    websiteId: null,
    leaseExpiresAt: new Date("2026-12-01T00:00:00.000Z"),
  });
  const live = ledger();
  await reserveVisibilityOperation(live, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    aiTests: 3,
    requestFingerprint: fingerprint(),
  });
  live.state.reservations.push({
    id: "wcr_live",
    workspaceId: "ws-a",
    domain: "example.com",
    sourceUrl: "https://example.com",
    purpose: "visibility",
    status: "reserved",
    idempotencyKey: KEY,
    requestFingerprint: fingerprint(),
    visibilityOperationId: visibilityOperationId("ws-a", KEY),
    websiteId: null,
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  const active = await recoverVisibilityCapacity(live, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
  });
  assert.equal(active.status, "reserved");
  assert.equal(active.action, "none");
  assert.equal(active.eligibility, "lease_active");
  assert.equal(live.state.reservations[0].status, "reserved");
  assert.equal(live.state.periods[0].aiTestsReserved, 3);
  const released = await recoverVisibilityCapacity(unstarted, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    now: new Date("2026-12-02T00:00:00.000Z"),
  });
  assert.equal(released.status, "released");
  assert.equal(unstarted.state.periods[0].aiTestsReserved, 0);
  assert.equal(unstarted.state.reservations[0].status, "released");
  const duplicate = await recoverVisibilityCapacity(unstarted, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
  });
  assert.equal(duplicate.status, "released");
  assert.equal(duplicate.action, "none");
});

test("visibility recovery materializes a linked audit and does not repeat providers", async () => {
  const db = ledger();
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  db.state.websites.push({ id: "web-1", workspaceId: "ws-a", domain: "example.com" });
  Object.assign(db.state.operations[0], {
    auditId: "audit-1",
    websiteId: "web-1",
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    billableAiTests: 2,
  });
  db.state.reservations.push({
    id: "wcr_held",
    workspaceId: "ws-a",
    domain: "example.com",
    sourceUrl: "https://example.com",
    purpose: "visibility",
    status: "held",
    idempotencyKey: KEY,
    requestFingerprint: fingerprint(),
    visibilityOperationId: operationId,
    websiteId: null,
  });
  const recovered = await recoverVisibilityCapacity(db, { operationId, workspaceId: "ws-a" });
  assert.equal(recovered.status, "committed");
  assert.equal(recovered.capacity, "materialized");
  assert.equal(db.state.operations[0].status, "committed");
  assert.equal(db.state.periods[0].aiTests, 2);
  assert.equal(db.state.reservations[0].status, "materialized");
  assert.equal(db.state.reservations[0].websiteId, "web-1");
  const again = await recoverVisibilityCapacity(db, { operationId, workspaceId: "ws-a" });
  assert.equal(again.status, "committed");
  assert.equal(again.capacity, "already_materialized");
  assert.equal(db.state.periods[0].aiTests, 2);
});

test("visibility recovery rejects missing new reservations, other workspaces, and unauthorized holds", async () => {
  const schemaAppliedAt = new Date("2026-12-02T12:00:00.000Z");
  const db = ledger();
  db.state.migrations = [{
    migration_name: "20261202120000_website_capacity_reservation",
    finished_at: schemaAppliedAt,
  }];
  const operationId = visibilityOperationId("ws-a", KEY);
  await reserveVisibilityOperation(db, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  Object.assign(db.state.operations[0], {
    providerStartedAt: new Date("2026-12-03T00:00:00.000Z"),
    createdAt: new Date("2026-12-03T00:00:00.000Z"),
  });
  const missing = await recoverVisibilityCapacity(db, { operationId, workspaceId: "ws-a" });
  assert.equal(missing.status, "missing_reservation");
  assert.equal(missing.eligibility, "missing_required_reservation");
  assert.equal(db.state.operations[0].status, "reserved");
  assert.equal(db.state.periods[0].aiTestsReserved, 3);

  const stolen = await recoverVisibilityCapacity(db, { operationId, workspaceId: "ws-b" });
  assert.equal(stolen.status, "not_found");

  const denied = await recordVisibilityRecoveryHold(db, {
    operationId, workspaceId: "ws-a", reviewerId: "operator-1",
    evidence: ["incident:1"], reason: "Release held capacity",
  });
  assert.equal(denied.status, "denied");
  assert.equal(db.state.operations[0].status, "reserved");

  const historical = ledger();
  historical.state.migrations = [{
    migration_name: "20261202120000_website_capacity_reservation",
    finished_at: schemaAppliedAt,
  }];
  await reserveVisibilityOperation(historical, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  historical.state.operations[0].createdAt = new Date("2026-11-01T00:00:00.000Z");
  const replay = await recoverVisibilityCapacity(historical, { operationId, workspaceId: "ws-a" });
  assert.equal(replay.status, "released");
  assert.equal(replay.eligibility, "historical_unstarted");
  assert.equal(historical.state.reservations.length, 0);
  assert.equal(historical.state.periods[0].aiTestsReserved, 0);

  const newUnstarted = ledger();
  newUnstarted.state.migrations = [{
    migration_name: "20261202120000_website_capacity_reservation",
    finished_at: schemaAppliedAt,
  }];
  await reserveVisibilityOperation(newUnstarted, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  newUnstarted.state.operations[0].createdAt = new Date("2026-12-03T00:00:00.000Z");
  const closed = await recoverVisibilityCapacity(newUnstarted, { operationId, workspaceId: "ws-a" });
  assert.equal(closed.status, "missing_reservation");
  assert.equal(closed.eligibility, "missing_required_reservation");
  assert.equal(newUnstarted.state.operations[0].status, "reserved");
  assert.equal(newUnstarted.state.periods[0].aiTestsReserved, 3);

  const startedHistorical = ledger();
  startedHistorical.state.migrations = [{
    migration_name: "20261202120000_website_capacity_reservation",
    finished_at: schemaAppliedAt,
  }];
  await reserveVisibilityOperation(startedHistorical, {
    operationId, workspaceId: "ws-a", aiTests: 3, requestFingerprint: fingerprint(),
  });
  Object.assign(startedHistorical.state.operations[0], {
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
  });
  const compatible = await recoverVisibilityCapacity(startedHistorical, { operationId, workspaceId: "ws-a" });
  assert.equal(compatible.status, "reserved");
  assert.equal(compatible.eligibility, "historical_provider_started");
  assert.equal(startedHistorical.state.operations[0].status, "reserved");
  assert.equal(startedHistorical.state.periods[0].aiTestsReserved, 3);
});

test("a valid reserved capacity is not re-admitted after occupancy fills", async () => {
  const db = ledger();
  await reserveVisibilityOperation(db, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-a",
    aiTests: 3,
    requestFingerprint: fingerprint(),
  });
  db.state.reservations.push({
    id: "wcr_keep",
    workspaceId: "ws-a",
    domain: "example.com",
    sourceUrl: "https://example.com",
    purpose: "visibility",
    status: "reserved",
    idempotencyKey: KEY,
    requestFingerprint: fingerprint(),
    visibilityOperationId: visibilityOperationId("ws-a", KEY),
    websiteId: null,
  });
  db.state.websites.push({ id: "site_taken", workspaceId: "ws-a", domain: "taken.example" });
  const prepared = await beginPaidVisibility(db, {
    workspaceId: "ws-a",
    idempotencyKey: KEY,
    fingerprint: fingerprint(),
    aiTests: 3,
    sourceUrl: "https://example.com",
    domain: "example.com",
  });
  assert.equal(prepared.operation.status, "reserved");
  assert.equal(db.state.reservations.length, 1);
  assert.equal(db.state.reservations[0].status, "held");
  assert.equal(db.state.websites.length, 1);
});

test("cross-workspace and fingerprint mismatches stay closed", async () => {
  const db = ledger();
  const prepared = await beginPaidVisibility(db, {
    workspaceId: "ws-a",
    idempotencyKey: KEY,
    fingerprint: fingerprint(),
    aiTests: 3,
    sourceUrl: "https://example.com",
    domain: "example.com",
  });
  assert.equal(prepared.operation.workspaceId, "ws-a");
  const stolen = await claimVisibilityProviderStart(db, {
    operationId: visibilityOperationId("ws-a", KEY),
    workspaceId: "ws-b",
    requestFingerprint: fingerprint(),
  });
  assert.equal(stolen.status, "conflict");
  const mismatch = await beginPaidVisibility(db, {
    workspaceId: "ws-a",
    idempotencyKey: KEY,
    fingerprint: fingerprint("https://example.com", "Changed", ["best example tool"]),
    aiTests: 3,
    sourceUrl: "https://example.com",
    domain: "example.com",
  });
  assert.equal(mismatch.http, 409);
  assert.equal(db.state.operations.length, 1);
  assert.equal(db.state.reservations.length, 1);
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
