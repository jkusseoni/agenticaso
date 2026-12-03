import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseUtcTimestamp } from "../../db/utc-timestamp.js";
import {
  LEAD_NOTIFICATION_PER_HOUR,
  PUBLIC_SCAN_PER_HOUR,
  REPORT_REQUEST_PER_HOUR,
  REPORT_VERIFY_GET_PER_HOUR,
  REPORT_VERIFY_POST_PER_HOUR,
  consumeRequestRateLimit,
  trustedClientAddress,
  utcHour,
} from "../request-rate-limit.js";
import { POST as scanPost, publicScanDeps } from "../../../app/api/scan/route.js";
import { POST as leadPost, leadNotifyDeps } from "../../../app/api/lead/route.js";
import { POST as reportPost, reportRequestDeps } from "../../../app/api/lead/report/route.js";
import { GET as verifyGet, POST as verifyPost, verifyDeps } from "../../../app/api/lead/verify/route.js";
import {
  MCP_AUDIT_ACTION,
  MCP_AUDIT_PER_HOUR,
  MCP_HTTP_ACTION,
  MCP_HTTP_PER_HOUR,
  MCP_SCAN_STORE_ACTION,
  MCP_SCAN_STORE_PER_HOUR,
} from "../../mcp/rate-limit.js";
const LIMITER_SOURCE = readFileSync(fileURLToPath(new URL("../request-rate-limit.js", import.meta.url)), "utf8");
const IP = "203.0.113.10";
const hash = (address) => createHash("sha256").update(address).digest("hex");

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function request(url, { method = "POST", headers = {}, body } = {}) {
  return new Request(url, { method, headers, body });
}

