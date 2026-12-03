import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import { utcTimestamp } from "../db/utc-timestamp.js";

export const PUBLIC_SCAN_PER_HOUR = 30;
export const LEAD_NOTIFICATION_PER_HOUR = 10;
export const REPORT_REQUEST_PER_HOUR = 15;
export const REPORT_VERIFY_POST_PER_HOUR = 30;
export const REPORT_VERIFY_GET_PER_HOUR = 60;
export const VISIBILITY_PER_HOUR = 20;
export const VISIBILITY_V2_PER_HOUR = 15;
export const MONITORING_PER_HOUR = 30;
export const MONITORING_RECONCILE_PER_HOUR = 30;
export const VISIBILITY_ACTION = "visibility_user_domain";
export const VISIBILITY_V2_ACTION = "visibility_user";
export const MONITORING_ACTION = "monitoring_user";
export const MONITORING_RECONCILE_ACTION = "monitoring_reconcile";

export function utcHour(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), 0, 0, 0));
}

export function trustedClientAddress(request) {
  const header = request?.headers?.get?.("x-vercel-forwarded-for");
  if (!header) return null;
  const first = String(header).split(",")[0].trim();
  if (!net.isIP(first)) return null;
  return first;
}

function unavailable() {
  return { ok: false, unavailable: true };
}

/**
 * One atomic upsert. A returned row is allowed. Zero rows means the
 * current count was already at the limit, so the count is unchanged.
 * Database failures are unavailable and never fall back to process memory.
 */
export async function consumeHashedRateLimit(db, { identity, action, limit, now = new Date() } = {}) {
  const namespaced = String(identity || "");
  if (!namespaced || !db?.$queryRaw || !action || !Number.isInteger(limit) || limit < 1) return unavailable();
  const keyHash = createHash("sha256").update(namespaced).digest("hex");
  const windowStart = utcHour(now);
  const id = randomBytes(16).toString("hex");
  try {
    const rows = await db.$queryRaw`
      INSERT INTO "RequestRateBucket" ("id", "keyHash", "action", "windowStart", "count", "updatedAt")
      VALUES (${id}, ${keyHash}, ${action}, ${utcTimestamp(windowStart)}::timestamp(3), 1, NOW())
      ON CONFLICT ("keyHash", "action", "windowStart")
      DO UPDATE SET
        "count" = "RequestRateBucket"."count" + 1,
        "updatedAt" = NOW()
      WHERE "RequestRateBucket"."count" < ${limit}
      RETURNING "count"
    `;
    if (!Array.isArray(rows) || rows.length === 0) return { ok: false, limited: true };
    return { ok: true, count: Number(rows[0].count) };
  } catch {
    return unavailable();
  }
}

export async function consumeRequestRateLimit(db, { request, action, limit, now = new Date() } = {}) {
  const address = trustedClientAddress(request);
  if (!address) return unavailable();
  return consumeHashedRateLimit(db, { identity: address, action, limit, now });
}

export function visibilityIdentity(userId, domain) {
  return `${userId}:${domain}`;
}

export function visibilityV2Identity(userId) {
  return `${userId}:v2`;
}
