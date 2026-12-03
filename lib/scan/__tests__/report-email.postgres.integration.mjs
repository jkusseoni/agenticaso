import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { POST as requestReport, reportRequestDeps, reserveReportEmailLead } from "../../../app/api/lead/report/route.js";
import { GET as verifyGet, POST as verifyPost, verifyDeps } from "../../../app/api/lead/verify/route.js";
import { REPORT_EMAIL_LIMIT, REPORT_TOKEN_TTL_MS } from "../../../lib/lead/report-guards.js";
import {
  approvedMigrationCount, assertApprovedDatabase,
  backendPid,
  disconnectAll,
  installApprovedPostgresEnv,
  openApprovedPostgresClient,
  serial,
  waitForBlocked,
} from "../../testing/rc1-postgres-entry.mjs";

installApprovedPostgresEnv();
process.env.NEXT_PUBLIC_SITE_URL = "https://agenticaso.test";
process.env.REPORT_EMAIL_FROM = "reports@example.com";
process.env.RESEND_API_KEY = "test-only-not-a-real-key";
process.env.NODE_ENV = "test";

const clients = [];
const prefix = `rc1c-report-${Date.now().toString(36)}`;
const client = () => {
  const db = openApprovedPostgresClient();
  clients.push(db);
  return db;
};
const scanReport = {
  total: 72,
  clean: "example.com",
  verdict: "ready",
  scanScope: "public technical signals",
  findings: [{ t: "Found", score: 72 }],
  issues: [{ problem: "thin public copy" }],
};
const originalRequest = { ...reportRequestDeps };
const originalVerify = { ...verifyDeps };
const sends = [];
const currentDb = new AsyncLocalStorage();

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function restoreDeps() {
  Object.assign(reportRequestDeps, originalRequest);
  Object.assign(verifyDeps, originalVerify);
}

test.before(() => {
  reportRequestDeps.getPrisma = () => clients[0];
  reportRequestDeps.send = async (payload, options) => {
    sends.push({ payload, options });
    return { data: { id: "email_test" }, error: null };
  };
  verifyDeps.getPrisma = () => currentDb.getStore() || clients[0];
  verifyDeps.scanStore = async () => scanReport;
  verifyDeps.send = async (payload, options) => {
    sends.push({ payload, options });
    return { data: { id: "email_test" }, error: null };
  };
});

serial("database identity is the isolated verification target", async () => {
  const identity = await assertApprovedDatabase(client(), { expectedMigrations: approvedMigrationCount() });
  reportRequestDeps.getPrisma = () => clients[0];
  verifyDeps.getPrisma = () => currentDb.getStore() || clients[0];
  assert.equal(identity.migrations, approvedMigrationCount());
});

serial("four overlapping report requests accept at most three leads", async () => {
  const email = `${prefix}-limit@example.com`;
  const lockKey = `report-email:${email}`;
  const holder = client();
  const watch = client();
  const workers = [client(), client(), client(), client()];
  await holder.$executeRaw`SELECT pg_advisory_lock(hashtext(${lockKey})::bigint)`;
  try {
    const pids = [];
    for (const worker of workers) pids.push(await backendPid(worker));
    const race = Promise.all(workers.map((worker, index) => reserveReportEmailLead(worker, {
      lockKey,
      email,
      websiteUrl: "https://example.com",
      verificationHash: hashToken(`${prefix}-token-${index}`),
      expiresAt: new Date(Date.now() + REPORT_TOKEN_TTL_MS),
    })));
    const blocked = await waitForBlocked(watch, pids, 4);
    await holder.$executeRaw`SELECT pg_advisory_unlock(hashtext(${lockKey})::bigint)`;
    const results = await race;
    assert.equal(blocked.length >= 4, true);
    assert.equal(results.filter((result) => !result.limited).length, REPORT_EMAIL_LIMIT);
    const stored = await watch.reportEmailLead.count({ where: { email } });
    assert.equal(stored, REPORT_EMAIL_LIMIT);
  } finally {
    await holder.$executeRaw`SELECT pg_advisory_unlock(hashtext(${lockKey})::bigint)`.catch(() => {});
  }
});

