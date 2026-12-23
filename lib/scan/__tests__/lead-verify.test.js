import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { GET, POST, verifyDeps } from "../../../app/api/lead/verify/route.js";

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function tokenFor(row) {
  const token = randomBytes(32).toString("hex");
  row.verificationHash = createHash("sha256").update(token).digest("hex");
  return token;
}

function lead(overrides = {}) {
  return {
    id: "lead-1",
    email: "owner@example.com",
    websiteUrl: "https://shop.example",
    verificationHash: "",
    status: "pending",
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    verifiedAt: null,
    processingStartedAt: null,
    attemptCount: 0,
    reportSentAt: null,
    ...overrides,
  };
}

function verifyDb(row, { confirmFailures = 0 } = {}) {
  let remainingConfirmFailures = confirmFailures;
  let claims = 0;
  let tail = Promise.resolve();
  const exclusive = (fn) => {
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  const matches = (where) => {
    if (where.id && row.id !== where.id) return false;
    if (where.verificationHash && row.verificationHash !== where.verificationHash) return false;
    if (where.status && row.status !== where.status) return false;
    if (where.attemptCount != null && row.attemptCount !== where.attemptCount) return false;
    if (where.reportSentAt === null && row.reportSentAt != null) return false;
    if (where.expiresAt?.gt && !(row.expiresAt > where.expiresAt.gt)) return false;
    if (where.processingStartedAt?.lt && !(row.processingStartedAt < where.processingStartedAt.lt)) return false;
    if (where.processingStartedAt instanceof Date && row.processingStartedAt?.getTime() !== where.processingStartedAt.getTime()) return false;
    return true;
  };
  return {
    row,
    get claims() { return claims; },
    reportEmailLead: {
      findUnique: async ({ where }) => matches(where) ? { ...row } : null,
      updateMany: (args) => exclusive(async () => {
        if (args.data.reportSentAt && remainingConfirmFailures > 0) {
          remainingConfirmFailures -= 1;
          return { count: 0 };
        }
        if (!matches(args.where)) return { count: 0 };
        if (args.data.attemptCount?.increment) {
          claims += 1;
          row.attemptCount += args.data.attemptCount.increment;
        }
        if (args.data.status) row.status = args.data.status;
        if ("processingStartedAt" in args.data) row.processingStartedAt = args.data.processingStartedAt;
        if (args.data.verifiedAt) row.verifiedAt = args.data.verifiedAt;
        if ("reportSentAt" in args.data) row.reportSentAt = args.data.reportSentAt;
        return { count: 1 };
      }),
    },
  };
}

function form(token, { origin = "https://agenticaso.test", contentType = "application/x-www-form-urlencoded" } = {}) {
  return new Request("https://agenticaso.test/api/lead/verify", {
    method: "POST",
    headers: {
      ...(origin ? { origin } : {}),
      "content-type": contentType,
    },
    body: new URLSearchParams({ token }).toString(),
  });
}

const report = {
  clean: "shop.example",
  total: 64,
  verdict: "Technical signals need attention.",
  scanScope: "Homepage and selected public endpoints.",
  findings: [{ t: "Found", score: 70, note: "Homepage was reachable." }],
  issues: [{ problem: "No product schema", severity: "medium", fix: "Add Product schema." }],
};

describe("report verification", () => {
  const original = {
    getPrisma: verifyDeps.getPrisma,
    consumeRequestRateLimit: verifyDeps.consumeRequestRateLimit,
    scanStore: verifyDeps.scanStore,
    send: verifyDeps.send,
  };
  const previous = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    REPORT_EMAIL_FROM: process.env.REPORT_EMAIL_FROM,
    NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
  };

  function configure(db, { scans = [], sends = [] } = {}) {
    verifyDeps.consumeRequestRateLimit = async () => ({ ok: true, count: 1 });
    verifyDeps.getPrisma = () => db;
    verifyDeps.scanStore = async (url) => {
      scans.push(url);
      return report;
    };
    verifyDeps.send = async (payload, options) => {
      sends.push({ payload, options });
      return {};
    };
    process.env.RESEND_API_KEY = "test-key";
    process.env.REPORT_EMAIL_FROM = "Agenticaso Reports <reports@example.com>";
    process.env.NEXT_PUBLIC_SITE_URL = "https://agenticaso.test";
  }

  function reset() {
    verifyDeps.getPrisma = original.getPrisma;
    verifyDeps.consumeRequestRateLimit = original.consumeRequestRateLimit;
    verifyDeps.scanStore = original.scanStore;
    verifyDeps.send = original.send;
    restore("RESEND_API_KEY", previous.RESEND_API_KEY);
    restore("REPORT_EMAIL_FROM", previous.REPORT_EMAIL_FROM);
    restore("NEXT_PUBLIC_SITE_URL", previous.NEXT_PUBLIC_SITE_URL);
  }

  it("does not consume a token on GET", async () => {
    const row = lead();
    const token = tokenFor(row);
    const db = verifyDb(row);
    const scans = [];
    configure(db, { scans });
    try {
      const response = await GET(new Request(`https://agenticaso.test/api/lead/verify?token=${token}`));
      const html = await response.text();
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "strict-origin");
      assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
      assert.match(html, /<meta name="referrer" content="strict-origin">/);
      assert.match(html, /<a rel="noreferrer"/);
      assert.match(html, /Verify and send report/);
      assert.equal(db.claims, 0);
      assert.equal(row.status, "pending");
      assert.equal(scans.length, 0);
      const invalid = await GET(new Request("https://agenticaso.test/api/lead/verify?token=short"));
      assert.match(await invalid.text(), /Invalid verification link/);
    } finally {
      reset();
    }
  });

  it("requires the configured origin and rejects invalid or expired tokens", async () => {
    const row = lead();
    const token = tokenFor(row);
    const db = verifyDb(row);
    const scans = [];
    configure(db, { scans });
    try {
      const missing = await POST(form(token, { origin: "" }));
      assert.match(await missing.text(), /Invalid request origin/);
      assert.match(await (await POST(form(token, { origin: "null" }))).text(), /Invalid request origin/);
      const foreign = await POST(form(token, { origin: "https://evil.test" }));
      assert.match(await foreign.text(), /Invalid request origin/);
      const bad = await POST(form("ab"));
      assert.match(await bad.text(), /Invalid verification token/);
      row.expiresAt = new Date(Date.now() - 1000);
      const expired = await POST(form(token));
      assert.match(await expired.text(), /expired/);
      assert.equal(scans.length, 0);
      assert.equal(db.claims, 0);
    } finally {
      reset();
    }
  });

  it("claims a stale processing lock once and sends with a stable idempotency key", async () => {
    const row = lead({
      status: "processing",
      processingStartedAt: new Date(Date.now() - 6 * 60 * 1000),
      attemptCount: 1,
    });
    const token = tokenFor(row);
    const db = verifyDb(row);
    const scans = [];
    const sends = [];
    configure(db, { scans, sends });
    try {
      const [first, second] = await Promise.all([POST(form(token)), POST(form(token))]);
      const bodies = await Promise.all([first.text(), second.text()]);
      assert.equal(bodies.filter((body) => body.includes("submitted for email delivery")).length, 1);
      assert.equal(db.claims, 1);
      assert.equal(scans.length, 1);
      assert.equal(scans[0], "https://shop.example");
      assert.equal(sends.length, 1);
      assert.equal(sends[0].options.idempotencyKey, "report-lead-1");
      assert.match(sends[0].payload.html, /does not verify AI recommendations, purchases, sales or checkout success/);
      assert.equal(row.status, "verified");
      assert.ok(row.reportSentAt instanceof Date);
    } finally {
      reset();
    }
  });

  it("stops at three attempts, an unsafe rescan, a provider rejection, and a sent report", async () => {
    const exhausted = lead({ attemptCount: 3 });
    const exhaustedToken = tokenFor(exhausted);
    const exhaustedDb = verifyDb(exhausted);
    const scans = [];
    const sends = [];
    configure(exhaustedDb, { scans, sends });
    try {
      const limited = await POST(form(exhaustedToken));
      assert.match(await limited.text(), /Maximum delivery attempts/);
      assert.equal(scans.length, 0);

      const unsafe = lead();
      const unsafeToken = tokenFor(unsafe);
      const unsafeDb = verifyDb(unsafe);
      verifyDeps.getPrisma = () => unsafeDb;
      verifyDeps.scanStore = async () => ({ error: "Private or reserved network addresses are not allowed." });
      const unsafeResponse = await POST(form(unsafeToken));
      assert.match(await unsafeResponse.text(), /Report processing failed/);
      assert.equal(sends.length, 0);
      assert.equal(unsafe.status, "failed");

      const rejected = lead();
      const rejectedToken = tokenFor(rejected);
      const rejectedDb = verifyDb(rejected);
      verifyDeps.getPrisma = () => rejectedDb;
      verifyDeps.scanStore = async () => report;
      verifyDeps.send = async () => ({ error: { name: "validation_error", message: "secret payload owner@example.com" } });
      const logs = [];
      const originalError = console.error;
      console.error = (...parts) => logs.push(parts.map(String).join(" "));
      try {
        const rejectedResponse = await POST(form(rejectedToken));
        assert.match(await rejectedResponse.text(), /Report processing failed/);
      } finally {
        console.error = originalError;
      }
      assert.equal(rejected.status, "failed");
      assert.equal(rejected.reportSentAt, null);
      assert.equal(logs.some((line) => line.includes("owner@example.com")), false);

      const sent = lead({ status: "verified", reportSentAt: new Date() });
      const sentToken = tokenFor(sent);
      verifyDeps.getPrisma = () => verifyDb(sent);
      let lateSends = 0;
      verifyDeps.send = async () => {
        lateSends += 1;
        return {};
      };
      const duplicate = await POST(form(sentToken));
      assert.match(await duplicate.text(), /already been submitted/);
      assert.equal(lateSends, 0);
    } finally {
      reset();
    }
  });

  it("persists delivery after the first confirmation write fails without sending twice", async () => {
    const row = lead();
    const token = tokenFor(row);
    const db = verifyDb(row, { confirmFailures: 1 });
    const sends = [];
    configure(db, { sends });
    try {
      const response = await POST(form(token));
      assert.match(await response.text(), /submitted for email delivery/);
      assert.equal(sends.length, 1);
      assert.equal(sends[0].options.idempotencyKey, "report-lead-1");
      assert.equal(row.status, "verified");
      assert.ok(row.reportSentAt instanceof Date);
    } finally {
      reset();
    }
  });
});
