import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  admitCapacityReservation,
  asCapacityInstant,
  assertCapacityTransaction,
  canonicalizeCapacityDomain,
  countOccupiedDomains,
  isHistoricalCapacityAbsence,
  listExpiredReservedVisibilityCapacity,
  lockWorkspaceForUpdate,
  materializeCapacityReservation,
  readLockedEntitlements,
  readOccupiedDomainCount,
  releaseCapacityReservation,
} from "../website-capacity.js";
import {
  markSubscriptionInactive,
  upsertSubscriptionFromProvider,
} from "../../billing/subscription.js";
import { PLAN_IDS } from "../../billing/plans.js";
import { parseUtcTimestamp } from "../utc-timestamp.js";

function fingerprint(value) {
  return createHash("sha256").update(String(value)).digest("hex");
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

function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

function restoreState(state, snap) {
  for (const key of Object.keys(state)) {
    state[key].splice(0, state[key].length, ...snap[key]);
  }
}

function memoryCapacityDb() {
  const state = {
    workspaces: [{ id: "ws_1", clerkUserId: "user_1" }],
    websites: [],
    subscriptions: [],
    reports: [],
    operations: [],
    reservations: [],
  };
  const sql = (strings) => (Array.isArray(strings) ? strings.join(" ") : String(strings || ""));
  const tx = {
    state,
    sqlLog: [],
    subscription: {
      async findUnique({ where }) {
        return state.subscriptions.find((row) => row.workspaceId === where.workspaceId) || null;
      },
      async upsert({ where, create, update }) {
        const existing = state.subscriptions.find((row) => row.workspaceId === where.workspaceId);
        if (!existing) {
          const row = { id: "sub_1", ...create };
          state.subscriptions.push(row);
          return { ...row };
        }
        Object.assign(existing, update);
        return { ...existing };
      },
      async update({ where, data }) {
        const row = state.subscriptions.find((item) => item.workspaceId === where.workspaceId);
        if (!row) throw new Error("missing_subscription");
        Object.assign(row, data);
        return { ...row };
      },
    },
    async $queryRaw(strings, ...values) {
      const text = sql(strings);
      tx.sqlLog.push(text);
      if (text.includes('FROM "Workspace"') && text.includes("FOR UPDATE")) {
        const row = state.workspaces.find((item) => item.id === values[0]);
        return row ? [{ id: row.id, clerkUserId: row.clerkUserId }] : [];
      }
      if (text.includes('FROM "Subscription"')) {
        const row = state.subscriptions.find((item) => item.workspaceId === values[0]);
        return row ? [{ ...row }] : [];
      }
      if (text.includes("occupancy") || (text.includes("UNION") && text.includes("WebsiteCapacityReservation"))) {
        const domains = occupiedDomains(state, values[0]);
        if (text.includes("count(*)")) return [{ occupied: domains.length }];
        return domains.map((domain) => ({ domain }));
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
      if (text.includes('FROM "TechnicalReport"')) {
        const row = state.reports.find((item) => item.id === values[0] && item.workspaceId === values[1]);
        return row ? [{ ...row }] : [];
      }
      if (text.includes('FROM "VisibilityUsageOperation"')) {
        const row = state.operations.find((item) => item.id === values[0] && item.workspaceId === values[1]);
        return row ? [{ ...row }] : [];
      }
      if (text.includes('FROM "WebsiteCapacityReservation"') && text.includes('"idempotencyKey" =')) {
        const row = state.reservations.find((item) => (
          item.workspaceId === values[0] && item.purpose === values[1] && item.idempotencyKey === values[2]
        ));
        return row ? [{ ...row }] : [];
      }
      if (text.includes('FROM "WebsiteCapacityReservation"') && text.includes('"technicalReportId"')) {
        const row = state.reservations.find((item) => (
          item.workspaceId === values[0] && item.technicalReportId === values[1] && item.purpose === "technical"
        ));
        return row ? [{ ...row }] : [];
      }
      if (text.includes('INSERT INTO "WebsiteCapacityReservation"')) {
        const [
          id, workspaceId, domain, sourceUrl, purpose, idempotencyKey, requestFingerprint,
          technicalReportId, visibilityOperationId, leaseExpiresAt,
        ] = values;
        if (state.websitesChanged) throw new Error("website_write_forbidden");
        const row = {
          id,
          workspaceId,
          domain,
          sourceUrl,
          purpose,
          status: "reserved",
          idempotencyKey,
          requestFingerprint,
          technicalReportId,
          visibilityOperationId,
          websiteId: null,
          leaseExpiresAt,
        };
        state.reservations.push(row);
        return [{ ...row }];
      }
      if (text.includes('UPDATE "WebsiteCapacityReservation"') && text.includes(`SET "status" = 'materialized'`)) {
        const [websiteId, , workspaceId, technicalReportId, fingerprint, domain] = values;
        const row = state.reservations.find((item) => (
          item.workspaceId === workspaceId && item.technicalReportId === technicalReportId
          && item.requestFingerprint === fingerprint && item.domain === domain
          && item.status === "reserved" && item.websiteId == null
        ));
        if (!row) return [];
        row.status = "materialized";
        row.websiteId = websiteId;
        row.leaseExpiresAt = null;
        return [{ ...row }];
      }
      if (text.includes('UPDATE "WebsiteCapacityReservation"') && text.includes(`SET "status" = 'released'`)) {
        const [, workspaceId, technicalReportId, fingerprint] = values;
        const row = state.reservations.find((item) => (
          item.workspaceId === workspaceId && item.technicalReportId === technicalReportId
          && item.requestFingerprint === fingerprint
          && (item.status === "reserved" || item.status === "held")
        ));
        if (!row) return [];
        row.status = "released";
        row.websiteId = null;
        row.leaseExpiresAt = null;
        return [{ ...row }];
      }
      if (text.includes('UPDATE "WebsiteCapacityReservation"') && text.includes(`SET "status" = 'reserved'`)) {
        const [leaseExpiresAt, , id, workspaceId, purpose, idempotencyKey] = values;
        const row = state.reservations.find((item) => (
          item.id === id && item.workspaceId === workspaceId && item.purpose === purpose
          && item.idempotencyKey === idempotencyKey && item.status === "released"
        ));
        if (!row) return [];
        row.status = "reserved";
        row.websiteId = null;
        row.leaseExpiresAt = leaseExpiresAt;
        return [{ ...row }];
      }
      if (text.includes('UPDATE "WebsiteCapacityReservation"')) {
        const [leaseExpiresAt, , id, workspaceId] = values;
        const row = state.reservations.find((item) => (
          item.id === id && item.workspaceId === workspaceId && item.status === "reserved"
        ));
        if (!row) return [];
        row.leaseExpiresAt = leaseExpiresAt;
        return [{ ...row }];
      }
      if (text.includes("_prisma_migrations")) {
        const name = values[0];
        return (state.migrations || []).filter((item) => (
          item.migration_name === name && item.finished_at && !item.rolled_back_at
        )).map((item) => ({ finished_at: item.finished_at }));
      }
      if (text.includes("to_regclass")) {
        if (state.reservationCatalog === false) return [{ name: null }];
        return [{ name: "WebsiteCapacityReservation" }];
      }
      if (text.includes('INSERT INTO "Website"')) throw new Error("website_write_forbidden");
      return [];
    },
  };

  const db = {
    state,
    tx,
    sqlLog: tx.sqlLog,
    subscription: tx.subscription,
    $queryRaw: (...args) => tx.$queryRaw(...args),
    async $transaction(fn) {
      const snap = cloneState(state);
      try {
        return await fn(tx);
      } catch (error) {
        restoreState(state, snap);
        throw error;
      }
    },
  };
  return db;
}

function seedTechnicalParent(state, overrides = {}) {
  const sourceUrl = overrides.sourceUrl || "https://acme.example";
  const row = {
    id: overrides.id || "tr_1",
    workspaceId: overrides.workspaceId || "ws_1",
    sourceUrl,
    idempotencyKey: overrides.idempotencyKey || "technical-key-0001",
    requestFingerprint: overrides.requestFingerprint || fingerprint(sourceUrl),
    status: "pending",
    ...overrides,
  };
  state.reports.push(row);
  return row;
}

function seedVisibilityParent(state, overrides = {}) {
  const requestFingerprint = overrides.requestFingerprint || fingerprint("https://acme.example");
  const row = {
    id: overrides.id || "vuo_1",
    workspaceId: overrides.workspaceId || "ws_1",
    purpose: "visibility",
    requestFingerprint,
    status: "reserved",
    ...overrides,
  };
  state.operations.push(row);
  return row;
}

function admitArgs(parent, extra = {}) {
  const technical = Boolean(parent.idempotencyKey);
  return {
    workspaceId: parent.workspaceId,
    domain: extra.domain || "acme.example",
    sourceUrl: extra.sourceUrl || parent.sourceUrl || "https://acme.example",
    purpose: technical ? "technical" : "visibility",
    idempotencyKey: extra.idempotencyKey || parent.idempotencyKey || "visibility-key-0001",
    requestFingerprint: extra.requestFingerprint || parent.requestFingerprint,
    technicalReportId: technical ? parent.id : null,
    visibilityOperationId: technical ? null : parent.id,
    now: extra.now || new Date("2026-12-02T12:00:00.000Z"),
    ...extra,
  };
}

test("canonical domains strip www and reject ports", () => {
  assert.equal(canonicalizeCapacityDomain("WWW.Acme.Example"), "acme.example");
  assert.equal(canonicalizeCapacityDomain("https://www.acme.example/path"), "acme.example");
  assert.equal(canonicalizeCapacityDomain("acme.example:443"), null);
  assert.equal(canonicalizeCapacityDomain("https://127.0.0.1/path"), null);
  assert.equal(canonicalizeCapacityDomain("https://localhost"), null);
  assert.equal(canonicalizeCapacityDomain("ftp://acme.example"), null);
  assert.equal(canonicalizeCapacityDomain("https://user:pass@acme.example"), null);
  assert.equal(canonicalizeCapacityDomain("https://acmefoods.com/shop"), "acmefoods.com");
});

test("distinct occupancy unions websites with reserved and held domains only", async () => {
  const db = memoryCapacityDb();
  db.state.websites.push({ id: "site_1", workspaceId: "ws_1", domain: "A.example" });
  db.state.reservations.push(
    { workspaceId: "ws_1", domain: "a.example", status: "reserved" },
    { workspaceId: "ws_1", domain: "b.example", status: "held" },
    { workspaceId: "ws_1", domain: "c.example", status: "released" },
    { workspaceId: "ws_1", domain: "d.example", status: "materialized" },
  );
  assert.equal(await countOccupiedDomains(db, "ws_1"), 2);
  assert.equal(await readOccupiedDomainCount(db, "ws_1", 99), 2);
  assert.equal(await readOccupiedDomainCount({
    $queryRaw: async (strings) => {
      const text = Array.isArray(strings) ? strings.join(" ") : String(strings);
      if (text.includes("to_regclass")) return [{ name: null }];
      if (text.includes("_prisma_migrations")) return [];
      if (text.includes("UNION") || text.includes("WebsiteCapacityReservation")) {
        throw new Error("missing table");
      }
      if (text.includes('FROM "Website"') && text.includes("count")) return [{ count: 4 }];
      throw new Error("missing table");
    },
  }, "ws_1", 9), 4);
  await assert.rejects(() => readOccupiedDomainCount({
    $queryRaw: async (strings) => {
      const text = Array.isArray(strings) ? strings.join(" ") : String(strings);
      if (text.includes("to_regclass")) return [{ name: "WebsiteCapacityReservation" }];
      throw new Error("occupancy failed");
    },
  }, "ws_1", 4), /occupancy failed/);
  await assert.rejects(() => readOccupiedDomainCount({
    $queryRaw: async () => { throw new Error("catalog probe failed"); },
  }, "ws_1", 4), /catalog probe failed/);
  await assert.rejects(() => readOccupiedDomainCount({
    $queryRaw: async (strings) => {
      const text = Array.isArray(strings) ? strings.join(" ") : String(strings);
      if (text.includes("_prisma_migrations")) {
        return [{ finished_at: new Date("2026-12-02T12:00:00.000Z") }];
      }
      const error = new Error('relation "WebsiteCapacityReservation" does not exist');
      error.code = "42P01";
      throw error;
    },
  }, "ws_1", 4), { code: "capacity_catalog_inconsistent" });
  await assert.rejects(() => readOccupiedDomainCount({
    $queryRaw: async (strings) => {
      const text = Array.isArray(strings) ? strings.join(" ") : String(strings);
      if (text.includes("_prisma_migrations")) throw new Error("history unreadable");
      const error = new Error('relation "WebsiteCapacityReservation" does not exist');
      error.code = "42P01";
      throw error;
    },
  }, "ws_1", 4), { code: "capacity_catalog_inconsistent" });
  assert.equal(isHistoricalCapacityAbsence({ createdAt: new Date("2026-11-01T00:00:00.000Z") }), true);
  assert.equal(isHistoricalCapacityAbsence({
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
    schemaAppliedAt: new Date("2026-12-02T12:00:00.000Z"),
  }), true);
  assert.equal(isHistoricalCapacityAbsence({
    createdAt: new Date("2026-12-03T00:00:00.000Z"),
    schemaAppliedAt: new Date("2026-12-02T12:00:00.000Z"),
  }), false);
  assert.equal(isHistoricalCapacityAbsence({
    createdAt: null,
    schemaAppliedAt: new Date("2026-12-02T12:00:00.000Z"),
  }), false);
  assert.equal(isHistoricalCapacityAbsence({
    createdAt: new Date("2026-12-02T12:00:00.000Z"),
    schemaAppliedAt: new Date("2026-12-02T12:00:00.000Z"),
  }), false);
  assert.equal(isHistoricalCapacityAbsence({
    createdAt: "2026-11-01 00:00:00.000",
    schemaAppliedAt: "2026-12-02 12:00:00.000",
  }), true);
  assert.equal(isHistoricalCapacityAbsence({
    createdAt: "2026-12-03 00:00:00.000",
    schemaAppliedAt: "2026-12-02 12:00:00.000",
  }), false);
  assert.equal(isHistoricalCapacityAbsence({
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
    schemaAppliedAt: new Date("invalid"),
  }), false);
  assert.equal(asCapacityInstant("2026-12-02 12:00:00.000")?.toISOString(), "2026-12-02T12:00:00.000Z");
  db.state.reservations.push({
    id: "wcr_expired", workspaceId: "ws_1", domain: "gone.example", purpose: "visibility",
    status: "reserved", visibilityOperationId: "vuo_expired", leaseExpiresAt: new Date("2026-12-01T00:00:00Z"),
  });
  const expired = await listExpiredReservedVisibilityCapacity(db, {
    workspaceId: "ws_1", now: new Date("2026-12-01T00:02:00Z"), take: 20,
  });
  assert.equal(expired.length, 1);
  assert.equal(expired[0].visibilityOperationId, "vuo_expired");
  db.state.reservations.find((item) => item.id === "wcr_expired").status = "held";
  db.state.reservations.find((item) => item.id === "wcr_expired").leaseExpiresAt = null;
  assert.equal((await listExpiredReservedVisibilityCapacity(db, {
    workspaceId: "ws_1", now: new Date("2026-12-01T00:03:00Z"), take: 20,
  })).length, 0);
});

test("visibility parent admission does not create a Website", async () => {
  const db = memoryCapacityDb();
  const parent = seedVisibilityParent(db.state);
  const admitted = await admitCapacityReservation(db.tx, admitArgs(parent, {
    idempotencyKey: "visibility-key-0001",
  }));
  assert.equal(admitted.ok, true);
  assert.equal(admitted.reservation.purpose, "visibility");
  assert.equal(admitted.reservation.visibilityOperationId, "vuo_1");
  assert.equal(admitted.reservation.technicalReportId, null);
  assert.equal(db.state.websites.length, 0);
});

test("same-domain reuse is allowed at full Free capacity without creating a Website", async () => {
  const db = memoryCapacityDb();
  db.state.websites.push({ id: "site_1", workspaceId: "ws_1", domain: "acme.example" });
  const parent = seedTechnicalParent(db.state, { idempotencyKey: "technical-key-0002" });
  const admitted = await admitCapacityReservation(db.tx, admitArgs(parent));
  assert.equal(admitted.ok, true);
  assert.equal(admitted.created, true);
  assert.equal(admitted.reused, true);
  assert.equal(admitted.reservation.websiteId, null);
  assert.equal(db.state.websites.length, 1);
  assert.equal(db.state.reservations.length, 1);
  assert.equal(await countOccupiedDomains(db, "ws_1"), 1);
});

test("a new domain is rejected at full Free capacity", async () => {
  const db = memoryCapacityDb();
  db.state.websites.push({ id: "site_1", workspaceId: "ws_1", domain: "taken.example" });
  const parent = seedTechnicalParent(db.state, { sourceUrl: "https://other.example", requestFingerprint: fingerprint("https://other.example") });
  const admitted = await admitCapacityReservation(db.tx, admitArgs(parent, {
    domain: "other.example",
    sourceUrl: "https://other.example",
  }));
  assert.equal(admitted.ok, false);
  assert.equal(admitted.status, 402);
  assert.equal(admitted.body.feature, "websites");
  assert.equal(db.state.reservations.length, 0);
  assert.equal(db.state.websites.length, 1);
});

test("parent identity mismatch and cross-workspace parents are rejected", async () => {
  const db = memoryCapacityDb();
  db.state.workspaces.push({ id: "ws_2", clerkUserId: "user_2" });
  const parent = seedTechnicalParent(db.state);
  const mismatch = await admitCapacityReservation(db.tx, admitArgs(parent, {
    requestFingerprint: fingerprint("https://other.example"),
  }));
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, 409);
  const cross = await admitCapacityReservation(db.tx, admitArgs(parent, { workspaceId: "ws_2" }));
  assert.equal(cross.ok, false);
  assert.equal(cross.status, 404);
  assert.equal(db.state.reservations.length, 0);
});

test("a missing Subscription is Free and a fresh Pro read raises the slot limit", async () => {
  const db = memoryCapacityDb();
  const locked = await lockWorkspaceForUpdate(db, "ws_1");
  const missing = await readLockedEntitlements(db, "ws_1", new Date("2026-12-02T12:00:00.000Z"));
  assert.equal(locked.id, "ws_1");
  assert.equal(missing.subscription, null);
  assert.equal(missing.entitlements.planId, PLAN_IDS.FREE);
  assert.equal(missing.entitlements.entitlements.websites, 1);

  db.state.subscriptions.push({
    workspaceId: "ws_1",
    plan: "pro",
    status: "active",
    provider: "paddle",
    providerSubscriptionId: "sub_live",
    currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
    cancelAtPeriodEnd: false,
  });
  const paid = await readLockedEntitlements(db, "ws_1", new Date("2026-12-02T12:00:00.000Z"));
  assert.equal(paid.entitlements.planId, PLAN_IDS.PRO);
  assert.equal(paid.entitlements.entitlements.websites, 3);

  db.state.websites.push(
    { id: "site_1", workspaceId: "ws_1", domain: "one.example" },
    { id: "site_2", workspaceId: "ws_1", domain: "two.example" },
  );
  const parent = seedTechnicalParent(db.state, {
    sourceUrl: "https://three.example",
    requestFingerprint: fingerprint("https://three.example"),
  });
  const admitted = await admitCapacityReservation(db.tx, admitArgs(parent, {
    domain: "three.example",
    sourceUrl: "https://three.example",
  }));
  assert.equal(admitted.ok, true);
  assert.equal(admitted.reused, false);
});

test("transaction rollback drops the reservation and never writes a Website", async () => {
  const db = memoryCapacityDb();
  const parent = seedTechnicalParent(db.state);
  await assert.rejects(() => db.$transaction(async (inner) => {
    const admitted = await admitCapacityReservation(inner, admitArgs(parent));
    assert.equal(admitted.ok, true);
    throw new Error("forced_rollback");
  }), /forced_rollback/);
  assert.equal(db.state.reservations.length, 0);
  assert.equal(db.state.websites.length, 0);
  assert.equal(db.state.reports.length, 1);
});

test("a reserved reservation is reused after a downgrade without re-admission", async () => {
  const db = memoryCapacityDb();
  const parent = seedTechnicalParent(db.state);
  const first = await admitCapacityReservation(db.tx, admitArgs(parent));
  assert.equal(first.ok, true);
  db.state.websites.push({ id: "site_other", workspaceId: "ws_1", domain: "taken.example" });
  const reused = await admitCapacityReservation(db.tx, admitArgs(parent));
  assert.equal(reused.ok, true);
  assert.equal(reused.created, false);
  assert.equal(reused.reservation.id, first.reservation.id);
  assert.equal(reused.reservation.status, "reserved");
  assert.equal(db.state.reservations.length, 1);
});

test("a released reservation must reacquire occupancy and cannot bypass a full workspace", async () => {
  const db = memoryCapacityDb();
  const parent = seedTechnicalParent(db.state);
  const first = await admitCapacityReservation(db.tx, admitArgs(parent));
  const released = await releaseCapacityReservation(db.tx, {
    workspaceId: "ws_1",
    technicalReportId: parent.id,
    requestFingerprint: parent.requestFingerprint,
    now: new Date("2026-12-02T12:01:00.000Z"),
  });
  assert.equal(released.status, "released");
  assert.equal(await countOccupiedDomains(db, "ws_1"), 0);

  db.state.websites.push({ id: "site_other", workspaceId: "ws_1", domain: "taken.example" });
  const blocked = await admitCapacityReservation(db.tx, admitArgs(parent));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 402);
  assert.equal(db.state.reservations[0].status, "released");

  db.state.websites.splice(0, db.state.websites.length);
  const reacquired = await admitCapacityReservation(db.tx, admitArgs(parent));
  assert.equal(reacquired.ok, true);
  assert.equal(reacquired.reacquired, true);
  assert.equal(reacquired.reservation.status, "reserved");
  assert.equal(reacquired.reservation.id, first.reservation.id);
});

