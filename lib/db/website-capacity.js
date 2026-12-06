/**
 * Shared website-capacity reservation engine.
 *
 * Occupancy is the distinct union of Website domains and reserved/held
 * capacity domains. Released and materialized rows do not occupy on their
 * own; materialized sites occupy through Website.
 *
 * Lock protocol (this module):
 *   Workspace FOR UPDATE → fresh Subscription read → occupancy → INSERT
 *   reservation. Never takes usage advisory locks. Never inserts Website.
 *
 * Callers must pass the same transaction that already inserted the durable
 * parent (TechnicalReport or VisibilityUsageOperation). This module refuses
 * a standalone Prisma client so it cannot commit an orphan reservation.
 *
 * Caller lock order (do not invert):
 *   Visibility admit: Workspace FOR UPDATE → usage advisory → INSERT VUO
 *     → this module re-takes Workspace FOR UPDATE in the same transaction
 *     → occupancy → INSERT reservation. insertReservation never locks
 *     Workspace.
 *   Monitoring claim: Monitoring FOR UPDATE → INSERT execution
 *     (Workspace KEY SHARE via FK) → usage advisory. Capacity never joins
 *     that graph.
 *   Recovery: Workspace FOR UPDATE → parent FOR UPDATE → capacity.
 *
 * Occupancy after schema 25 must use the Website UNION reservation query.
 * Website-only fallback is allowed only when migration 25 is not applied
 * and WebsiteCapacityReservation is absent from the catalog. Applied
 * migration 25 with a missing table is fail-closed.
 */
import { randomBytes } from "node:crypto";
import { validateStoreUrl } from "../scan/store-url.js";
import { checkWebsiteSlots } from "../billing/gates.js";
import { getEntitlements } from "../billing/entitlements.js";
import { MIGRATION_25 } from "./migration-checksum.js";
import { parseUtcTimestamp, utcTimestamp } from "./utc-timestamp.js";

export const CAPACITY_LEASE_MS = 90 * 1000;
export const CAPACITY_ID_PREFIX = "wcr_";
export const CAPACITY_KEY = /^[A-Za-z0-9_-]{16,80}$/;
export const CAPACITY_FINGERPRINT = /^[a-f0-9]{64}$/;
export const CAPACITY_PURPOSES = Object.freeze(["technical", "visibility"]);
export const CAPACITY_OCCUPYING_STATUSES = Object.freeze(["reserved", "held"]);
export const CUSTOMER_CAPACITY_RECOVERY_TAKE = 20;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

/**
 * Compare occupancy and migration stamps as UTC instants. Prisma Date values
 * are used as-is. Naive `timestamp(3)` text is parsed as UTC. Unreadable
 * values return undefined so callers fail closed after schema 25.
 */
export function asCapacityInstant(value) {
  if (value == null || value === "") return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value : undefined;
  }
  try {
    return parseUtcTimestamp(value);
  } catch {
    const text = String(value);
    if (/^\d{4}-\d{2}-\d{2}T/.test(text) || /Z$/.test(text) || /[+-]\d{2}:\d{2}$/.test(text)) {
      const parsed = new Date(text);
      return Number.isFinite(parsed.getTime()) ? parsed : undefined;
    }
    return undefined;
  }
}

export function assertCapacityTransaction(tx) {
  if (!tx || typeof tx.$queryRaw !== "function") {
    fail("CAPACITY_TX_REQUIRED", "Capacity admission requires the caller's transaction.");
  }
  if (typeof tx.$transaction === "function") {
    fail("CAPACITY_TX_REQUIRED", "Capacity admission refuses a standalone database client.");
  }
}

export function canonicalizeCapacityDomain(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  if (raw.includes("://")) {
    const validated = validateStoreUrl(raw);
    if (!validated.ok || validated.domain.includes(":")) return null;
    return validated.domain;
  }
  if (raw.includes(":") || raw.includes("/")) return null;
  const host = raw.replace(/^www\./i, "").toLowerCase();
  if (!host || host.length > 253) return null;
  return host;
}

function newReservationId() {
  return `${CAPACITY_ID_PREFIX}${randomBytes(16).toString("hex")}`;
}

function leaseEnd(now) {
  return new Date(now.getTime() + CAPACITY_LEASE_MS);
}

/**
 * Workspace row lock. Subscription FOR UPDATE cannot lock a missing row, so
 * every subscription write and capacity admit takes Workspace first.
 */
