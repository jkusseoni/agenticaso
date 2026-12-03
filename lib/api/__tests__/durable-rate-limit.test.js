import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseUtcTimestamp } from "../../db/utc-timestamp.js";
import { handleVisibilityRequest } from "../../visibility/handler.js";
import {
  PUBLIC_SCAN_PER_HOUR,
  VISIBILITY_ACTION,
  VISIBILITY_PER_HOUR,
  VISIBILITY_V2_ACTION,
  VISIBILITY_V2_PER_HOUR,
  consumeHashedRateLimit,
  consumeRequestRateLimit,
  visibilityIdentity,
  visibilityV2Identity,
} from "../request-rate-limit.js";
import { cleanupRateLimitBuckets } from "../rate-limit-cleanup.js";
import { rateBucketDb } from "./bucket-memory.js";
import { handleMcpHttp } from "../../mcp/http.js";
import { runScanStoreTool } from "../../mcp/tools/scan-store.js";
import {
  MCP_AUDIT_PER_HOUR,
  MCP_HTTP_PER_HOUR,
  MCP_PUBLIC_HTTP_ACTION,
  MCP_PUBLIC_HTTP_PER_HOUR,
  MCP_PUBLIC_SCAN_ACTION,
  MCP_PUBLIC_SCAN_PER_HOUR,
  MCP_SCAN_STORE_PER_HOUR,
  consumeMcpRateLimit,
  consumePublicMcpRateLimit,
  trustedPublicMcpAddress,
} from "../../mcp/rate-limit.js";

const HANDLER_SOURCE = readFileSync(fileURLToPath(new URL("../../visibility/handler.js", import.meta.url)), "utf8");
const V2_ROUTE = readFileSync(fileURLToPath(new URL("../../../app/api/visibility/v2/route.js", import.meta.url)), "utf8");
const V2_HANDLER = readFileSync(fileURLToPath(new URL("../../visibility/v2-http.js", import.meta.url)), "utf8");
const V2_SOURCE = `${V2_ROUTE}\n${V2_HANDLER}`;
const HTTP_SOURCE = readFileSync(fileURLToPath(new URL("../../mcp/http.js", import.meta.url)), "utf8");
const PUBLIC_RATE_SOURCE = readFileSync(fileURLToPath(new URL("../../mcp/rate-limit.js", import.meta.url)), "utf8");
const SCAN_TOOL_SOURCE = readFileSync(fileURLToPath(new URL("../../mcp/tools/scan-store.js", import.meta.url)), "utf8");
const CLEANUP_SOURCE = readFileSync(fileURLToPath(new URL("../rate-limit-cleanup.js", import.meta.url)), "utf8");

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function bucketDb({ fail = false } = {}) {
  const rows = [];
  return {
    rows,
    $queryRaw(strings, ...values) {
      if (fail) return Promise.reject(new Error("database unavailable"));
      const sql = Array.isArray(strings) ? strings.join("") : "";
      if (!sql.includes('INSERT INTO "RequestRateBucket"') || !sql.includes("ON CONFLICT") || !sql.includes('"count" <')) {
        return Promise.reject(new Error("upsert is not the atomic guarded statement"));
      }
      const [id, keyHash, action, windowStart, limit] = values;
      if (!/^[a-f0-9]{64}$/.test(keyHash)) return Promise.reject(new Error("raw identity stored"));
      const start = parseUtcTimestamp(windowStart);
      let row = rows.find((item) => item.keyHash === keyHash && item.action === action && item.windowStart.getTime() === start.getTime());
      if (!row) {
        row = { id, keyHash, action, windowStart: start, count: 1 };
        rows.push(row);
        return Promise.resolve([{ count: 1 }]);
      }
      if (row.count >= limit) return Promise.resolve([]);
      row.count += 1;
      return Promise.resolve([{ count: row.count }]);
    },
  };
}

function paidGate(db, userId) {
  return {
    ok: true,
    userId,
    entitlements: { isPaid: true },
    prisma: db,
    workspace: null,
  };
}

