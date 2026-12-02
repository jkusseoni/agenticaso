import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseUtcTimestamp } from "../../db/utc-timestamp.js";
import {
  claimTechnicalReport,
  completeTechnicalReport,
  publicTechnicalReport,
  technicalResult,
} from "../report.js";
import {
  handleTechnicalReportList,
  handleTechnicalReportPost,
  handleTechnicalReportRead,
} from "../http.js";
import {
  loadTechnicalRequest,
  markTechnicalRequest,
  renewTechnicalRequest,
  startTechnicalRequest,
} from "../client-key.js";

const KEY = "technical-key-0001";
const SOURCE = "https://shop.example";

function scan() {
  return {
    total: 80,
    verdict: "Ready for a technical review.",
    scanScope: "homepage",
    evidence: { scannedUrl: "https://shop.example", checks: { homepage: { reachable: true } } },
    issues: [{ id: "robots_unverified", pillar: "Found", severity: "medium", problem: "robots.txt could not be verified", evidence: { available: false }, fix: "Check robots.txt." }],
    findings: [
      { key: "discover", score: 70 },
      { key: "understand", score: 75 },
      { key: "recommend", score: 80 },
      { key: "transact", score: 85 },
    ],
  };
}

function memory() {
  const reports = [];
  const websites = [];
  const counters = { provider: 0, usage: 0, paidAudits: 0 };
  let chain = Promise.resolve();
  async function query(strings, ...values) {
    const sql = strings.join(" ");
    if (/AiProviderSpend|UsagePeriod|AiTest|paidAudit/i.test(sql)) counters.provider += 1;
    if (sql.includes('FROM "Workspace"')) return [{ id: values[0], clerkUserId: "user_a" }];
    if (sql.includes('INSERT INTO "Website"')) {
      const [id, workspaceId, domain, url] = values;
      let site = websites.find((item) => item.workspaceId === workspaceId && item.domain === domain);
      if (!site) {
        site = { id, workspaceId, domain, url };
        websites.push(site);
      }
      return [site];
    }
    if (sql.includes('FROM "Website"') && sql.includes("count")) {
      return [{ count: websites.filter((item) => item.workspaceId === values[0]).length }];
    }
    if (sql.includes('FROM "Website"')) {
      return websites
        .filter((item) => item.workspaceId === values[0] && item.domain === values[1])
        .map((item) => ({ id: item.id }));
    }
    if (sql.includes('INSERT INTO "TechnicalReport"')) {
      const [id, workspaceId, websiteId, sourceUrl, scannerVersion, idempotencyKey, requestFingerprint, fence, lease] = values;
      reports.push({
        id, workspaceId, websiteId, sourceUrl, scannerVersion, idempotencyKey, requestFingerprint,
        status: "pending", executionFence: fence, leaseExpiresAt: parseUtcTimestamp(lease),
        attemptCount: 1, createdAt: values[9], updatedAt: values[10],
        scannedAt: null, overallScore: null, foundScore: null, understoodScore: null,
        recommendedScore: null, boughtScore: null, findings: null, evidence: null, issues: null,
        verdict: null, scanScope: null,
      });
      return [{ id }];
    }
    if (sql.includes('UPDATE "TechnicalReport"') && sql.includes("attemptCount")) {
      const [fence, lease, updated, id, workspaceId, fingerprint, maxAttempts, nowStamp] = values;
      const now = parseUtcTimestamp(nowStamp);
      const row = reports.find((item) => item.id === id && item.workspaceId === workspaceId
        && item.requestFingerprint === fingerprint && item.attemptCount < maxAttempts
        && (item.status === "failed" || (item.status === "pending" && item.leaseExpiresAt <= now)));
      if (!row) return [];
      row.status = "pending";
      row.executionFence = fence;
      row.leaseExpiresAt = parseUtcTimestamp(lease);
      row.attemptCount += 1;
      row.updatedAt = updated;
      return [{ id: row.id, websiteId: row.websiteId, executionFence: row.executionFence }];
    }
    if (sql.includes('UPDATE "TechnicalReport"') && sql.includes("'completed'")) {
      const row = reports.find((item) => item.id === values[12] && item.workspaceId === values[13]
        && item.executionFence === values[14] && item.status === "pending");
      if (!row) return [];
      Object.assign(row, {
        status: "completed", scannedAt: values[0], overallScore: values[1], foundScore: values[2],
        understoodScore: values[3], recommendedScore: values[4], boughtScore: values[5],
        findings: JSON.parse(values[6]), evidence: JSON.parse(values[7]), issues: JSON.parse(values[8]),
        verdict: values[9], scanScope: values[10], updatedAt: values[11],
        executionFence: null, leaseExpiresAt: null,
      });
      return [{ ...row }];
    }
    if (sql.includes('UPDATE "TechnicalReport"') && sql.includes("'failed'")) {
      const row = reports.find((item) => item.id === values[1] && item.workspaceId === values[2]
        && item.executionFence === values[3] && item.status === "pending");
      if (!row) return [];
      row.status = "failed";
      row.executionFence = null;
      row.leaseExpiresAt = null;
      row.updatedAt = values[0];
      return [{ id: row.id }];
    }
    if (sql.includes('FROM "TechnicalReport"') && sql.includes("FOR UPDATE")) {
      return reports.filter((item) => item.workspaceId === values[0] && item.idempotencyKey === values[1]).map((item) => ({ ...item }));
    }
    if (sql.includes('FROM "TechnicalReport"') && sql.includes("ORDER BY")) {
      return reports
        .filter((item) => item.workspaceId === values[0])
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.id).localeCompare(String(a.id)))
        .slice(values[2], values[2] + values[1])
        .map((item) => ({ ...item }));
    }
    if (sql.includes('FROM "TechnicalReport"') && sql.includes('"idempotencyKey"')) {
      return reports.filter((item) => item.workspaceId === values[0] && item.idempotencyKey === values[1]).map((item) => ({ ...item }));
    }
    if (sql.includes('FROM "TechnicalReport"')) {
      return reports.filter((item) => item.id === values[0] && item.workspaceId === values[1]).map((item) => ({ ...item }));
    }
    throw new Error(`unexpected sql ${sql.slice(0, 120)}`);
  }
  const tx = { $queryRaw: query };
  return {
    reports, websites, counters,
    $queryRaw: query,
    $transaction(fn) {
      const run = chain.then(() => fn(tx));
      chain = run.then(() => {}, () => {});
      return run;
    },
  };
}