export async function lockWorkspaceForUpdate(tx, workspaceId) {
  if (!tx || typeof tx.$queryRaw !== "function" || typeof workspaceId !== "string" || !workspaceId) {
    fail("CAPACITY_TX_REQUIRED", "Workspace locking requires a transaction and workspace id.");
  }
  const rows = await tx.$queryRaw`
    SELECT "id", "clerkUserId" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE
  `;
  return rows[0] || null;
}

export async function readLockedSubscription(tx, workspaceId) {
  const rows = await tx.$queryRaw`
    SELECT "workspaceId", "plan", "status", "provider", "providerSubscriptionId",
           "currentPeriodEnd", "cancelAtPeriodEnd"
    FROM "Subscription"
    WHERE "workspaceId" = ${workspaceId}
  `;
  return rows[0] || null;
}

/**
 * Fresh server-side entitlements under the Workspace lock.
 * A missing Subscription is Free. This never inserts a dummy row.
 */
export async function readLockedEntitlements(tx, workspaceId, now = new Date()) {
  const subscription = await readLockedSubscription(tx, workspaceId);
  return {
    subscription,
    entitlements: getEntitlements(subscription, { now }),
  };
}

export async function listOccupiedDomains(tx, workspaceId) {
  const rows = await tx.$queryRaw`
    SELECT occupancy.domain AS domain FROM (
      SELECT lower("domain") AS domain
      FROM "Website"
      WHERE "workspaceId" = ${workspaceId}
      UNION
      SELECT "domain"
      FROM "WebsiteCapacityReservation"
      WHERE "workspaceId" = ${workspaceId}
        AND "status" IN ('reserved', 'held')
    ) occupancy
  `;
  return rows.map((row) => String(row.domain));
}

export async function countOccupiedDomains(tx, workspaceId) {
  const [row] = await tx.$queryRaw`
    SELECT count(*)::int AS occupied FROM (
      SELECT lower("domain") AS domain
      FROM "Website"
      WHERE "workspaceId" = ${workspaceId}
      UNION
      SELECT "domain"
      FROM "WebsiteCapacityReservation"
      WHERE "workspaceId" = ${workspaceId}
        AND "status" IN ('reserved', 'held')
    ) occupancy
  `;
  return Number(row?.occupied || 0);
}

/**
 * True when migration 25 created WebsiteCapacityReservation. Null means the
 * catalog probe itself failed, so callers must not treat the table as absent.
 */
export async function reservationCatalogPresent(tx) {
  if (typeof tx?.$queryRaw !== "function") return false;
  try {
    const rows = await tx.$queryRaw`SELECT to_regclass('public."WebsiteCapacityReservation"') AS name`;
    return Boolean(rows[0]?.name);
  } catch {
    return null;
  }
}

/**
 * Missing reservation is historical only when schema 25 is not applied or
 * the parent row was created strictly before schema 25 committed. Trusted
 * `_prisma_migrations.finished_at` and parent createdAt are compared as UTC.
 * Equal/unknown/unreadable timestamps fail closed after schema 25.
 */
export function isHistoricalCapacityAbsence({ createdAt, schemaAppliedAt } = {}) {
  if (schemaAppliedAt == null) return true;
  const applied = asCapacityInstant(schemaAppliedAt);
  if (!applied) return false;
  const created = asCapacityInstant(createdAt);
  if (!created) return false;
  return created.getTime() < applied.getTime();
}

export async function readCapacitySchemaAppliedAt(tx) {
  if (typeof tx?.$queryRaw !== "function") return null;
  const rows = await tx.$queryRaw`
    SELECT "finished_at" AS finished_at
    FROM "_prisma_migrations"
    WHERE "migration_name" = ${MIGRATION_25}
      AND "finished_at" IS NOT NULL
      AND "rolled_back_at" IS NULL
      AND "applied_steps_count" = 1
  `;
  const stamp = rows[0]?.finished_at;
  if (stamp == null || stamp === "") return null;
  const applied = asCapacityInstant(stamp);
  if (!applied) {
    const error = new TypeError("capacity_schema_applied_at_unreadable");
    error.code = "capacity_schema_applied_at_unreadable";
    throw error;
  }
  return applied;
}