test("materialize attaches a Website id and release ignores a stale fingerprint", async () => {
  const db = memoryCapacityDb();
  const parent = seedTechnicalParent(db.state);
  await admitCapacityReservation(db.tx, admitArgs(parent));
  const materialized = await materializeCapacityReservation(db.tx, {
    workspaceId: "ws_1",
    technicalReportId: parent.id,
    websiteId: "site_1",
    requestFingerprint: parent.requestFingerprint,
    domain: "acme.example",
    now: new Date("2026-12-02T12:02:00.000Z"),
  });
  assert.equal(materialized.status, "materialized");
  assert.equal(materialized.websiteId, "site_1");
  const stale = await releaseCapacityReservation(db.tx, {
    workspaceId: "ws_1",
    technicalReportId: parent.id,
    requestFingerprint: fingerprint("https://other.example"),
    now: new Date("2026-12-02T12:03:00.000Z"),
  });
  assert.equal(stale, null);
  assert.equal(db.state.reservations[0].status, "materialized");
});

test("standalone clients cannot create orphan reservations", async () => {
  const db = memoryCapacityDb();
  assert.throws(() => assertCapacityTransaction(db), /standalone database client/);
  await assert.rejects(
    () => admitCapacityReservation(db, admitArgs(seedTechnicalParent(db.state))),
    /standalone database client/,
  );
  assert.equal(db.state.reservations.length, 0);
});

