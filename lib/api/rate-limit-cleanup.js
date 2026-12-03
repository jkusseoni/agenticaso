import { utcTimestamp } from "../db/utc-timestamp.js";

const HOUR_MS = 60 * 60 * 1000;
const RETENTION_MS = 48 * HOUR_MS;
const CLEANUP_BATCH = 500;

/**
 * Delete at most 500 expired rows from each bucket table.
 * windowStart is the hour the counter belongs to. Rows whose hour
 * started within the last 48 hours are kept.
 */
export async function cleanupRateLimitBuckets(db, now = new Date()) {
  if (!db?.$executeRaw) {
    throw new Error("rate_limit_cleanup_unavailable");
  }
  const cutoff = new Date(now.getTime() - RETENTION_MS);
  const requestRateBuckets = await db.$executeRaw`
    DELETE FROM "RequestRateBucket"
    WHERE "id" IN (
      SELECT "id" FROM "RequestRateBucket"
      WHERE "windowStart" < ${utcTimestamp(cutoff)}::timestamp(3)
      LIMIT ${CLEANUP_BATCH}
    )
  `;
  const mcpRateBuckets = await db.$executeRaw`
    DELETE FROM "McpRateBucket"
    WHERE "id" IN (
      SELECT "id" FROM "McpRateBucket"
      WHERE "windowStart" < ${utcTimestamp(cutoff)}::timestamp(3)
      LIMIT ${CLEANUP_BATCH}
    )
  `;
  return {
    requestRateBuckets: Number(requestRateBuckets) || 0,
    mcpRateBuckets: Number(mcpRateBuckets) || 0,
  };
}