/**
 * Read-only occupancy for billing display. Released and materialized rows
 * do not occupy; materialized sites occupy through Website. Schema-24
 * catalogs without WebsiteCapacityReservation fall back to Website count,
 * so reserved occupancy is invisible until migration 25. Applied schema 25
 * with a missing table, or unreadable migration history, is fail-closed.
 * Held visibility capacity stays occupied until materialize; customer
 * recovery never auto-releases it.
 */
function isMissingReservationRelation(error) {
  if (String(error?.code || "") === "42P01") return true;
  const message = String(error?.message || "");
  return /WebsiteCapacityReservation/i.test(message) && /does not exist/i.test(message);
}

function catalogInconsistent(cause) {
  const error = new Error("capacity_catalog_inconsistent");
  error.code = "capacity_catalog_inconsistent";
  error.cause = cause;
  return error;
}

/**
 * Website-only occupancy is authorized only for schema 24. Migration 25
 * applied with a missing reservation table, or unreadable history, fails closed.
 */
export async function assertSchema24CapacityAbsence(tx, occupancyError) {
  if (!isMissingReservationRelation(occupancyError)) {
    const present = await reservationCatalogPresent(tx);
    if (present !== false) throw occupancyError;
  }
  let schemaAppliedAt;
  try {
    schemaAppliedAt = await readCapacitySchemaAppliedAt(tx);
  } catch (historyError) {
    throw catalogInconsistent(historyError);
  }
  if (schemaAppliedAt) throw catalogInconsistent(occupancyError);
}

export async function readOccupiedDomainCount(db, workspaceId, fallback = 0) {
  const fallbackCount = Number(fallback) || 0;
  if (!workspaceId || typeof db?.$queryRaw !== "function") return fallbackCount;
  try {
    return await countOccupiedDomains(db, workspaceId);
  } catch (error) {
    await assertSchema24CapacityAbsence(db, error);
    try {
      const [counted] = await db.$queryRaw`
        SELECT count(*)::int AS count FROM "Website" WHERE "workspaceId" = ${workspaceId}
      `;
      return Number(counted?.count || fallbackCount);
    } catch {
      return fallbackCount;
    }
  }
}

/**
 * Bounded, workspace-scoped inspection of expired reserved visibility
 * capacity. Held rows have a null lease and are never listed. This is
 * read-only; callers that recover must use an authenticated POST path.
 */
export async function listExpiredReservedVisibilityCapacity(db, {
  workspaceId,
  now = new Date(),
  take = CUSTOMER_CAPACITY_RECOVERY_TAKE,
} = {}) {
  if (typeof workspaceId !== "string" || !workspaceId
      || !Number.isSafeInteger(take) || take < 1 || take > CUSTOMER_CAPACITY_RECOVERY_TAKE) {
    throw new TypeError("Invalid expired visibility capacity inspection request");
  }
  return db.$queryRaw`
    SELECT "id", "workspaceId", "visibilityOperationId", "status", "leaseExpiresAt", "requestFingerprint"
    FROM "WebsiteCapacityReservation"
    WHERE "workspaceId" = ${workspaceId}
      AND "purpose" = 'visibility'
      AND "status" = 'reserved'
      AND "leaseExpiresAt" IS NOT NULL
      AND "leaseExpiresAt" <= ${utcTimestamp(now)}::timestamp(3)
    ORDER BY "leaseExpiresAt" ASC, "id" ASC
    LIMIT ${take}
  `;
}

async function loadTechnicalParent(tx, workspaceId, technicalReportId) {
  const rows = await tx.$queryRaw`
    SELECT "id", "workspaceId", "sourceUrl", "idempotencyKey", "requestFingerprint", "status"
    FROM "TechnicalReport"
    WHERE "id" = ${technicalReportId} AND "workspaceId" = ${workspaceId}
  `;
  return rows[0] || null;
}

async function loadVisibilityParent(tx, workspaceId, visibilityOperationId) {
  const rows = await tx.$queryRaw`
    SELECT "id", "workspaceId", "purpose", "requestFingerprint", "status"
    FROM "VisibilityUsageOperation"
    WHERE "id" = ${visibilityOperationId} AND "workspaceId" = ${workspaceId}
  `;
  return rows[0] || null;
}