async function visibility(db, userId, url, now = new Date("2026-11-29T04:10:00.000Z")) {
  const response = await handleVisibilityRequest({
    gate: paidGate(db, userId),
    body: { url },
    deps: {
      now: () => now,
      chat() { throw new Error("chat must not run before billing"); },
    },
  });
  return { status: response.status, body: await response.json() };
}

describe("durable visibility quotas", () => {
  it("allows 20 requests for one user and domain, then limits that bucket only", async () => {
    const db = bucketDb();
    const now = new Date("2026-11-29T04:10:00.000Z");
    for (let i = 1; i <= VISIBILITY_PER_HOUR; i += 1) {
      const allowed = await consumeHashedRateLimit(db, {
        identity: visibilityIdentity("user_a", "example.com"),
        action: VISIBILITY_ACTION,
        limit: VISIBILITY_PER_HOUR,
        now,
      });
      assert.equal(allowed.ok, true);
      assert.equal(allowed.count, i);
    }
    const throughRoute = await visibility(db, "user_a", "https://www.example.com/path");
    assert.equal(throughRoute.status, 429);
    assert.equal(throughRoute.body.error, "Rate limit hit — try later.");
    const otherDomain = await visibility(db, "user_a", "https://other.example");
    assert.equal(otherDomain.status, 503);
    assert.equal(otherDomain.body.error, "Billing is not available right now. Try again shortly.");
    assert.equal(db.rows.length, 2);
    assert.equal(db.rows.every((row) => row.keyHash === hash("user_a:example.com") || row.keyHash === hash("user_a:other.example")), true);
    assert.equal(db.rows.some((row) => JSON.stringify(row).includes("user_a")), false);
  });

  it("keeps visibility v2, users, and public IP quotas on separate counters", async () => {
    const db = bucketDb();
    const now = new Date("2026-11-29T04:10:00.000Z");
    for (let i = 0; i < VISIBILITY_V2_PER_HOUR; i += 1) {
      const allowed = await consumeHashedRateLimit(db, {
        identity: visibilityV2Identity("user_a"),
        action: VISIBILITY_V2_ACTION,
        limit: VISIBILITY_V2_PER_HOUR,
        now,
      });
      assert.equal(allowed.ok, true);
    }
    const blocked = await consumeHashedRateLimit(db, {
      identity: visibilityV2Identity("user_a"),
      action: VISIBILITY_V2_ACTION,
      limit: VISIBILITY_V2_PER_HOUR,
      now,
    });
    assert.equal(blocked.limited, true);
    const otherUser = await consumeHashedRateLimit(db, {
      identity: visibilityV2Identity("user_b"),
      action: VISIBILITY_V2_ACTION,
      limit: VISIBILITY_V2_PER_HOUR,
      now,
    });
    assert.equal(otherUser.ok, true);
    const domainBucket = await consumeHashedRateLimit(db, {
      identity: visibilityIdentity("user_a", "example.com"),
      action: VISIBILITY_ACTION,
      limit: VISIBILITY_PER_HOUR,
      now,
    });
    assert.equal(domainBucket.count, 1);
    const publicScan = await consumeRequestRateLimit(db, {
      request: new Request("https://agenticaso.test/api/scan", { headers: { "x-vercel-forwarded-for": "203.0.113.20" } }),
      action: "public_scan",
      limit: PUBLIC_SCAN_PER_HOUR,
      now,
    });
    assert.equal(publicScan.count, 1);
    assert.deepEqual(db.rows.map((row) => row.action).sort(), [VISIBILITY_ACTION, VISIBILITY_V2_ACTION, VISIBILITY_V2_ACTION, "public_scan"].sort());
    assert.equal(V2_SOURCE.includes("visibilityV2Identity"), true);
    assert.equal(V2_SOURCE.includes("VISIBILITY_V2_ACTION"), true);
    assert.equal(V2_SOURCE.includes("VISIBILITY_V2_PER_HOUR"), true);
    assert.equal(V2_SOURCE.includes("lib/api/rate-limit"), false);
    assert.equal(HANDLER_SOURCE.includes("memoryRateLimited"), false);
  });

  it("fails closed when the visibility limiter cannot reach the database", async () => {
    let chats = 0;
    const response = await handleVisibilityRequest({
      gate: paidGate(bucketDb({ fail: true }), "user_a"),
      body: { url: "https://example.com" },
      deps: { chat() { chats += 1; return "nope"; } },
    });
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.error, "Visibility check is temporarily unavailable.");
    assert.equal(chats, 0);
    assert.equal(HANDLER_SOURCE.includes("../api/rate-limit.js"), false);
  });
});

