/**
 * Durable MCP rate limits (Postgres), not in-memory Maps.
 * Three separate hourly buckets per workspace:
 *   mcp_http              — authenticated POST /mcp RPC calls
 *   scan_store            — Engine 1 scans (no AI quota)
 *   run_visibility_audit  — billed Multi-AI audits
 *
 * Unauthenticated traffic uses RequestRateBucket, keyed by a SHA-256 of the
 * validated x-vercel-forwarded-for address. It does not use McpRateBucket.
 */
import net from "node:net";
import { consumeHashedRateLimit } from "../api/request-rate-limit.js";

export const MCP_HTTP_ACTION = "mcp_http";
export const MCP_HTTP_PER_HOUR = 120;
export const MCP_SCAN_STORE_ACTION = "scan_store";
export const MCP_SCAN_STORE_PER_HOUR = 30;
export const MCP_AUDIT_ACTION = "run_visibility_audit";
export const MCP_AUDIT_PER_HOUR = 10;
export const MCP_RATE_WINDOW_MS = 3600_000;

/** ChatGPT No Auth path — stricter than authenticated workspace buckets. */
export const MCP_PUBLIC_HTTP_ACTION = "mcp_public_http";
export const MCP_PUBLIC_HTTP_PER_HOUR = 60;
export const MCP_PUBLIC_SCAN_ACTION = "mcp_public_scan";
export const MCP_PUBLIC_SCAN_PER_HOUR = 10;

export function mcpRateWindowStart(now = new Date()) {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), 0, 0, 0)
  );
}

/**
 * Increment the hourly bucket. Returns ok:false when the limit is exceeded
 * (the increment still lands so callers cannot burst by retrying immediately).
 *
 * @returns {Promise<{ ok: true, used: number, limit: number, remaining: number } | { ok: false, used: number, limit: number, retryAt: Date }>}
 */
export async function consumeMcpRateLimit(
  db,
  { workspaceId, action, limit, now = new Date() } = {}
) {
  const max = Math.max(1, Number(limit) || MCP_HTTP_PER_HOUR);
  const windowStart = mcpRateWindowStart(now);
  const retryAt = new Date(windowStart.getTime() + MCP_RATE_WINDOW_MS);

  if (!db?.mcpRateBucket?.upsert) {
    return { ok: false, used: max, limit: max, retryAt };
  }

  const row = await db.mcpRateBucket.upsert({
    where: {
      workspaceId_action_windowStart: { workspaceId, action, windowStart },
    },
    create: { workspaceId, action, windowStart, count: 1 },
    update: { count: { increment: 1 } },
  });

  const used = Number(row.count) || 0;
  if (used > max) {
    return { ok: false, used, limit: max, retryAt };
  }
  return { ok: true, used, limit: max, remaining: max - used };
}

/**
 * IP-keyed public MCP limits stored in RequestRateBucket.
 * Does not touch Workspace / McpRateBucket.
 */
export function trustedPublicMcpAddress(request) {
  const header = request?.headers?.get?.("x-vercel-forwarded-for");
  if (!header) return null;
  const first = String(header).split(",")[0].trim();
  if (!net.isIP(first)) return null;
  return first;
}

export async function consumePublicMcpRateLimit(db, { request, address, action, limit, now = new Date() } = {}) {
  const act = String(action || MCP_PUBLIC_HTTP_ACTION);
  const fallback = act === MCP_PUBLIC_SCAN_ACTION ? MCP_PUBLIC_SCAN_PER_HOUR : MCP_PUBLIC_HTTP_PER_HOUR;
  const max = Number.isInteger(limit) && limit >= 1 ? limit : fallback;
  const ip = address ? (net.isIP(String(address)) ? String(address) : null) : trustedPublicMcpAddress(request);
  if (!ip) return { ok: false, unavailable: true, limit: max };
  const rate = await consumeHashedRateLimit(db, { identity: ip, action: act, limit: max, now });
  if (!rate.ok) {
    return rate.unavailable
      ? { ok: false, unavailable: true, limit: max }
      : { ok: false, limited: true, limit: max };
  }
  return { ok: true, limit: max, count: rate.count };
}
