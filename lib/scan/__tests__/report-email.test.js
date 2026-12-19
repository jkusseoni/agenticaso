import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { POST, reportRequestDeps } from "../../../app/api/lead/report/route.js";
import { buildScanReportEmail } from "../report-email.js";

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function configure() {
  process.env.RESEND_API_KEY = "test-key";
  process.env.REPORT_EMAIL_FROM = "Agenticaso Reports <reports@example.com>";
  process.env.NEXT_PUBLIC_SITE_URL = "https://agenticaso.test";
}

function request(body, { bytes } = {}) {
  return new Request("https://agenticaso.test/api/lead/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: bytes == null ? JSON.stringify(body) : "x".repeat(bytes),
  });
}

function leadDb() {
  const rows = [];
  const tails = new Map();
  const acquire = (key) => {
    const previous = tails.get(key) || Promise.resolve();
    let release;
    const held = previous.then(() => new Promise((resolve) => {
      release = resolve;
    }));
    tails.set(key, held.then(() => undefined, () => undefined));
    return previous.then(() => release);
  };
  const api = {
    async count({ where }) {
      return rows.filter((row) => row.email === where.email && row.createdAt >= where.createdAt.gte).length;
    },
    async create({ data }) {
      const row = { ...data, id: `lead-${rows.length + 1}`, createdAt: new Date(), status: "pending" };
      rows.push(row);
      return row;
    },
    async updateMany({ where, data }) {
      assert.deepEqual(where, { id: "lead-1", status: "pending", verifiedAt: null, reportSentAt: null });
      Object.assign(rows[0], data);
      return { count: 1 };
    },
    async delete({ where }) {
      const index = rows.findIndex((row) => row.id === where.id);
      if (index >= 0) rows.splice(index, 1);
      return { id: where.id };
    },
  };
  return {
    rows,
    reportEmailLead: api,
    async $transaction(fn) {
      let release = null;
      const tx = {
        reportEmailLead: api,
        async $executeRaw(strings, ...values) {
          const sql = Array.isArray(strings) ? strings.join("") : "";
          if (!sql.includes("pg_advisory_xact_lock")) throw new Error("rate limit is not serialized");
          release = await acquire(String(values[0]));
          return 1;
        },
      };
      try {
        return await fn(tx);
      } finally {
        if (release) release();
      }
    },
  };
}

describe("technical report email content", () => {
  it("explains SaaS scoring and failed file checks without exposing raw evidence", () => {
    const message = buildScanReportEmail({
      clean: "example.org", total: 41, findings: [38,44,34,48].map(score => ({ score, t: "Area" })),
      evidence: { checks: { saasConversion: { signupLink: true, trialMention: false } } },
      issues: [
        { id: "robots_unverified", problem: "Unknown", evidence: { status: 200, verificationReason: "html_response", url: "secret-value" } },
        { id: "sitemap_missing", problem: "Unknown", evidence: { status: 200 } },
      ],
    });
    for (const body of [message.text, message.html]) {
      assert.ok(body.includes("rounded average"));
      assert.ok(body.includes("55/100"));
      assert.ok(body.includes("Detected signup link."));
      assert.ok(body.includes("/robots.txt returned HTTP 200. The response looked like HTML."));
      assert.ok(body.includes("/sitemap.xml returned HTTP 200"));
      assert.doesNotMatch(body, /secret-value|trial text/);
    }
  });

  it("escapes customer content and keeps the technical disclaimer", () => {
    const malicious = `<img src=x onerror=alert(1)>`;
    const message = buildScanReportEmail({
      clean: `shop.example\r\nBcc: attacker@example.com`,
      total: 72,
      verdict: "Signals look incomplete.\nNext line",
      scanScope: "Homepage only",
      findings: Array.from({ length: 6 }, (_, index) => ({ t: `Area ${index} ${malicious}`, score: 10 + index, note: malicious })),
      issues: Array.from({ length: 20 }, (_, index) => ({ problem: `Issue ${index} ${malicious}`, severity: "high", fix: malicious })),
    });
    assert.equal(message.html.includes(malicious), false);
    assert.equal(message.html.includes("&lt;img"), true);
    assert.equal(message.html.includes("Area 4"), false);
    assert.equal(message.html.includes("Issue 15"), false);
    assert.match(message.text, /does not verify AI recommendations, purchases, sales or checkout success/);
    assert.equal(message.text.includes("\nBcc:"), false);
    assert.equal(message.subject.includes("\n"), false);
    assert.throws(() => buildScanReportEmail({ clean: "shop.example", total: 101, findings: [], issues: [] }), /Invalid scan report/);
  });
});