function gate(db, workspaceId = "ws_a") {
  return {
    ok: true,
    prisma: db,
    userId: "user_a",
    workspace: { id: workspaceId },
    entitlements: { planId: "free", entitlements: { websites: 1 } },
  };
}

function deps(db, extra = {}) {
  return {
    requireClerkUser: async () => gate(db, extra.workspaceId),
    isDatabaseConfigured: () => extra.database !== false,
    validateStoreUrl: (url) => (String(url).startsWith("https://") ? { ok: true, href: url, domain: new globalThis.URL(url).host } : { ok: false, error: "Enter a public website URL." }),
    consumeHashedRateLimit: async () => ({ ok: extra.rate !== false }),
    scanStore: extra.scanStore || (async () => scan()),
    ...extra,
  };
}

function post(body) {
  return new Request("https://agenticaso.test/api/technical-reports", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("signed-out and invalid technical report requests are rejected", async () => {
  const db = memory();
  const signedOut = await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY }), {
    ...deps(db),
    requireClerkUser: async () => ({ ok: false, response: Response.json({ error: "Sign in required." }, { status: 401 }) }),
  });
  assert.equal(signedOut.status, 401);
  const invalid = await handleTechnicalReportPost(post({ url: "http://127.0.0.1", idempotencyKey: "short" }), deps(db));
  assert.equal(invalid.status, 422);
});

test("client ownership and evidence are rejected", async () => {
  const db = memory();
  const spoofed = await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY, workspaceId: "ws_other" }), deps(db));
  const invented = await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY, overallScore: 100, evidence: { forged: true } }), deps(db));
  assert.equal(spoofed.status, 422);
  assert.equal(invented.status, 422);
  assert.equal(db.reports.length, 0);
});

test("one workspace claims a request once and another workspace keeps its own key", async () => {
  const db = memory();
  const first = claimTechnicalReport(db, { workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, websiteLimit: 1 });
  const second = claimTechnicalReport(db, { workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, websiteLimit: 1 });
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual([a.decision, b.decision].sort(), ["claimed", "pending"]);
  const other = await claimTechnicalReport(db, { workspaceId: "ws_b", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, websiteLimit: 1 });
  assert.equal(other.decision, "claimed");
  assert.equal(db.reports.length, 2);
});