async function loadReservationIdentity(tx, workspaceId, purpose, idempotencyKey) {
  const rows = await tx.$queryRaw`
    SELECT "id", "workspaceId", "domain", "sourceUrl", "purpose", "status",
           "idempotencyKey", "requestFingerprint", "technicalReportId",
           "visibilityOperationId", "websiteId", "leaseExpiresAt"
    FROM "WebsiteCapacityReservation"
    WHERE "workspaceId" = ${workspaceId}
      AND "purpose" = ${purpose}
      AND "idempotencyKey" = ${idempotencyKey}
  `;
  return rows[0] || null;
}

function parentMatches(input, parent, domain) {
  if (!parent) return false;
  if (parent.workspaceId !== input.workspaceId) return false;
  if (parent.requestFingerprint !== input.requestFingerprint) return false;
  if (input.purpose === "technical") {
    if (parent.idempotencyKey !== input.idempotencyKey) return false;
    const parentDomain = canonicalizeCapacityDomain(parent.sourceUrl);
    if (!parentDomain || parentDomain !== domain) return false;
    return true;
  }
  return parent.purpose === "visibility";
}

function reservationMatches(row, input, domain) {
  return row.workspaceId === input.workspaceId
    && row.purpose === input.purpose
    && row.idempotencyKey === input.idempotencyKey
    && row.requestFingerprint === input.requestFingerprint
    && row.domain === domain
    && row.sourceUrl === input.sourceUrl
    && (row.technicalReportId || null) === (input.technicalReportId || null)
    && (row.visibilityOperationId || null) === (input.visibilityOperationId || null);
}

function rejected(status, body) {
  return { ok: false, status, body };
}

/**
 * Admit a parent-linked capacity reservation on the caller's transaction.
 * Same-domain occupancy reuses the slot. A new domain at the limit is 402.
 * Does not insert Website rows.
 */