function mcpInit(address, extraHeaders = {}) {
  return new Request("https://mcp.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...extraHeaders,
      ...(address ? { "x-vercel-forwarded-for": address } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    }),
  });
}

describe("durable public MCP quotas", () => {
  it("ignores spoofed forwarding headers and fails closed without a valid trusted address", async () => {
    const db = rateBucketDb();
    const spoofed = mcpInit(null, { "x-forwarded-for": "198.51.100.8", "x-real-ip": "198.51.100.9" });
    const invalid = mcpInit("not-an-ip, 203.0.113.10");
    const missing = mcpInit(null);
    for (const request of [spoofed, invalid, missing]) {
      const response = await handleMcpHttp(request, { enabled: true, db });
      const body = await response.json();
      assert.equal(response.status, 503);
      assert.equal(body.jsonrpc, "2.0");
      assert.equal(body.error.message, "Request failed.");
    }
    assert.equal(db.rows.length, 0);
    assert.equal(trustedPublicMcpAddress(spoofed), null);
    assert.equal(HTTP_SOURCE.includes("x-forwarded-for"), false);
    assert.equal(HTTP_SOURCE.includes("x-real-ip"), false);
    assert.equal(HTTP_SOURCE.includes("await consumePublicMcpRateLimit"), true);
    assert.equal(SCAN_TOOL_SOURCE.includes("await consumePublicMcpRateLimit"), true);
    assert.equal(PUBLIC_RATE_SOURCE.includes("rateLimited"), false);
    assert.equal(PUBLIC_RATE_SOURCE.includes("new Map"), false);
  });

  it("enforces separate public HTTP and scan buckets per trusted IP", async () => {
    const db = rateBucketDb();
    const now = new Date("2026-11-29T04:10:00.000Z");
    const address = "203.0.113.77";
    for (let i = 1; i < MCP_PUBLIC_HTTP_PER_HOUR; i += 1) {
      const allowed = await consumePublicMcpRateLimit(db, {
        address,
        action: MCP_PUBLIC_HTTP_ACTION,
        limit: MCP_PUBLIC_HTTP_PER_HOUR,
        now,
      });
      assert.equal(allowed.ok, true);
    }
    const last = await handleMcpHttp(mcpInit(`${address}, 198.51.100.8`, { "x-forwarded-for": "198.51.100.8" }), {
      enabled: true,
      db,
      now,
    });
    assert.equal(last.status, 200);
    const limited = await handleMcpHttp(mcpInit(address), { enabled: true, db, now });
    const limitedBody = await limited.json();
    assert.equal(limited.status, 429);
    assert.equal(limitedBody.error.message, "Rate limit hit — try later.");
    for (let i = 0; i < MCP_PUBLIC_SCAN_PER_HOUR; i += 1) {
      assert.equal((await consumePublicMcpRateLimit(db, {
        address,
        action: MCP_PUBLIC_SCAN_ACTION,
        limit: MCP_PUBLIC_SCAN_PER_HOUR,
        now,
      })).ok, true);
    }
    let scans = 0;
    const denied = await runScanStoreTool({
      mode: "public",
      db,
      publicAddress: address,
      now,
      scanStore: async () => {
        scans += 1;
        return { total: 1 };
      },
    }, { url: "https://example.com" });
    assert.equal(denied.isError, true);
    assert.equal(JSON.parse(denied.content[0].text).code, "RATE_LIMIT");
    assert.equal(scans, 0);
    const otherIp = await consumePublicMcpRateLimit(db, {
      address: "203.0.113.78",
      action: MCP_PUBLIC_SCAN_ACTION,
      limit: MCP_PUBLIC_SCAN_PER_HOUR,
      now,
    });
    assert.equal(otherIp.ok, true);
    const failed = await consumePublicMcpRateLimit(rateBucketDb({ fail: true }), {
      address,
      action: MCP_PUBLIC_HTTP_ACTION,
      limit: MCP_PUBLIC_HTTP_PER_HOUR,
      now,
    });
    assert.equal(failed.unavailable, true);
    const failedHttp = await handleMcpHttp(mcpInit(address), { enabled: true, db: rateBucketDb({ fail: true }), now });
    assert.equal(failedHttp.status, 503);
    assert.equal(db.rows.every((row) => row.keyHash === hash(address) || row.keyHash === hash("203.0.113.78")), true);
    assert.equal(JSON.stringify(db.rows).includes(address), false);
    assert.deepEqual(
      [...new Set(db.rows.map((row) => row.action))].sort(),
      [MCP_PUBLIC_HTTP_ACTION, MCP_PUBLIC_SCAN_ACTION].sort()
    );
    assert.equal(MCP_HTTP_PER_HOUR, 120);
    assert.equal(MCP_SCAN_STORE_PER_HOUR, 30);
    assert.equal(MCP_AUDIT_PER_HOUR, 10);
    const workspaceWrites = [];
    const workspace = await consumeMcpRateLimit({
      mcpRateBucket: {
        upsert: async (args) => {
          workspaceWrites.push(args);
          return { count: 1 };
        },
      },
    }, { workspaceId: "ws-1", action: "mcp_http", limit: MCP_HTTP_PER_HOUR, now });
    assert.equal(workspace.ok, true);
    assert.equal(workspaceWrites[0].create.action, "mcp_http");
    assert.equal(workspaceWrites[0].where.workspaceId_action_windowStart.workspaceId, "ws-1");
    const publicLimiter = PUBLIC_RATE_SOURCE.slice(PUBLIC_RATE_SOURCE.indexOf("export async function consumePublicMcpRateLimit"));
    assert.equal(publicLimiter.includes("mcpRateBucket"), false);
  });
});