test("a different fingerprint conflicts and a completed report replays without scanning", async () => {
  const db = memory();
  let scans = 0;
  const saved = await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY }), deps(db, { scanStore: async () => { scans += 1; return scan(); } }));
  assert.equal(saved.status, 201);
  assert.equal(scans, 1);
  const replay = await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY }), deps(db, { scanStore: async () => { scans += 1; return scan(); } }));
  const body = await replay.json();
  assert.equal(replay.status, 200);
  assert.equal(body.replay, true);
  assert.equal(body.report.foundScore, 70);
  assert.equal(body.report.executionFence, undefined);
  assert.equal(scans, 1);
  const conflict = await handleTechnicalReportPost(post({ url: "https://other.example", idempotencyKey: KEY }), deps(db));
  assert.equal(conflict.status, 409);
  assert.equal(scans, 1);
});

test("expired claims recover and a stale fence cannot overwrite a completed report", async () => {
  const db = memory();
  const claimed = await claimTechnicalReport(db, { workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, websiteLimit: 1, now: new Date("2026-12-01T00:00:00Z") });
  db.reports[0].leaseExpiresAt = new Date("2026-12-01T00:00:00Z");
  const recovered = await claimTechnicalReport(db, { workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, websiteLimit: 1, now: new Date("2026-12-01T00:02:00Z") });
  assert.equal(recovered.decision, "claimed");
  assert.equal(db.reports[0].attemptCount, 2);
  const stale = await completeTechnicalReport(db, { id: recovered.id, workspaceId: "ws_a", fence: claimed.fence, result: technicalResult(scan()) });
  assert.equal(stale, null);
  const saved = await completeTechnicalReport(db, { id: recovered.id, workspaceId: "ws_a", fence: recovered.fence, result: technicalResult(scan()) });
  assert.equal(saved.status, "completed");
  const late = await completeTechnicalReport(db, { id: recovered.id, workspaceId: "ws_a", fence: recovered.fence, result: technicalResult(scan()) });
  assert.equal(late, null);
  assert.equal(db.reports.filter((item) => item.status === "completed").length, 1);
});

test("a committed report is replayed when the acknowledgement is lost", async () => {
  const db = memory();
  let scans = 0;
  const original = db.$queryRaw;
  db.$queryRaw = async (strings, ...values) => {
    const sql = strings.join(" ");
    const rows = await original(strings, ...values);
    if (sql.includes('UPDATE "TechnicalReport"') && sql.includes("'completed'")) throw new Error("ack lost");
    return rows;
  };
  const response = await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY }), deps(db, { scanStore: async () => { scans += 1; return scan(); } }));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.replay, true);
  assert.equal(body.report.foundScore, 70);
  assert.equal(scans, 1);
  assert.equal(db.reports.filter((item) => item.status === "completed").length, 1);
});

test("a lost completion acknowledgement stays retryable and does not create a second report", async () => {
  const db = memory();
  const original = db.$queryRaw;
  db.$queryRaw = async (strings, ...values) => {
    if (strings.join(" ").includes("'completed'")) throw new Error("connection lost");
    return original(strings, ...values);
  };
  const response = await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY }), deps(db));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "ambiguous");
  assert.equal(db.reports.length, 1);
  assert.equal(db.reports[0].status, "pending");
});

test("website slots and technical scores are enforced", async () => {
  const db = memory();
  await claimTechnicalReport(db, { workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, websiteLimit: 1 });
  const blocked = await claimTechnicalReport(db, { workspaceId: "ws_a", sourceUrl: "https://second.example", domain: "second.example", idempotencyKey: "technical-key-0002", websiteLimit: 1 });
  assert.equal(blocked.decision, "slot");
  assert.equal(blocked.slot.response.status, 402);
  assert.equal(technicalResult({ ...scan(), total: 101 }), null);
  assert.equal(technicalResult({ ...scan(), findings: scan().findings.map((item) => ({ ...item, score: 1.5 })) }), null);
  assert.equal(technicalResult({ ...scan(), findings: scan().findings.map((item) => item.key === "discover" ? { ...item, score: null } : item) }), null);
  assert.equal(technicalResult({ ...scan(), evidence: null }), null);
  assert.equal(technicalResult({ ...scan(), evidence: [] }), null);
  assert.equal(technicalResult({ ...scan(), issues: [null] }), null);
  assert.equal(technicalResult({ ...scan(), verdict: "  " }), null);
  assert.equal(technicalResult({ ...scan(), issues: [] }).issues.length, 0);
});