export async function admitCapacityReservation(tx, input) {
  assertCapacityTransaction(tx);
  const workspaceId = String(input?.workspaceId || "");
  const purpose = String(input?.purpose || "");
  const idempotencyKey = String(input?.idempotencyKey || "");
  const requestFingerprint = String(input?.requestFingerprint || "");
  const sourceUrl = String(input?.sourceUrl || "").trim();
  const now = input?.now instanceof Date ? input.now : new Date();
  const technicalReportId = input?.technicalReportId || null;
  const visibilityOperationId = input?.visibilityOperationId || null;

  if (!workspaceId || !CAPACITY_PURPOSES.includes(purpose) || !CAPACITY_KEY.test(idempotencyKey)
      || !CAPACITY_FINGERPRINT.test(requestFingerprint) || !sourceUrl) {
    fail("CAPACITY_IDENTITY_INVALID", "Invalid capacity reservation identity.");
  }
  if (purpose === "technical") {
    if (!technicalReportId || visibilityOperationId) fail("CAPACITY_PARENT_INVALID", "Technical capacity requires a technical report parent.");
  } else if (!visibilityOperationId || technicalReportId) {
    fail("CAPACITY_PARENT_INVALID", "Visibility capacity requires a visibility operation parent.");
  }

  const domain = canonicalizeCapacityDomain(input?.domain || sourceUrl);
  if (!domain) return rejected(422, { error: "Invalid capacity domain." });

  const locked = await lockWorkspaceForUpdate(tx, workspaceId);
  if (!locked) return rejected(404, { error: "Workspace not found." });

  const parent = purpose === "technical"
    ? await loadTechnicalParent(tx, workspaceId, technicalReportId)
    : await loadVisibilityParent(tx, workspaceId, visibilityOperationId);
  if (!parent) return rejected(404, { error: "Capacity parent not found." });
  if (parent.workspaceId !== workspaceId) return rejected(404, { error: "Capacity parent not found." });
  if (!parentMatches({ ...input, workspaceId, purpose, idempotencyKey, requestFingerprint }, parent, domain)) {
    return rejected(409, { error: "parent_mismatch" });
  }

  const existing = await loadReservationIdentity(tx, workspaceId, purpose, idempotencyKey);
  if (existing) {
    if (!reservationMatches(existing, {
      workspaceId, purpose, idempotencyKey, requestFingerprint, sourceUrl, technicalReportId, visibilityOperationId,
    }, domain)) {
      return rejected(409, { error: "identity_conflict" });
    }
    if (existing.status === "reserved" || existing.status === "held") {
      return refreshReservedLease(tx, existing, input, now);
    }
    if (existing.status !== "released") {
      return rejected(409, { error: "identity_conflict" });
    }
  }

  const { entitlements } = await readLockedEntitlements(tx, workspaceId, now);
  const occupiedDomains = await listOccupiedDomains(tx, workspaceId);
  const sameDomain = occupiedDomains.includes(domain);
  if (!sameDomain) {
    const slot = checkWebsiteSlots({
      entitlements,
      websiteCount: occupiedDomains.length,
    });
    if (!slot.ok) return rejected(402, slot.upgrade);
  }

  const leaseExpiresAt = input?.leaseExpiresAt instanceof Date ? input.leaseExpiresAt : leaseEnd(now);
  if (existing?.status === "released") {
    const rows = await tx.$queryRaw`
      UPDATE "WebsiteCapacityReservation"
      SET "status" = 'reserved',
          "websiteId" = NULL,
          "leaseExpiresAt" = ${utcTimestamp(leaseExpiresAt)}::timestamp(3),
          "updatedAt" = ${utcTimestamp(now)}::timestamp(3)
      WHERE "id" = ${existing.id}
        AND "workspaceId" = ${workspaceId}
        AND "purpose" = ${purpose}
        AND "idempotencyKey" = ${idempotencyKey}
        AND "status" = 'released'
      RETURNING "id", "workspaceId", "domain", "sourceUrl", "purpose", "status",
                "idempotencyKey", "requestFingerprint", "technicalReportId",
                "visibilityOperationId", "websiteId", "leaseExpiresAt"
    `;
    if (!rows?.[0]) fail("CAPACITY_INSERT_FAILED", "capacity_reacquire_failed");
    return { ok: true, created: true, reused: sameDomain, reacquired: true, reservation: rows[0] };
  }

  const id = newReservationId();
  const rows = await tx.$queryRaw`
    INSERT INTO "WebsiteCapacityReservation" (
      "id", "workspaceId", "domain", "sourceUrl", "purpose", "status",
      "idempotencyKey", "requestFingerprint", "technicalReportId",
      "visibilityOperationId", "websiteId", "leaseExpiresAt", "createdAt", "updatedAt"
    )
    VALUES (
      ${id}, ${workspaceId}, ${domain}, ${sourceUrl}, ${purpose}, 'reserved',
      ${idempotencyKey}, ${requestFingerprint}, ${technicalReportId},
      ${visibilityOperationId}, NULL, ${utcTimestamp(leaseExpiresAt)}::timestamp(3),
      ${utcTimestamp(now)}::timestamp(3), ${utcTimestamp(now)}::timestamp(3)
    )
    RETURNING "id", "workspaceId", "domain", "sourceUrl", "purpose", "status",
              "idempotencyKey", "requestFingerprint", "technicalReportId",
              "visibilityOperationId", "websiteId", "leaseExpiresAt"
  `;
  if (!rows?.[0]) fail("CAPACITY_INSERT_FAILED", "capacity_insert_failed");
  return { ok: true, created: true, reused: sameDomain, reservation: rows[0] };
}

async function refreshReservedLease(tx, existing, input, now) {
  if (existing.status !== "reserved") {
    return { ok: true, created: false, reused: true, reservation: existing };
  }
  const leaseExpiresAt = input?.leaseExpiresAt instanceof Date ? input.leaseExpiresAt : leaseEnd(now);
  const rows = await tx.$queryRaw`
    UPDATE "WebsiteCapacityReservation"
    SET "leaseExpiresAt" = ${utcTimestamp(leaseExpiresAt)}::timestamp(3),
        "updatedAt" = ${utcTimestamp(now)}::timestamp(3)
    WHERE "id" = ${existing.id}
      AND "workspaceId" = ${existing.workspaceId}
      AND "status" = 'reserved'
    RETURNING "id", "workspaceId", "domain", "sourceUrl", "purpose", "status",
              "idempotencyKey", "requestFingerprint", "technicalReportId",
              "visibilityOperationId", "websiteId", "leaseExpiresAt"
  `;
  return { ok: true, created: false, reused: true, reservation: rows[0] || existing };
}