function rateMemory({ fail = false } = {}) {
  const rows = [];
  let tail = Promise.resolve();
  const exclusive = (fn) => {
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  return {
    rows,
    $queryRaw(strings, ...values) {
      return exclusive(async () => {
        if (fail) throw new Error("database unavailable");
        const sql = Array.isArray(strings) ? strings.join("") : "";
        if (!sql.includes('INSERT INTO "RequestRateBucket"') || !sql.includes("ON CONFLICT") || !sql.includes('"count" <')) {
          throw new Error("upsert is not the atomic guarded statement");
        }
        const [id, keyHash, action, windowStart, limit] = values;
        if (String(keyHash).includes(IP) || String(values).includes("@")) throw new Error("raw identity stored");
        const start = parseUtcTimestamp(windowStart);
        let row = rows.find((item) => item.keyHash === keyHash && item.action === action && item.windowStart.getTime() === start.getTime());
        if (!row) {
          row = { id, keyHash, action, windowStart: start, count: 1 };
          rows.push(row);
          return [{ count: 1 }];
        }
        if (row.count >= limit) return [];
        row.count += 1;
        return [{ count: row.count }];
      });
    },
  };
}

function consume(db, action, limit, { ip = IP, now = new Date(), headers = {} } = {}) {
  return consumeRequestRateLimit(db, {
    request: request("https://agenticaso.test/limited", {
      headers: { "x-vercel-forwarded-for": ip, ...headers },
    }),
    action,
    limit,
    now,
  });
}

describe("durable public rate limit", () => {
  it("allows one of two overlapping consumes and does not increment a denial", async () => {
    const db = rateMemory();
    const now = new Date("2026-11-29T10:10:00.000Z");
    const [first, second] = await Promise.all([
      consume(db, "public_scan", 1, { now }),
      consume(db, "public_scan", 1, { now }),
    ]);
    assert.equal([first, second].filter((result) => result.ok).length, 1);
    assert.equal([first, second].filter((result) => result.limited).length, 1);
    assert.equal(db.rows[0].count, 1);
    const denied = await consume(db, "public_scan", 1, { now });
    assert.equal(denied.limited, true);
    assert.equal(db.rows[0].count, 1);
  });

  it("keeps actions, endpoints, and hours independent", async () => {
    const db = rateMemory();
    const firstHour = new Date("2026-11-29T10:10:00.000Z");
    for (let index = 0; index < PUBLIC_SCAN_PER_HOUR; index += 1) {
      assert.equal((await consume(db, "public_scan", PUBLIC_SCAN_PER_HOUR, { now: firstHour })).ok, true);
    }
    assert.equal((await consume(db, "lead_notification", LEAD_NOTIFICATION_PER_HOUR, { now: firstHour })).ok, true);
    assert.equal((await consume(db, "report_request", REPORT_REQUEST_PER_HOUR, { now: firstHour })).ok, true);
    assert.equal((await consume(db, "report_verify_post", REPORT_VERIFY_POST_PER_HOUR, { now: firstHour })).ok, true);
    assert.equal((await consume(db, "report_verify_get", REPORT_VERIFY_GET_PER_HOUR, { now: firstHour })).ok, true);
    const nextHour = await consume(db, "public_scan", PUBLIC_SCAN_PER_HOUR, { now: new Date("2026-11-29T11:00:00.000Z") });
    assert.equal(nextHour.ok, true);
    assert.equal(nextHour.count, 1);
    assert.equal(db.rows.filter((row) => row.action === "public_scan").length, 2);
    assert.equal(db.rows.find((row) => row.action === "lead_notification").count, 1);
    assert.equal(db.rows[0].keyHash, hash(IP));
    assert.equal(JSON.stringify(db.rows).includes(IP), false);
    assert.equal(utcHour(firstHour).toISOString(), "2026-11-29T10:00:00.000Z");
  });

  it("trusts only a valid first Vercel address and fails closed without memory fallback", async () => {
    const db = rateMemory();
    const forwarded = request("https://agenticaso.test/limited", {
      headers: { "x-forwarded-for": "198.51.100.20", "x-real-ip": "198.51.100.21" },
    });
    assert.equal(trustedClientAddress(forwarded), null);
    assert.equal((await consumeRequestRateLimit(db, { request: forwarded, action: "public_scan", limit: 30 })).unavailable, true);
    assert.equal(db.rows.length, 0);
    const both = request("https://agenticaso.test/limited", {
      headers: { "x-vercel-forwarded-for": `${IP}, 198.51.100.8`, "x-forwarded-for": "198.51.100.20" },
    });
    assert.equal(trustedClientAddress(both), IP);
    const invalid = request("https://agenticaso.test/limited", { headers: { "x-vercel-forwarded-for": "999.1.1.1" } });
    assert.equal((await consumeRequestRateLimit(db, { request: invalid, action: "public_scan", limit: 30 })).unavailable, true);
    assert.equal(db.rows.length, 0);

    const failing = rateMemory({ fail: true });
    const failed = await consume(failing, "public_scan", 30);
    assert.equal(failed.unavailable, true);
    assert.equal(LIMITER_SOURCE.includes("rateLimited"), false);
    assert.equal(LIMITER_SOURCE.includes("new Map"), false);
    assert.equal(LIMITER_SOURCE.includes("McpRateBucket"), false);
  });

  it("keeps MCP action names and workspace quotas unchanged", () => {
    assert.equal(MCP_HTTP_ACTION, "mcp_http");
    assert.equal(MCP_HTTP_PER_HOUR, 120);
    assert.equal(MCP_SCAN_STORE_ACTION, "scan_store");
    assert.equal(MCP_SCAN_STORE_PER_HOUR, 30);
    assert.equal(MCP_AUDIT_ACTION, "run_visibility_audit");
    assert.equal(MCP_AUDIT_PER_HOUR, 10);
  });
});

describe("public endpoint limits", () => {
  const previous = {
    NODE_ENV: process.env.NODE_ENV,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    LEAD_NOTIFY_EMAIL: process.env.LEAD_NOTIFY_EMAIL,
    REPORT_EMAIL_FROM: process.env.REPORT_EMAIL_FROM,
    NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
  };
  const original = {
    scanPrisma: publicScanDeps.getPrisma,
    scanRate: publicScanDeps.consumeRequestRateLimit,
    scanStore: publicScanDeps.scanStore,
    leadPrisma: leadNotifyDeps.getPrisma,
    leadRate: leadNotifyDeps.consumeRequestRateLimit,
    leadSend: leadNotifyDeps.send,
    reportPrisma: reportRequestDeps.getPrisma,
    reportRate: reportRequestDeps.consumeRequestRateLimit,
    reportSend: reportRequestDeps.send,
    verifyPrisma: verifyDeps.getPrisma,
    verifyRate: verifyDeps.consumeRequestRateLimit,
    verifyScan: verifyDeps.scanStore,
    verifySend: verifyDeps.send,
  };

  function reset() {
    publicScanDeps.getPrisma = original.scanPrisma;
    publicScanDeps.consumeRequestRateLimit = original.scanRate;
    publicScanDeps.scanStore = original.scanStore;
    leadNotifyDeps.getPrisma = original.leadPrisma;
    leadNotifyDeps.consumeRequestRateLimit = original.leadRate;
    leadNotifyDeps.send = original.leadSend;
    reportRequestDeps.getPrisma = original.reportPrisma;
    reportRequestDeps.consumeRequestRateLimit = original.reportRate;
    reportRequestDeps.send = original.reportSend;
    verifyDeps.getPrisma = original.verifyPrisma;
    verifyDeps.consumeRequestRateLimit = original.verifyRate;
    verifyDeps.scanStore = original.verifyScan;
    verifyDeps.send = original.verifySend;
    for (const [name, value] of Object.entries(previous)) restore(name, value);
  }

  it("returns 503 for a missing trusted address and a database failure before scanning", async () => {
    let scans = 0;
    const db = rateMemory();
    publicScanDeps.getPrisma = () => db;
    publicScanDeps.consumeRequestRateLimit = consumeRequestRateLimit;
    publicScanDeps.scanStore = async () => {
      scans += 1;
      return { clean: "shop.example", total: 1 };
    };
    process.env.NODE_ENV = "production";
    try {
      const missing = await scanPost(request("https://agenticaso.test/api/scan", {
        headers: { "content-type": "application/json", "x-forwarded-for": IP },
        body: JSON.stringify({ url: "https://shop.example" }),
      }));
      assert.equal(missing.status, 503);
      assert.equal(db.rows.length, 0);
      assert.equal(scans, 0);
      publicScanDeps.getPrisma = () => rateMemory({ fail: true });
      const failed = await scanPost(request("https://agenticaso.test/api/scan", {
        headers: { "content-type": "application/json", "x-vercel-forwarded-for": IP },
        body: JSON.stringify({ url: "https://shop.example" }),
      }));
      assert.equal(failed.status, 503);
      assert.equal(scans, 0);
    } finally {
      reset();
    }
  });

  it("preserves landing notification and rejects the fourth email before the sixteenth IP request creates a lead", async () => {
    process.env.RESEND_API_KEY = "test-key";
    process.env.LEAD_NOTIFY_EMAIL = "ops@example.com";
    process.env.REPORT_EMAIL_FROM = "Agenticaso Reports <reports@example.com>";
    process.env.NEXT_PUBLIC_SITE_URL = "https://agenticaso.test";
    const sent = [];
    const db = rateMemory();
    const leads = [];
    db.reportEmailLead = {
      async count({ where }) {
        return leads.filter((row) => row.email === where.email && row.createdAt >= where.createdAt.gte).length;
      },
      async create({ data }) {
        const row = { ...data, id: `lead-${leads.length + 1}`, createdAt: new Date() };
        leads.push(row);
        return row;
      },
      async delete() { return {}; },
      async findUnique() { throw new Error("verification lookup must not run"); },
      async updateMany() { throw new Error("token attempt must not change"); },
    };
    db.$transaction = async (fn) => fn({
      $executeRaw: async () => 1,
      reportEmailLead: db.reportEmailLead,
    });
    leadNotifyDeps.getPrisma = () => db;
    leadNotifyDeps.consumeRequestRateLimit = consumeRequestRateLimit;
    leadNotifyDeps.send = async (payload) => {
      sent.push(payload);
      return {};
    };
    reportRequestDeps.getPrisma = () => db;
    reportRequestDeps.consumeRequestRateLimit = consumeRequestRateLimit;
    reportRequestDeps.send = async (payload) => {
      sent.push(payload);
      return {};
    };
    try {
      const landing = await leadPost(request("https://agenticaso.test/api/lead", {
        headers: { "content-type": "application/json", "x-vercel-forwarded-for": IP },
        body: JSON.stringify({ email: "owner@example.com", source: "landing" }),
      }));
      assert.equal(landing.status, 200);
      assert.match(sent[0].text, /Scanned:\s+—/);
      assert.equal(leads.length, 0);
      assert.equal(db.rows.filter((row) => row.action === "public_scan").length, 0);
      for (let index = 0; index < 3; index += 1) {
        leads.push({ id: `seed-${index}`, email: "owner@example.com", createdAt: new Date(), verificationHash: `seed-${index}` });
      }
      const fourth = await reportPost(request("https://agenticaso.test/api/lead/report", {
        headers: { "content-type": "application/json", "x-vercel-forwarded-for": "203.0.113.20" },
        body: JSON.stringify({ email: "owner@example.com", url: "https://shop.example" }),
      }));
      assert.equal(fourth.status, 429);
      assert.equal(leads.length, 3);
      assert.equal(sent.length, 1);
      db.rows.push({
        id: "full",
        keyHash: hash(IP),
        action: "report_request",
        windowStart: utcHour(new Date()),
        count: REPORT_REQUEST_PER_HOUR,
      });
      const sixteenth = await reportPost(request("https://agenticaso.test/api/lead/report", {
        headers: { "content-type": "application/json", "x-vercel-forwarded-for": IP },
        body: JSON.stringify({ email: "other@example.com", url: "https://shop.example" }),
      }));
      assert.equal(sixteenth.status, 429);
      assert.equal(leads.length, 3);
      assert.equal(db.rows.find((row) => row.action === "report_request" && row.keyHash === hash(IP)).count, REPORT_REQUEST_PER_HOUR);
    } finally {
      reset();
    }
  });

  it("counts an invalid verification POST against the IP bucket and leaves the token untouched", async () => {
    process.env.NEXT_PUBLIC_SITE_URL = "https://agenticaso.test";
    const db = rateMemory();
    const lead = { id: "lead-1", attemptCount: 0, status: "pending", reportSentAt: null };
    let lookups = 0;
    db.reportEmailLead = {
      async findUnique() {
        lookups += 1;
        return lead;
      },
      async updateMany() {
        lead.attemptCount += 1;
        return { count: 1 };
      },
    };
    verifyDeps.getPrisma = () => db;
    verifyDeps.consumeRequestRateLimit = consumeRequestRateLimit;
    verifyDeps.scanStore = async () => { throw new Error("scan must not run"); };
    verifyDeps.send = async () => { throw new Error("mail must not send"); };
    try {
      const response = await verifyPost(request("https://agenticaso.test/api/lead/verify", {
        headers: {
          origin: "https://agenticaso.test",
          "content-type": "application/x-www-form-urlencoded",
          "x-vercel-forwarded-for": IP,
        },
        body: "token=not-a-token",
      }));
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Invalid verification token/);
      assert.equal(lead.attemptCount, 0);
      assert.equal(lookups, 0);
      assert.equal(db.rows.length, 1);
      assert.equal(db.rows[0].action, "report_verify_post");
      const page = await verifyGet(request(`https://agenticaso.test/api/lead/verify?token=${"ab".repeat(32)}`, {
        method: "GET",
        headers: { "x-vercel-forwarded-for": IP },
      }));
      assert.match(await page.text(), /does not send the report/);
      assert.equal(lookups, 0);
      assert.equal(lead.attemptCount, 0);
      assert.deepEqual(db.rows.map((row) => row.action).sort(), ["report_verify_get", "report_verify_post"]);
      assert.equal(db.rows.every((row) => row.count === 1), true);
    } finally {
      reset();
    }
  });
});
