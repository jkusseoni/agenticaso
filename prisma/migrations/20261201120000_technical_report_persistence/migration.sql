CREATE TYPE "TechnicalReportStatus" AS ENUM ('pending', 'completed', 'failed');

-- Additive technical readiness reports.
-- Existing rows are not rewritten. This script does not drop, rename, or
-- update historical data, and it does not alter visibility or monitoring
-- protections.
--
-- No transaction-control statement belongs in this file. Prisma applies the
-- script as one implicit transaction.

CREATE TABLE "TechnicalReport" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "websiteId" TEXT NOT NULL,
  "sourceUrl" TEXT NOT NULL,
  "scannedAt" TIMESTAMP(3),
  "overallScore" INTEGER,
  "foundScore" INTEGER,
  "understoodScore" INTEGER,
  "recommendedScore" INTEGER,
  "boughtScore" INTEGER,
  "findings" JSONB,
  "evidence" JSONB,
  "issues" JSONB,
  "verdict" TEXT,
  "scanScope" TEXT,
  "scannerVersion" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "requestFingerprint" TEXT NOT NULL,
  "status" "TechnicalReportStatus" NOT NULL DEFAULT 'pending',
  "executionFence" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "attemptCount" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  CONSTRAINT "TechnicalReport_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "TechnicalReport"
  ADD CONSTRAINT "TechnicalReport_workspace_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id")
  ON UPDATE RESTRICT ON DELETE CASCADE;

ALTER TABLE "TechnicalReport"
  ADD CONSTRAINT "TechnicalReport_website_owner_fkey"
  FOREIGN KEY ("websiteId", "workspaceId") REFERENCES "Website"("id", "workspaceId")
  ON UPDATE RESTRICT ON DELETE CASCADE;

ALTER TABLE "TechnicalReport"
  ADD CONSTRAINT "TechnicalReport_identity_check"
  CHECK (
    char_length("idempotencyKey") BETWEEN 16 AND 80
    AND "idempotencyKey" ~ '^[A-Za-z0-9_-]+$'
    AND "requestFingerprint" ~ '^[a-f0-9]{64}$'
    AND char_length("sourceUrl") BETWEEN 1 AND 2048
    AND char_length("scannerVersion") BETWEEN 1 AND 80
  );

ALTER TABLE "TechnicalReport"
  ADD CONSTRAINT "TechnicalReport_result_check"
  CHECK (
    (
      "status" = 'completed'
      AND "scannedAt" IS NOT NULL
      AND "overallScore" IS NOT NULL AND "overallScore" BETWEEN 0 AND 100
      AND "foundScore" IS NOT NULL AND "foundScore" BETWEEN 0 AND 100
      AND "understoodScore" IS NOT NULL AND "understoodScore" BETWEEN 0 AND 100
      AND "recommendedScore" IS NOT NULL AND "recommendedScore" BETWEEN 0 AND 100
      AND "boughtScore" IS NOT NULL AND "boughtScore" BETWEEN 0 AND 100
      AND "findings" IS NOT NULL AND jsonb_typeof("findings") = 'array'
      AND COALESCE(jsonb_path_exists("findings", 'strict $[*] ? (@.type() != "object")'), true) = false
      AND "evidence" IS NOT NULL AND jsonb_typeof("evidence") = 'object'
      AND "issues" IS NOT NULL AND jsonb_typeof("issues") = 'array'
      AND COALESCE(jsonb_path_exists("issues", 'strict $[*] ? (@.type() != "object")'), true) = false
      AND "verdict" IS NOT NULL AND char_length("verdict") BETWEEN 1 AND 1000
      AND "scanScope" IS NOT NULL AND char_length("scanScope") BETWEEN 1 AND 1000
      AND "executionFence" IS NULL
      AND "leaseExpiresAt" IS NULL
    )
    OR (
      "status" IN ('pending', 'failed')
      AND "scannedAt" IS NULL
      AND "overallScore" IS NULL
      AND "foundScore" IS NULL
      AND "understoodScore" IS NULL
      AND "recommendedScore" IS NULL
      AND "boughtScore" IS NULL
      AND "findings" IS NULL
      AND "evidence" IS NULL
      AND "issues" IS NULL
      AND "verdict" IS NULL
      AND "scanScope" IS NULL
    )
  );

ALTER TABLE "TechnicalReport"
  ADD CONSTRAINT "TechnicalReport_execution_check"
  CHECK (
    "attemptCount" BETWEEN 1 AND 3
    AND (
      (
        "status" = 'pending'
        AND "executionFence" IS NOT NULL
        AND "executionFence" ~ '^[a-f0-9]{32}$'
        AND "leaseExpiresAt" IS NOT NULL
      )
      OR (
        "status" IN ('completed', 'failed')
        AND "executionFence" IS NULL
        AND "leaseExpiresAt" IS NULL
      )
    )
  );

CREATE UNIQUE INDEX "TechnicalReport_workspace_key" ON "TechnicalReport"("workspaceId", "idempotencyKey");
CREATE UNIQUE INDEX "TechnicalReport_id_workspaceId_key" ON "TechnicalReport"("id", "workspaceId");
CREATE INDEX "TechnicalReport_workspaceId_createdAt_idx" ON "TechnicalReport"("workspaceId", "createdAt");
CREATE INDEX "TechnicalReport_websiteId_createdAt_idx" ON "TechnicalReport"("websiteId", "createdAt");