serial("an exhausted IP quota creates no lead and sends no email", async () => {
  const db = clients[0];
  const before = sends.length;
  const ip = "203.0.113.41";
  for (let count = 0; count < 15; count += 1) {
    const consumed = await reportRequestDeps.consumeRequestRateLimit(db, {
      request: new Request("https://agenticaso.test/api/lead/report", { headers: { "x-vercel-forwarded-for": ip } }),
      action: "report_request",
      limit: 15,
    });
    assert.equal(consumed.ok, true);
  }
  const response = await requestReport(new Request("https://agenticaso.test/api/lead/report", {
    method: "POST",
    headers: { "content-type": "application/json", "x-vercel-forwarded-for": ip },
    body: JSON.stringify({ email: `${prefix}-ip@example.com`, url: "https://example.com" }),
  }));
  assert.equal(response.status, 429);
  assert.equal(sends.length, before);
  const created = await db.reportEmailLead.count({ where: { email: `${prefix}-ip@example.com` } });
  assert.equal(created, 0);
});

serial("two overlapping token claims allow one claimant", async () => {
  const db = clients[0];
  const token = randomBytes(32).toString("hex");
  const lead = await db.reportEmailLead.create({
    data: {
      email: `${prefix}-claim@example.com`,
      websiteUrl: "https://example.com",
      verificationHash: hashToken(token),
      expiresAt: new Date(Date.now() + REPORT_TOKEN_TTL_MS),
    },
  });
  const holder = client();
  const left = client();
  const right = client();
  const watch = client();
  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  let locked;
  const lockedPromise = new Promise((resolve) => {
    locked = resolve;
  });
  const hold = holder.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ReportEmailLead" WHERE "id" = ${lead.id} FOR UPDATE`;
    locked();
    await released;
  }, { timeout: 20000, maxWait: 5000 });
  await lockedPromise;
  const requestFor = (database) => currentDb.run(database, () => verifyPost(new Request("https://agenticaso.test/api/lead/verify", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://agenticaso.test",
        "x-vercel-forwarded-for": "203.0.113.42",
      },
      body: `token=${token}`,
    })));
  const leftPid = await backendPid(left);
  const rightPid = await backendPid(right);
  const before = sends.length;
  const race = Promise.all([requestFor(left), requestFor(right)]);
  const blocked = await waitForBlocked(watch, [leftPid, rightPid]);
  release();
  await race;
  await hold;
  const stored = await db.reportEmailLead.findUnique({ where: { id: lead.id } });
  assert.equal(blocked.length >= 2, true);
  assert.equal(stored.attemptCount, 1);
  assert.equal(sends.length, before + 1);
  assert.equal(stored.verificationHash, hashToken(token));
  assert.equal(stored.verificationHash.includes(token), false);
});

serial("expired and over-attempt tokens are not claimed", async () => {
  const db = clients[0];
  const expiredToken = randomBytes(32).toString("hex");
  const exhaustedToken = randomBytes(32).toString("hex");
  await db.reportEmailLead.create({
    data: {
      email: `${prefix}-expired@example.com`,
      websiteUrl: "https://example.com",
      verificationHash: hashToken(expiredToken),
      expiresAt: new Date(Date.now() - 1000),
    },
  });
  await db.reportEmailLead.create({
    data: {
      email: `${prefix}-attempts@example.com`,
      websiteUrl: "https://example.com",
      verificationHash: hashToken(exhaustedToken),
      expiresAt: new Date(Date.now() + REPORT_TOKEN_TTL_MS),
      attemptCount: 3,
    },
  });
  const post = (token) => verifyPost(new Request("https://agenticaso.test/api/lead/verify", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://agenticaso.test",
      "x-vercel-forwarded-for": "203.0.113.43",
    },
    body: `token=${token}`,
  }));
  const expired = await post(expiredToken);
  const exhausted = await post(exhaustedToken);
  assert.match(await expired.text(), /expired/i);
  assert.match(await exhausted.text(), /Maximum delivery attempts/);
  const rows = await db.reportEmailLead.findMany({
    where: { email: { in: [`${prefix}-expired@example.com`, `${prefix}-attempts@example.com`] } },
  });
  assert.deepEqual(rows.map((row) => row.status).sort(), ["pending", "pending"]);
  assert.equal(rows.find((row) => row.email.endsWith("-attempts@example.com")).attemptCount, 3);
});