test("Workspace is locked before reservation insert and Website SQL is absent", async () => {
  const db = memoryCapacityDb();
  const parent = seedTechnicalParent(db.state);
  await admitCapacityReservation(db.tx, admitArgs(parent));
  const workspace = db.sqlLog.findIndex((item) => item.includes('FROM "Workspace"') && item.includes("FOR UPDATE"));
  const insert = db.sqlLog.findIndex((item) => item.includes('INSERT INTO "WebsiteCapacityReservation"'));
  assert.ok(workspace >= 0 && insert > workspace);
  assert.equal(db.sqlLog.some((item) => item.includes('INSERT INTO "Website"')), false);
  assert.equal(db.sqlLog.some((item) => item.includes("pg_advisory")), false);
});

test("missing Subscription writes stay null and Workspace is locked first", async () => {
  const db = memoryCapacityDb();
  const inactive = await markSubscriptionInactive(db, "ws_1", "expired");
  assert.equal(inactive, null);
  assert.equal(db.state.subscriptions.length, 0);
  const created = await upsertSubscriptionFromProvider(db, {
    workspaceId: "ws_1",
    plan: PLAN_IDS.PRO,
    status: "active",
    provider: "paddle",
    providerSubscriptionId: "sub_new",
    currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
  });
  assert.equal(created.providerSubscriptionId, "sub_new");
  const workspace = db.sqlLog.findIndex((item) => item.includes('FROM "Workspace"') && item.includes("FOR UPDATE"));
  assert.ok(workspace >= 0);
});