test("retrieval is workspace scoped, bounded, and does not scan", async () => {
  const db = memory();
  let scans = 0;
  await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY }), deps(db, { scanStore: async () => { scans += 1; return scan(); } }));
  const list = await handleTechnicalReportList(new Request("https://agenticaso.test/api/technical-reports?limit=500&offset=900"), deps(db, { scanStore: async () => { scans += 1; return scan(); } }));
  const listed = await list.json();
  assert.equal(list.headers.get("cache-control"), "private, no-store");
  assert.equal(listed.limit, 50);
  assert.equal(listed.offset, 200);
  assert.equal(listed.reports.length, 0);
  const owned = await handleTechnicalReportList(new Request("https://agenticaso.test/api/technical-reports"), deps(db));
  const reportId = (await owned.json()).reports[0].id;
  const cross = await handleTechnicalReportRead(new Request("https://agenticaso.test/api/technical-reports/x"), deps(db, { workspaceId: "ws_other" }), reportId);
  assert.equal(cross.status, 404);
  const read = await handleTechnicalReportRead(new Request("https://agenticaso.test/api/technical-reports/x"), deps(db), reportId);
  const body = await read.json();
  assert.equal(body.report.boughtScore, 85);
  assert.equal(body.report.requestFingerprint, undefined);
  assert.equal(scans, 1);
  const unavailable = await handleTechnicalReportList(new Request("https://agenticaso.test/api/technical-reports"), deps(db, { database: false }));
  assert.equal(unavailable.status, 503);
});

test("technical report saves do not reserve usage or increment paid counters", async () => {
  const db = memory();
  const source = readFileSync("lib/technical-report/http.js", "utf8");
  await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY }), deps(db));
  assert.equal(db.counters.provider, 0);
  assert.equal(source.includes("reserveUsage"), false);
  assert.equal(source.includes("AiProviderSpend"), false);
  assert.equal(source.includes("scanStore"), true);
});

test("the homepage keeps one technical request key and the dashboard keeps readiness separate", () => {
  const storage = new Map();
  const memoryStorage = { getItem: (key) => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) };
  const first = startTechnicalRequest(memoryStorage, "user_a", SOURCE, () => "technical-key-0001");
  const reloaded = startTechnicalRequest(memoryStorage, "user_a", SOURCE, () => "technical-key-9999");
  assert.equal(reloaded.idempotencyKey, first.idempotencyKey);
  const otherSite = startTechnicalRequest(memoryStorage, "user_a", "https://other.example", () => "technical-key-0002");
  assert.equal(loadTechnicalRequest(memoryStorage, "user_a", SOURCE).idempotencyKey, first.idempotencyKey);
  assert.equal(otherSite.idempotencyKey, "technical-key-0002");
  const otherAccount = startTechnicalRequest(memoryStorage, "user_b", SOURCE, () => "technical-key-0003");
  assert.equal(otherAccount.idempotencyKey, "technical-key-0003");
  const blocked = renewTechnicalRequest(memoryStorage, "user_a", SOURCE, () => "technical-key-0004");
  assert.equal(blocked.replaced, false);
  assert.equal(blocked.idempotencyKey, first.idempotencyKey);
  markTechnicalRequest(memoryStorage, "user_a", SOURCE, "saved");
  const renewed = renewTechnicalRequest(memoryStorage, "user_a", SOURCE, () => "technical-key-0005");
  assert.equal(renewed.replaced, true);
  assert.equal(renewed.idempotencyKey, "technical-key-0005");
  const page = readFileSync("app/page.js", "utf8");
  const dashboard = readFileSync("app/dashboard/page.js", "utf8");
  const visibility = readFileSync("lib/ai/visibility-v2.js", "utf8");
  const persist = readFileSync("lib/db/persist.js", "utf8");
  const ownership = readFileSync("lib/db/ownership.js", "utf8");
  const technical = readFileSync("lib/technical-report/report.js", "utf8");
  assert.match(page, /Saving performs a fresh server-side technical scan/);
  assert.match(page, /does not start an AI visibility audit/);
  assert.match(page, /Save technical report/);
  assert.match(page, /Scan this website again/);
  assert.match(dashboard, /TECHNICAL READINESS/);
  assert.match(dashboard, /AuditHistory/);
  assert.match(ownership, /FROM "Workspace" WHERE "id" = \$\{workspaceId\} FOR UPDATE/);
  assert.ok(visibility.indexOf("allocateOwnedWebsite") < visibility.indexOf("await siteSignals"));
  assert.ok(visibility.indexOf("allocateOwnedWebsite") < visibility.indexOf("beginPaidVisibility("));
  assert.match(persist, /allocatedWebsite/);
  assert.match(technical, /allocateOwnedWebsite/);
  assert.equal(publicTechnicalReport({ status: "pending", id: "tr", sourceUrl: SOURCE, websiteId: "w", scannerVersion: "homepage-technical-1", createdAt: "t", updatedAt: "t", overallScore: 80 }).overallScore, undefined);
});