serial("GET does not claim a token and an invalid POST consumes only its quota", async () => {
  const db = clients[0];
  const token = randomBytes(32).toString("hex");
  const lead = await db.reportEmailLead.create({
    data: {
      email: `${prefix}-get@example.com`,
      websiteUrl: "https://example.com",
      verificationHash: hashToken(token),
      expiresAt: new Date(Date.now() + REPORT_TOKEN_TTL_MS),
    },
  });
  const ip = "203.0.113.44";
  const response = await verifyGet(new Request(`https://agenticaso.test/api/lead/verify?token=${token}`, {
    headers: { "x-vercel-forwarded-for": ip },
  }));
  assert.equal(response.status, 200);
  const afterGet = await db.reportEmailLead.findUnique({ where: { id: lead.id } });
  assert.equal(afterGet.status, "pending");
  assert.equal(afterGet.attemptCount, 0);
  assert.equal(afterGet.reportSentAt, null);
  const before = sends.length;
  const invalid = await verifyPost(new Request("https://agenticaso.test/api/lead/verify", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://agenticaso.test",
      "x-vercel-forwarded-for": ip,
    },
    body: "token=not-a-token",
  }));
  assert.match(await invalid.text(), /Invalid verification token/);
  assert.equal(sends.length, before);
  const afterPost = await db.reportEmailLead.findUnique({ where: { id: lead.id } });
  assert.equal(afterPost.attemptCount, 0);
  const postBucket = await db.requestRateBucket.findFirst({ where: { action: "report_verify_post", keyHash: hashToken(ip) } });
  const getBucket = await db.requestRateBucket.findFirst({ where: { action: "report_verify_get", keyHash: hashToken(ip) } });
  const requestBucket = await db.requestRateBucket.findFirst({ where: { action: "report_request", keyHash: hashToken(ip) } });
  assert.equal(postBucket.count, 1);
  assert.equal(getBucket.count, 1);
  assert.equal(requestBucket, null);
});

serial("mocked delivery records verification and a failed confirmation does not resend", async () => {
  const db = clients[0];
  const successToken = randomBytes(32).toString("hex");
  const retryToken = randomBytes(32).toString("hex");
  const success = await db.reportEmailLead.create({
    data: {
      email: `${prefix}-success@example.com`,
      websiteUrl: "https://example.com",
      verificationHash: hashToken(successToken),
      expiresAt: new Date(Date.now() + REPORT_TOKEN_TTL_MS),
    },
  });
  const retry = await db.reportEmailLead.create({
    data: {
      email: `${prefix}-retry@example.com`,
      websiteUrl: "https://example.com",
      verificationHash: hashToken(retryToken),
      expiresAt: new Date(Date.now() + REPORT_TOKEN_TTL_MS),
    },
  });
  const post = (token) => verifyPost(new Request("https://agenticaso.test/api/lead/verify", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://agenticaso.test",
      "x-vercel-forwarded-for": "203.0.113.45",
    },
    body: `token=${token}`,
  }));
  const delivered = await post(successToken);
  assert.match(await delivered.text(), /submitted for email delivery/);
  const saved = await db.reportEmailLead.findUnique({ where: { id: success.id } });
  assert.equal(saved.status, "verified");
  assert.ok(saved.reportSentAt);
  assert.equal(saved.verificationHash.includes(successToken), false);

  const realUpdate = db.reportEmailLead.updateMany.bind(db.reportEmailLead);
  let updates = 0;
  db.reportEmailLead.updateMany = async (args) => {
    updates += 1;
    if (updates === 1) return realUpdate(args);
    return { count: 0 };
  };
  const before = sends.length;
  const response = await post(retryToken);
  db.reportEmailLead.updateMany = realUpdate;
  assert.match(await response.text(), /confirmation could not be recorded/);
  assert.equal(sends.length, before + 1);
  assert.equal(sends.at(-1).options.idempotencyKey, `report-${retry.id}`);
  const pendingConfirmation = await db.reportEmailLead.findUnique({ where: { id: retry.id } });
  assert.equal(pendingConfirmation.status, "processing");
  assert.equal(pendingConfirmation.reportSentAt, null);
});

test.after(async () => {
  restoreDeps();
  const db = clients[0] || client();
  await db.reportEmailLead.deleteMany({ where: { email: { startsWith: prefix } } });
  await db.requestRateBucket.deleteMany({
    where: { action: { in: ["report_request", "report_verify_get", "report_verify_post"] }, keyHash: { in: ["203.0.113.41", "203.0.113.42", "203.0.113.43", "203.0.113.44", "203.0.113.45"].map(hashToken) } },
  });
  await disconnectAll(clients);
});