test("monitoring claim still takes usage advisory after its parent row, not Workspace FOR UPDATE", () => {
  const execution = readFileSync("lib/monitoring/execution.js", "utf8");
  const reservation = readFileSync("lib/billing/visibility-reservation.js", "utf8");
  const persist = readFileSync("lib/db/persist.js", "utf8");
  const capacity = readFileSync("lib/db/website-capacity.js", "utf8");
  const durable = readFileSync("lib/billing/visibility-durable.js", "utf8");
  const monitorLock = execution.indexOf('SELECT "id" FROM "Monitoring"');
  const reserveCall = execution.indexOf("await reserveLinkedOperation");
  assert.ok(monitorLock >= 0 && reserveCall > monitorLock);
  assert.equal(execution.includes('FROM "Workspace"'), false);
  assert.match(reservation, /pg_advisory_xact_lock\(hashtextextended\(\$\{operationId\}, 0\)\)/);
  assert.match(reservation, /pg_advisory_xact_lock\(hashtextextended\(\$\{workspaceId\}, 1\)\)/);
  const insertReservation = reservation.slice(
    reservation.indexOf("async function insertReservation"),
    reservation.indexOf("export async function applyUnstartedVisibilityRelease"),
  );
  assert.equal(insertReservation.includes("lockWorkspaceForUpdate"), false);
  assert.equal(insertReservation.includes("FOR UPDATE"), false);
  assert.match(persist, /FROM "Monitoring" WHERE "id" = \$\{monitoringId\} FOR UPDATE/);
  assert.match(persist, /FROM "MonitoringExecution" WHERE "id" = \$\{executionId\} AND "workspaceId" = \$\{workspaceId\} FOR UPDATE/);
  assert.ok(persist.lastIndexOf("allocateOwnedWebsite") > persist.indexOf('FROM "MonitoringExecution"'));
  assert.equal(capacity.includes("pg_advisory"), false);
  const admitFn = durable.slice(
    durable.indexOf("async function admitPaidVisibility"),
    durable.indexOf("export async function beginPaidVisibility"),
  );
  const workspaceLock = admitFn.indexOf("lockWorkspaceForUpdate");
  const usageReserve = admitFn.indexOf("reserveLinkedOperation");
  const capacityAdmit = admitFn.indexOf("admitCapacityReservation");
  assert.ok(workspaceLock >= 0 && usageReserve > workspaceLock && capacityAdmit > usageReserve);
  const recovery = readFileSync("lib/billing/visibility-capacity-recovery.js", "utf8");
  const technical = readFileSync("lib/technical-report/report.js", "utf8");
  const recoverVis = recovery.slice(
    recovery.indexOf("export async function recoverVisibilityCapacity"),
  );
  assert.ok(recoverVis.indexOf("lockWorkspaceForUpdate") < recoverVis.indexOf("FOR UPDATE"));
  assert.equal(recoverVis.includes("pg_advisory"), false);
  assert.match(recoverVis, /"createdAt"/);
  assert.match(recovery, /isHistoricalCapacityAbsence/);
  const recoverTech = technical.slice(
    technical.indexOf("export async function recoverExpiredTechnicalReport"),
  );
  assert.ok(recoverTech.indexOf("lockWorkspaceForUpdate") < recoverTech.indexOf("loadReportById"));
  assert.match(recoverTech, /fence: report\.executionFence/);
  const claimFn = technical.slice(
    technical.indexOf("export async function claimTechnicalReport"),
    technical.indexOf("function leaseIsLive"),
  );
  assert.ok(claimFn.indexOf("recoverAbandonedVisibilityCapacity") < claimFn.indexOf("recoverAbandonedTechnicalCapacity"));
  assert.ok(claimFn.indexOf("recoverAbandonedTechnicalCapacity") < claimFn.indexOf("return await db.$transaction"));
  assert.match(capacity, /to_regclass/);
  assert.match(capacity, /present !== false/);
  assert.match(capacity, /capacity_catalog_inconsistent/);
  assert.match(capacity, /assertSchema24CapacityAbsence/);
  assert.match(recovery, /lease_active/);
  assert.match(recovery, /lease_unreadable/);
});
