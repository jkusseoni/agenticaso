-- Durable public request counters. Additive only.
-- keyHash stores a SHA-256 digest. This table has no foreign keys
-- and does not alter MCP, billing, or report-email tables.

CREATE TABLE "RequestRateBucket" (
    "id" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RequestRateBucket_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RequestRateBucket_keyHash_action_windowStart_key" ON "RequestRateBucket"("keyHash", "action", "windowStart");

CREATE INDEX "RequestRateBucket_windowStart_idx" ON "RequestRateBucket"("windowStart");
