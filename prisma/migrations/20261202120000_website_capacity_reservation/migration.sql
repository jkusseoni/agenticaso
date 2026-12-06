-- DRAFT ONLY. Not a repository migration. Do not apply.
-- Proposed RC1 migration 25: delayed Website materialization with durable
-- website-capacity reservations. Website slot accounting stays separate from
-- VisibilityUsageOperation AI-usage counters.
--
-- Phase 5C.3 / 5C.4 corrections:
-- * All Subscription inserts/updates take Workspace FOR UPDATE first. Do not
--   SELECT Subscription FOR UPDATE as the only lock; a missing row cannot be
--   locked and a concurrent Paddle upsert can insert it.
-- * Visibility reservation and VisibilityUsageOperation insert in one
--   transaction. visibilityOperationId is required for purpose=visibility.
-- * providerStartedAt and capacity status=held commit in one transaction.
-- * Same-domain admit while the workspace is full is allowed when that domain
--   already occupies (Website or reserved/held reservation). A new domain is not.
-- * Technical complete/fail take Workspace FOR UPDATE before fence updates.
-- * Capacity release is predicated on the live parent fence / unstarted VUO.
--   Stale workers cannot release a reclaimed reservation.
-- * Auto-release of reserved capacity is allowed only when the parent is
--   technical with an expired lease, or visibility with providerStartedAt null
--   and status reserved. Never release usage because capacity was released.
-- * Do not DROP TechnicalReport_result_check. That name is safety-gated.
--   Completed website presence is an additive CHECK.
--
-- Additive on top of migrations 1–24. This script does not drop, rename, or
-- rewrite historical rows. It does not alter monitoring execution, visibility
-- settlement, or recovery-review protections.
--
-- No transaction-control statement belongs in this file. Prisma 6.19.3 sends
-- the whole script as one PostgreSQL simple Query, which runs as one implicit
-- transaction. The table lock is held until that transaction commits or rolls
-- back. Adding an explicit COMMIT would close the schema engine's surrounding
-- shadow-replay transaction before later statements replay.
--
-- Apply only after explicit implementation approval. Isolated PostgreSQL
-- verification is required before any production or Neon deploy.

-- ---------------------------------------------------------------------------
-- 0. Historical preflight. Isolated verification currently has zero
--    TechnicalReport rows. Production / Neon have not applied migration 24.
--    Fail closed if a completed report lacks websiteId before nullability.
-- ---------------------------------------------------------------------------

LOCK TABLE "TechnicalReport" IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "TechnicalReport"
    WHERE "status" = 'completed'
      AND "websiteId" IS NULL
  ) THEN
    RAISE EXCEPTION 'technical_report_website_preflight_failed';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. TechnicalReport.websiteId becomes nullable for pending/failed new-domain
--    rows. Completed rows must still reference an owned Website.
--    PostgreSQL MATCH SIMPLE: a composite FK is not enforced when websiteId
--    is NULL, so ("websiteId", "workspaceId") remains valid.
--    TechnicalReport_result_check from migration 24 is not dropped.
-- ---------------------------------------------------------------------------

ALTER TABLE "TechnicalReport"
  ALTER COLUMN "websiteId" DROP NOT NULL;

ALTER TABLE "TechnicalReport"
  ADD CONSTRAINT "TechnicalReport_website_required_when_completed"
  CHECK (
    ("status" = 'completed' AND "websiteId" IS NOT NULL)
    OR ("status" IN ('pending', 'failed'))
  );

-- ---------------------------------------------------------------------------
-- 2. Shared capacity reservation. Occupies a website slot for a canonical
--    domain until materialization or confirmed release. Does not store AI
--    usage amounts, billable counts, or provider spend.
-- ---------------------------------------------------------------------------

CREATE TABLE "WebsiteCapacityReservation" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "sourceUrl" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "requestFingerprint" TEXT NOT NULL,
  "technicalReportId" TEXT,
  "visibilityOperationId" TEXT,
  "websiteId" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  CONSTRAINT "WebsiteCapacityReservation_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "WebsiteCapacityReservation"
  ADD CONSTRAINT "WebsiteCapacityReservation_workspace_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id")
  ON UPDATE RESTRICT ON DELETE CASCADE;

