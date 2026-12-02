-- Additive visibility operation recovery state.
-- Historical rows are not rewritten. Deployment must stop if one workspace
-- already has more than one reserved visibility operation.
-- The table lock keeps that check and the partial index on the same snapshot.
--
-- No transaction-control statement belongs in this file. The installed Prisma
-- 6.19.3 schema engine sends the whole script through one PostgreSQL simple
-- Query, and PostgreSQL runs every statement in that message as one implicit
-- transaction. The lock is held until that transaction commits or rolls back.
-- Adding an explicit commit would close the schema engine's surrounding
-- shadow-replay transaction before later migrations replay.

LOCK TABLE "VisibilityUsageOperation" IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "VisibilityUsageOperation"
    WHERE "purpose" = 'visibility' AND "status" = 'reserved'
    GROUP BY "workspaceId"
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'visibility_unresolved_operation_preflight_failed';
  END IF;
END $$;

ALTER TABLE "VisibilityUsageOperation"
  ADD COLUMN "requestFingerprint" TEXT,
  ADD COLUMN "providerStartedAt" TIMESTAMP(3),
  ADD COLUMN "auditId" TEXT,
  ADD COLUMN "websiteId" TEXT,
  ADD COLUMN "billableAiTests" INTEGER;

ALTER TABLE "VisibilityUsageOperation"
  ADD CONSTRAINT "VisibilityUsageOperation_audit_pair_check"
  CHECK (
    ("auditId" IS NULL AND "websiteId" IS NULL)
    OR ("auditId" IS NOT NULL AND "websiteId" IS NOT NULL)
  );

ALTER TABLE "VisibilityUsageOperation"
  ADD CONSTRAINT "VisibilityUsageOperation_fingerprint_check"
  CHECK ("requestFingerprint" IS NULL OR "requestFingerprint" ~ '^[a-f0-9]{64}$');

ALTER TABLE "VisibilityUsageOperation"
  ADD CONSTRAINT "VisibilityUsageOperation_state_check"
  CHECK (
    (
      "purpose" = 'monitoring'
      AND "auditId" IS NULL
      AND "websiteId" IS NULL
      AND "providerStartedAt" IS NULL
      AND "requestFingerprint" IS NULL
      AND "billableAiTests" IS NULL
    )
    OR (
      "purpose" = 'visibility'
      AND (
        (
          "providerStartedAt" IS NULL
          AND "auditId" IS NULL
          AND "websiteId" IS NULL
          AND "billableAiTests" IS NULL
          AND ("status" <> 'committed' OR "requestFingerprint" IS NULL)
          AND ("status" <> 'released' OR "providerStartedAt" IS NULL)
        )
        OR (
          "providerStartedAt" IS NOT NULL
          AND "requestFingerprint" IS NOT NULL
          AND "auditId" IS NULL
          AND "websiteId" IS NULL
          AND "billableAiTests" IS NULL
          AND "status" = 'reserved'
        )
        OR (
          "providerStartedAt" IS NOT NULL
          AND "requestFingerprint" IS NOT NULL
          AND "auditId" IS NOT NULL
          AND "websiteId" IS NOT NULL
          AND "billableAiTests" IS NOT NULL
          AND "billableAiTests" >= 0
          AND "billableAiTests" <= "reservedAiTests"
          AND "status" IN ('reserved', 'committed')
        )
      )
    )
  );

CREATE FUNCTION "reject_visibility_billing_evidence_replacement"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD."billableAiTests" IS NOT NULL
     AND NEW."billableAiTests" IS DISTINCT FROM OLD."billableAiTests" THEN
    RAISE EXCEPTION 'visibility_billing_evidence_replacement';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "VisibilityUsageOperation_billing_evidence"
BEFORE UPDATE ON "VisibilityUsageOperation"
FOR EACH ROW
EXECUTE FUNCTION "reject_visibility_billing_evidence_replacement"();

ALTER TABLE "VisibilityUsageOperation"
  ADD CONSTRAINT "VisibilityUsageOperation_audit_owner_fkey"
  FOREIGN KEY ("auditId", "websiteId")
  REFERENCES "Audit"("id", "websiteId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE "VisibilityUsageOperation"
  ADD CONSTRAINT "VisibilityUsageOperation_website_owner_fkey"
  FOREIGN KEY ("websiteId", "workspaceId")
  REFERENCES "Website"("id", "workspaceId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;

CREATE UNIQUE INDEX "VisibilityUsageOperation_auditId_key"
  ON "VisibilityUsageOperation"("auditId");

CREATE UNIQUE INDEX "VisibilityUsageOperation_audit_website_key"
  ON "VisibilityUsageOperation"("auditId", "websiteId");

CREATE UNIQUE INDEX "VisibilityUsageOperation_one_unresolved_workspace"
  ON "VisibilityUsageOperation"("workspaceId")
  WHERE "purpose" = 'visibility' AND "status" = 'reserved';