describe("rate limit bucket retention", () => {
  it("deletes at most 500 rows older than 48 hours from each table", async () => {
    const now = new Date("2026-11-29T12:00:00.000Z");
    const old = new Date(now.getTime() - 49 * 60 * 60 * 1000);
    const recent = new Date(now.getTime() - 47 * 60 * 60 * 1000);
    const rows = [];
    for (let i = 0; i < 600; i += 1) rows.push({ id: `old-${i}`, table: "RequestRateBucket", windowStart: old, count: 1 });
    rows.push({ id: "recent-request", table: "RequestRateBucket", windowStart: recent, count: 8 });
    rows.push({ id: "old-mcp", table: "McpRateBucket", windowStart: old, count: 4, workspaceId: "ws-1" });
    rows.push({ id: "recent-mcp", table: "McpRateBucket", windowStart: recent, count: 5, workspaceId: "ws-1" });
    const db = {
      async $executeRaw(strings, ...values) {
        const sql = strings.join("");
        const table = sql.includes('"RequestRateBucket"') ? "RequestRateBucket" : "McpRateBucket";
        const [cutoffText, limit] = values;
        const cutoff = parseUtcTimestamp(cutoffText);
        assert.equal(limit, 500);
        assert.equal(sql.includes("::timestamp(3)"), true);
        const doomed = rows.filter((row) => row.table === table && row.windowStart < cutoff).slice(0, limit);
        const ids = new Set(doomed.map((row) => row.id));
        for (let i = rows.length - 1; i >= 0; i -= 1) if (ids.has(rows[i].id)) rows.splice(i, 1);
        return doomed.length;
      },
    };
    const counts = await cleanupRateLimitBuckets(db, now);
    assert.deepEqual(counts, { requestRateBuckets: 500, mcpRateBuckets: 1 });
    assert.equal(rows.filter((row) => row.table === "RequestRateBucket" && row.id !== "recent-request").length, 100);
    assert.equal(rows.find((row) => row.id === "recent-request").count, 8);
    assert.equal(rows.find((row) => row.id === "recent-mcp").workspaceId, "ws-1");
    await assert.rejects(() => cleanupRateLimitBuckets({}, now), /rate_limit_cleanup_unavailable/);
    assert.equal(CLEANUP_SOURCE.includes("console."), false);
  });
});