ALTER TABLE "WebsiteCapacityReservation"
  ADD CONSTRAINT "WebsiteCapacityReservation_website_owner_fkey"
  FOREIGN KEY ("websiteId", "workspaceId") REFERENCES "Website"("id", "workspaceId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE "WebsiteCapacityReservation"
  ADD CONSTRAINT "WebsiteCapacityReservation_report_fkey"
  FOREIGN KEY ("technicalReportId", "workspaceId") REFERENCES "TechnicalReport"("id", "workspaceId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE "WebsiteCapacityReservation"
  ADD CONSTRAINT "WebsiteCapacityReservation_operation_fkey"
  FOREIGN KEY ("visibilityOperationId", "workspaceId") REFERENCES "VisibilityUsageOperation"("id", "workspaceId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE "WebsiteCapacityReservation"
  ADD CONSTRAINT "WebsiteCapacityReservation_identity_check"
  CHECK (
    char_length("id") BETWEEN 8 AND 80
    AND "id" ~ '^[A-Za-z0-9_-]+$'
    AND char_length("domain") BETWEEN 1 AND 253
    AND "domain" = lower("domain")
    AND "domain" NOT LIKE '%:%'
    AND char_length("sourceUrl") BETWEEN 1 AND 2048
    AND char_length("idempotencyKey") BETWEEN 16 AND 80
    AND "idempotencyKey" ~ '^[A-Za-z0-9_-]+$'
    AND "requestFingerprint" ~ '^[a-f0-9]{64}$'
    AND "purpose" IN ('technical', 'visibility')
    AND "status" IN ('reserved', 'held', 'materialized', 'released')
  );

ALTER TABLE "WebsiteCapacityReservation"
  ADD CONSTRAINT "WebsiteCapacityReservation_purpose_check"
  CHECK (
    (
      "purpose" = 'technical'
      AND "technicalReportId" IS NOT NULL
      AND "visibilityOperationId" IS NULL
    )
    OR (
      "purpose" = 'visibility'
      AND "technicalReportId" IS NULL
      AND "visibilityOperationId" IS NOT NULL
    )
  );

ALTER TABLE "WebsiteCapacityReservation"
  ADD CONSTRAINT "WebsiteCapacityReservation_state_check"
  CHECK (
    (
      "status" = 'reserved'
      AND "websiteId" IS NULL
      AND "leaseExpiresAt" IS NOT NULL
    )
    OR (
      "status" = 'held'
      AND "websiteId" IS NULL
      AND "purpose" = 'visibility'
      AND "visibilityOperationId" IS NOT NULL
      AND "leaseExpiresAt" IS NULL
    )
    OR (
      "status" = 'materialized'
      AND "websiteId" IS NOT NULL
      AND "leaseExpiresAt" IS NULL
    )
    OR (
      "status" = 'released'
      AND "websiteId" IS NULL
      AND "leaseExpiresAt" IS NULL
    )
  );

-- One reservation identity per technical or visibility request.
CREATE UNIQUE INDEX "WebsiteCapacityReservation_workspace_purpose_key"
  ON "WebsiteCapacityReservation"("workspaceId", "purpose", "idempotencyKey");

CREATE UNIQUE INDEX "WebsiteCapacityReservation_id_workspaceId_key"
  ON "WebsiteCapacityReservation"("id", "workspaceId");

CREATE UNIQUE INDEX "WebsiteCapacityReservation_report_key"
  ON "WebsiteCapacityReservation"("technicalReportId")
  WHERE "technicalReportId" IS NOT NULL;

CREATE UNIQUE INDEX "WebsiteCapacityReservation_operation_key"
  ON "WebsiteCapacityReservation"("visibilityOperationId")
  WHERE "visibilityOperationId" IS NOT NULL;

-- Occupancy lookup: distinct domain among reserved/held rows.
CREATE INDEX "WebsiteCapacityReservation_occupancy_idx"
  ON "WebsiteCapacityReservation"("workspaceId", "status", "domain")
  WHERE "status" IN ('reserved', 'held');

CREATE INDEX "WebsiteCapacityReservation_workspace_created_idx"
  ON "WebsiteCapacityReservation"("workspaceId", "createdAt");

-- Occupancy rule (application, under Workspace FOR UPDATE):
--
--   SELECT count(*)::int AS occupied FROM (
--     SELECT lower("domain") AS domain
--     FROM "Website"
--     WHERE "workspaceId" = $workspaceId
--     UNION
--     SELECT "domain"
--     FROM "WebsiteCapacityReservation"
--     WHERE "workspaceId" = $workspaceId
--       AND "status" IN ('reserved', 'held')
--   ) occupancy;
--
-- UNION deduplicates the same canonical domain. Released and materialized
-- reservations do not occupy. Materialized websites occupy through Website.
-- Confirmed failed technical reports remain in TechnicalReport with
-- websiteId NULL and a released reservation; they do not occupy.
--
-- Visibility: INSERT VisibilityUsageOperation, then INSERT reservation with
-- visibilityOperationId set, in the same transaction as Workspace lock and
-- occupancy check. Do not commit a visibility reservation without a parent
-- operation. Technical: INSERT TechnicalReport (websiteId null), then INSERT
-- reservation with technicalReportId, same transaction.
--
-- providerStartedAt and status=held: one transaction, VUO row lock first,
-- then reservation reserved→held. If the reservation update is not exactly
-- one row, roll back so providerStartedAt is not committed.
--
-- Capacity release predicates:
--   technical fail/expire: reservation.technicalReportId = report.id
--     AND report.executionFence = $fence AND reservation.status = 'reserved'
--   visibility unstarted: VUO.providerStartedAt IS NULL AND status = 'reserved'
--     AND reservation.status = 'reserved'
-- Stale fences update zero rows.
--
-- Same-domain full workspace:
--   IF domain already in the occupancy UNION THEN admit/reuse
--   ELSE IF occupied >= limit THEN 402
--   ELSE insert reservation.