export async function loadTechnicalCapacityReservation(tx, workspaceId, technicalReportId) {
  assertCapacityTransaction(tx);
  const rows = await tx.$queryRaw`
    SELECT "id", "workspaceId", "domain", "sourceUrl", "purpose", "status",
           "idempotencyKey", "requestFingerprint", "technicalReportId",
           "visibilityOperationId", "websiteId", "leaseExpiresAt"
    FROM "WebsiteCapacityReservation"
    WHERE "workspaceId" = ${workspaceId}
      AND "technicalReportId" = ${technicalReportId}
      AND "purpose" = 'technical'
  `;
  return rows[0] || null;
}

/**
 * Fence-qualified callers mark a reserved technical reservation released.
 * Zero rows is success for historical schema-24 reports that have no reservation.
 * A mismatched identity updates nothing; the caller must fail closed if a row
 * was expected.
 */
export async function releaseCapacityReservation(tx, input) {
  assertCapacityTransaction(tx);
  const workspaceId = String(input?.workspaceId || "");
  const technicalReportId = String(input?.technicalReportId || "");
  const requestFingerprint = String(input?.requestFingerprint || "");
  const now = input?.now instanceof Date ? input.now : new Date();
  if (!workspaceId || !technicalReportId || !CAPACITY_FINGERPRINT.test(requestFingerprint)) {
    fail("CAPACITY_IDENTITY_INVALID", "Invalid capacity release identity.");
  }
  const rows = await tx.$queryRaw`
    UPDATE "WebsiteCapacityReservation"
    SET "status" = 'released',
        "websiteId" = NULL,
        "leaseExpiresAt" = NULL,
        "updatedAt" = ${utcTimestamp(now)}::timestamp(3)
    WHERE "workspaceId" = ${workspaceId}
      AND "technicalReportId" = ${technicalReportId}
      AND "purpose" = 'technical'
      AND "requestFingerprint" = ${requestFingerprint}
      AND "status" IN ('reserved', 'held')
    RETURNING "id", "workspaceId", "domain", "status", "technicalReportId"
  `;
  return rows[0] || null;
}

/**
 * Attach the owned Website and leave occupancy on Website instead of the
 * reservation. Does not re-admit. Zero rows means the caller must roll back.
 */
export async function materializeCapacityReservation(tx, input) {
  assertCapacityTransaction(tx);
  const workspaceId = String(input?.workspaceId || "");
  const technicalReportId = String(input?.technicalReportId || "");
  const websiteId = String(input?.websiteId || "");
  const requestFingerprint = String(input?.requestFingerprint || "");
  const domain = canonicalizeCapacityDomain(input?.domain);
  const now = input?.now instanceof Date ? input.now : new Date();
  if (!workspaceId || !technicalReportId || !websiteId || !domain
      || !CAPACITY_FINGERPRINT.test(requestFingerprint)) {
    fail("CAPACITY_IDENTITY_INVALID", "Invalid capacity materialize identity.");
  }
  const rows = await tx.$queryRaw`
    UPDATE "WebsiteCapacityReservation"
    SET "status" = 'materialized',
        "websiteId" = ${websiteId},
        "leaseExpiresAt" = NULL,
        "updatedAt" = ${utcTimestamp(now)}::timestamp(3)
    WHERE "workspaceId" = ${workspaceId}
      AND "technicalReportId" = ${technicalReportId}
      AND "purpose" = 'technical'
      AND "status" = 'reserved'
      AND "requestFingerprint" = ${requestFingerprint}
      AND "domain" = ${domain}
      AND "websiteId" IS NULL
    RETURNING "id", "workspaceId", "domain", "status", "websiteId", "technicalReportId"
  `;
  return rows[0] || null;
}

export async function loadVisibilityCapacityReservation(tx, workspaceId, visibilityOperationId) {
  if (!tx || typeof tx.$queryRaw !== "function") fail("CAPACITY_TX_REQUIRED", "Capacity lookup requires a queryable client.");
  const rows = await tx.$queryRaw`
    SELECT "id", "workspaceId", "domain", "sourceUrl", "purpose", "status",
           "idempotencyKey", "requestFingerprint", "technicalReportId",
           "visibilityOperationId", "websiteId", "leaseExpiresAt"
    FROM "WebsiteCapacityReservation"
    WHERE "workspaceId" = ${workspaceId}
      AND "visibilityOperationId" = ${visibilityOperationId}
      AND "purpose" = 'visibility'
  `;
  return rows[0] || null;
}

/**
 * reserved → held at provider-start. Held rows occupy until materialize or
 * operator recovery. Zero rows means the caller must roll back if a
 * reservation was expected.
 */