describe("customer report request", () => {
  const original = {
    getPrisma: reportRequestDeps.getPrisma,
    consumeRequestRateLimit: reportRequestDeps.consumeRequestRateLimit,
    send: reportRequestDeps.send,
    randomBytes: reportRequestDeps.randomBytes,
  };
  const previous = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    REPORT_EMAIL_FROM: process.env.REPORT_EMAIL_FROM,
    NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
  };

  function reset() {
    reportRequestDeps.getPrisma = original.getPrisma;
    reportRequestDeps.consumeRequestRateLimit = original.consumeRequestRateLimit;
    reportRequestDeps.send = original.send;
    reportRequestDeps.randomBytes = original.randomBytes;
    restore("RESEND_API_KEY", previous.RESEND_API_KEY);
    restore("REPORT_EMAIL_FROM", previous.REPORT_EMAIL_FROM);
    restore("NEXT_PUBLIC_SITE_URL", previous.NEXT_PUBLIC_SITE_URL);
  }

  for (const mode of ["rejected", "thrown"]) {
    it("expires a pending link without deleting it when delivery is " + mode, async () => {
      const db = leadDb();
      reportRequestDeps.consumeRequestRateLimit = async () => ({ ok: true });
      reportRequestDeps.getPrisma = () => db;
      reportRequestDeps.send = async () => {
        if (mode === "thrown") throw new Error("network failure");
        return { error: { name: "validation_error", message: "Domain is not verified" } };
      };
      configure();
      try {
        const res = await POST(request({ email: "owner@example.com", url: "https://shop.example" }));
        assert.equal(res.status, mode === "thrown" ? 500 : 502);
        assert.equal(db.rows[0].status, "expired");
      } finally { reset(); }
    });
  }

  it("stores only the token hash and expires it after 30 minutes", async () => {
    const db = leadDb();
    const sent = [];
    reportRequestDeps.consumeRequestRateLimit = async () => ({ ok: true, count: 1 });
    reportRequestDeps.getPrisma = () => db;
    reportRequestDeps.send = async (payload) => {
      sent.push(payload);
      return {};
    };
    configure();
    try {
      const response = await POST(request({ email: "Owner@Example.com", url: "https://shop.example/path" }));
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.ok, true);
      assert.equal(db.rows.length, 1);
      const token = new URL(sent[0].text.match(/https:\/\/\S+/)[0]).searchParams.get("token");
      assert.equal(token.length, 64);
      assert.equal(db.rows[0].verificationHash, createHash("sha256").update(token).digest("hex"));
      assert.equal(db.rows[0].verificationHash === token, false);
      assert.equal(JSON.stringify(db.rows[0]).includes(token), false);
      assert.equal(db.rows[0].email, "owner@example.com");
      const lifetime = db.rows[0].expiresAt.getTime() - Date.now();
      assert.ok(lifetime > 29 * 60 * 1000 && lifetime <= 30 * 60 * 1000);
      assert.equal(sent[0].from, "Agenticaso Reports <reports@example.com>");
    } finally {
      reset();
    }
  });

  it("rejects missing, invalid, private, and oversized requests before creating a lead", async () => {
    const db = leadDb();
    let sends = 0;
    reportRequestDeps.consumeRequestRateLimit = async () => {
      throw new Error("rate limit must not run before input validation");
    };
    reportRequestDeps.getPrisma = () => {
      throw new Error("database must not be opened");
    };
    reportRequestDeps.send = async () => {
      sends += 1;
      return {};
    };
    configure();
    try {
      assert.equal((await POST(request({ email: "owner@example.com" }))).status, 422);
      assert.equal((await POST(request({ email: `${"a".repeat(250)}@example.com`, url: "https://shop.example" }))).status, 422);
      assert.equal((await POST(request({ email: "not-an-email", url: "https://shop.example" }))).status, 422);
      for (const url of ["https://user:pass@shop.example", "ftp://shop.example", "http://127.0.0.1", "https://10.0.0.8/store", "https://shop.example:8443"]) {
        assert.equal((await POST(request({ email: "owner@example.com", url }))).status, 422);
      }
      assert.equal((await POST(request({}, { bytes: 5000 }))).status, 413);
      process.env.NEXT_PUBLIC_SITE_URL = "http://shop.example";
      assert.equal((await POST(request({ email: "owner@example.com", url: "https://shop.example" }))).status, 503);
      delete process.env.REPORT_EMAIL_FROM;
      process.env.NEXT_PUBLIC_SITE_URL = "https://agenticaso.test";
      assert.equal((await POST(request({ email: "owner@example.com", url: "https://shop.example" }))).status, 503);
      assert.equal(db.rows.length, 0);
      assert.equal(sends, 0);
    } finally {
      reset();
    }
  });

  it("allows only three requests per email and serializes concurrent reservations", async () => {
    const db = leadDb();
    const sent = [];
    reportRequestDeps.consumeRequestRateLimit = async () => ({ ok: true, count: 1 });
    reportRequestDeps.getPrisma = () => db;
    reportRequestDeps.send = async (payload) => {
      sent.push(payload);
      return {};
    };
    configure();
    const email = "owner@example.com";
    try {
      for (let index = 0; index < 2; index += 1) {
        db.rows.push({ id: `seed-${index}`, email, createdAt: new Date(), verificationHash: `seed-${index}` });
      }
      const [first, second] = await Promise.all([
        POST(request({ email, url: "https://shop.example" })),
        POST(request({ email, url: "https://shop.example" })),
      ]);
      const statuses = [first.status, second.status].sort();
      assert.deepEqual(statuses, [200, 429]);
      assert.equal(db.rows.length, 3);
      assert.equal(sent.length, 1);
      const limited = await POST(request({ email, url: "https://shop.example" }));
      assert.equal(limited.status, 429);
      assert.equal(db.rows.length, 3);
      assert.equal(sent.length, 1);
    } finally {
      reset();
    }
  });
});

it("ranks fixes in both formats and keeps scores readable without images", () => {
  const report = { clean: "example.org", total: 50,
    findings: [{ t: "Found", score: 0 }, { t: "Bought", score: 100 }],
    issues: [{ problem: "Minor", severity: "low" }, { problem: "Urgent", severity: "high" }] };
  const { text, html } = buildScanReportEmail(report);
  for (const body of [text, html]) {
    assert.ok(body.includes("Urgent") && body.indexOf("Urgent") < body.indexOf("Minor"));
    assert.ok(body.includes("Found: 0/100") && body.includes("Bought: 100/100"));
  }
  assert.equal(report.issues[0].problem, "Minor");
  assert.match(html, /width=device-width/);
  assert.doesNotMatch(html, /<img|<script|width="0%"/);
  const empty = buildScanReportEmail({ ...report, issues: [] });
  assert.match(empty.html, /No specific issues/);
});