export async function holdVisibilityCapacityReservation(tx, input) {
  if (!tx || typeof tx.$queryRaw !== "function") fail("CAPACITY_TX_REQUIRED", "Capacity hold requires a queryable client.");
  const workspaceId = String(input?.workspaceId || "");
  const visibilityOperationId = String(input?.visibilityOperationId || "");
  const requestFingerprint = String(input?.requestFingerprint || "");
  const now = input?.now instanceof Date ? input.now : new Date();
  if (!workspaceId || !visibilityOperationId || !CAPACITY_FINGERPRINT.test(requestFingerprint)) {
    fail("CAPACITY_IDENTITY_INVALID", "Invalid capacity hold identity.");
  }
  const rows = await tx.$queryRaw`
    UPDATE "WebsiteCapacityReservation"
    SET "status" = 'held',
        "leaseExpiresAt" = NULL,
        "updatedAt" = ${utcTimestamp(now)}::timestamp(3)
    WHERE "workspaceId" = ${workspaceId}
      AND "visibilityOperationId" = ${visibilityOperationId}
      AND "purpose" = 'visibility'
      AND "status" = 'reserved'
      AND "requestFingerprint" = ${requestFingerprint}
      AND "websiteId" IS NULL
    RETURNING "id", "workspaceId", "domain", "status", "visibilityOperationId"
  `;
  return rows[0] || null;
}

export async function releaseVisibilityCapacityReservation(tx, input) {
  if (!tx || typeof tx.$queryRaw !== "function") fail("CAPACITY_TX_REQUIRED", "Capacity release requires a queryable client.");
  const workspaceId = String(input?.workspaceId || "");
  const visibilityOperationId = String(input?.visibilityOperationId || "");
  const requestFingerprint = String(input?.requestFingerprint || "");
  const now = input?.now instanceof Date ? input.now : new Date();
  if (!workspaceId || !visibilityOperationId || !CAPACITY_FINGERPRINT.test(requestFingerprint)) {
    fail("CAPACITY_IDENTITY_INVALID", "Invalid capacity release identity.");
  }
  const rows = await tx.$queryRaw`
    UPDATE "WebsiteCapacityReservation"
    SET "status" = 'released',
        "websiteId" = NULL,
        "leaseExpiresAt" = NULL,
        "updatedAt" = ${utcTimestamp(now)}::timestamp(3)
    WHERE "workspaceId" = ${workspaceId}
      AND "visibilityOperationId" = ${visibilityOperationId}
      AND "purpose" = 'visibility'
      AND "requestFingerprint" = ${requestFingerprint}
      AND "status" = 'reserved'
    RETURNING "id", "workspaceId", "domain", "status", "visibilityOperationId"
  `;
  return rows[0] || null;
}

export async function materializeVisibilityCapacityReservation(tx, input) {
  if (!tx || typeof tx.$queryRaw !== "function") fail("CAPACITY_TX_REQUIRED", "Capacity materialize requires a queryable client.");
  const workspaceId = String(input?.workspaceId || "");
  const visibilityOperationId = String(input?.visibilityOperationId || "");
  const websiteId = String(input?.websiteId || "");
  const requestFingerprint = String(input?.requestFingerprint || "");
  const domain = canonicalizeCapacityDomain(input?.domain);
  const now = input?.now instanceof Date ? input.now : new Date();
  if (!workspaceId || !visibilityOperationId || !websiteId || !domain
      || !CAPACITY_FINGERPRINT.test(requestFingerprint)) {
    fail("CAPACITY_IDENTITY_INVALID", "Invalid capacity materialize identity.");
  }
  const rows = await tx.$queryRaw`
    UPDATE "WebsiteCapacityReservation"
    SET "status" = 'materialized',
        "websiteId" = ${websiteId},
        "leaseExpiresAt" = NULL,
        "updatedAt" = ${utcTimestamp(now)}::timestamp(3)
    WHERE "workspaceId" = ${workspaceId}
      AND "visibilityOperationId" = ${visibilityOperationId}
      AND "purpose" = 'visibility'
      AND "status" = 'held'
      AND "requestFingerprint" = ${requestFingerprint}
      AND "domain" = ${domain}
      AND "websiteId" IS NULL
    RETURNING "id", "workspaceId", "domain", "status", "websiteId", "visibilityOperationId"
  `;
  return rows[0] || null;
}
