import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseUtcTimestamp } from "../../db/utc-timestamp.js";
import {
  claimTechnicalReport,
  completeTechnicalReport,
  failTechnicalReport,
  listExpiredPendingTechnicalReports,
  publicTechnicalReport,
  recoverExpiredTechnicalReport,
  technicalFingerprint,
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

function fingerprintOf(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function occupiedDomains(state, workspaceId) {
  const domains = new Set();
  for (const row of state.websites) {
    if (row.workspaceId === workspaceId) domains.add(String(row.domain).toLowerCase());
  }
  for (const row of state.reservations) {
    if (row.workspaceId === workspaceId && (row.status === "reserved" || row.status === "held")) {
      domains.add(row.domain);
    }
  }
  return [...domains];
}

function cloneRows(rows) {
  return rows.map((row) => {
    const copy = { ...row };
    if (copy.leaseExpiresAt instanceof Date) copy.leaseExpiresAt = new Date(copy.leaseExpiresAt.getTime());
    if (copy.findings) copy.findings = JSON.parse(JSON.stringify(copy.findings));
    if (copy.evidence) copy.evidence = JSON.parse(JSON.stringify(copy.evidence));
    if (copy.issues) copy.issues = JSON.parse(JSON.stringify(copy.issues));
    return copy;
  });
}

function restoreRows(target, snap) {
  target.splice(0, target.length, ...cloneRows(snap));
}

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
  const reservations = [];
  const subscriptions = [];
  const counters = { provider: 0, usage: 0, paidAudits: 0 };
  let chain = Promise.resolve();

  function asDate(value) {
    if (value instanceof Date) return value;
    try {
      return parseUtcTimestamp(value);
    } catch {
      return value ? new Date(value) : null;
    }
  }

  async function query(strings, ...values) {
    const sql = strings.join(" ");
    if (/AiProviderSpend|UsagePeriod|AiTest|paidAudit/i.test(sql)) counters.provider += 1;
    if (sql.includes("UNION") && sql.includes("WebsiteCapacityReservation")) {
      const domains = occupiedDomains({ websites, reservations }, values[0]);
      if (sql.includes("count(*)")) return [{ occupied: domains.length }];
      return domains.map((domain) => ({ domain }));
    }
    if (sql.includes('INSERT INTO "WebsiteCapacityReservation"')) {
      const [
        id, workspaceId, domain, sourceUrl, purpose, idempotencyKey, requestFingerprint,
        technicalReportId, visibilityOperationId, leaseExpiresAt,
      ] = values;
      const row = {
        id, workspaceId, domain, sourceUrl, purpose, status: "reserved",
        idempotencyKey, requestFingerprint, technicalReportId, visibilityOperationId,
        websiteId: null, leaseExpiresAt: asDate(leaseExpiresAt),
      };
      reservations.push(row);
      return [{ ...row }];
    }
    if (sql.includes('UPDATE "WebsiteCapacityReservation"') && sql.includes(`SET "status" = 'materialized'`)) {
      const [websiteId, , workspaceId, technicalReportId, requestFingerprint, domain] = values;
      const row = reservations.find((item) => (
        item.workspaceId === workspaceId && item.technicalReportId === technicalReportId
        && item.requestFingerprint === requestFingerprint && item.domain === domain
        && item.status === "reserved" && item.websiteId == null
      ));
      if (!row) return [];
      row.status = "materialized";
      row.websiteId = websiteId;
      row.leaseExpiresAt = null;
      return [{ ...row }];
    }
    if (sql.includes('UPDATE "WebsiteCapacityReservation"') && sql.includes(`SET "status" = 'released'`)) {
      const [, workspaceId, technicalReportId, requestFingerprint] = values;
      const row = reservations.find((item) => (
        item.workspaceId === workspaceId && item.technicalReportId === technicalReportId
        && item.requestFingerprint === requestFingerprint
        && (item.status === "reserved" || item.status === "held")
      ));
      if (!row) return [];
      row.status = "released";
      row.websiteId = null;
      row.leaseExpiresAt = null;
      return [{ ...row }];
    }
    if (sql.includes('UPDATE "WebsiteCapacityReservation"') && sql.includes(`SET "status" = 'reserved'`)) {
      const [leaseExpiresAt, , id, workspaceId, purpose, idempotencyKey] = values;
      const row = reservations.find((item) => (
        item.id === id && item.workspaceId === workspaceId && item.purpose === purpose
        && item.idempotencyKey === idempotencyKey && item.status === "released"
      ));
      if (!row) return [];
      row.status = "reserved";
      row.websiteId = null;
      row.leaseExpiresAt = asDate(leaseExpiresAt);
      return [{ ...row }];
    }
    if (sql.includes('UPDATE "WebsiteCapacityReservation"')) {
      const [leaseExpiresAt, , id, workspaceId] = values;
      const row = reservations.find((item) => (
        item.id === id && item.workspaceId === workspaceId && item.status === "reserved"
      ));
      if (!row) return [];
      row.leaseExpiresAt = asDate(leaseExpiresAt);
      return [{ ...row }];
    }
    if (sql.includes('FROM "WebsiteCapacityReservation"') && sql.includes('"idempotencyKey" =')) {
      const row = reservations.find((item) => (
        item.workspaceId === values[0] && item.purpose === values[1] && item.idempotencyKey === values[2]
      ));
      return row ? [{ ...row }] : [];
    }
    if (sql.includes('FROM "WebsiteCapacityReservation"')) {
      const row = reservations.find((item) => (
        item.workspaceId === values[0] && item.technicalReportId === values[1] && item.purpose === "technical"
      ));
      return row ? [{ ...row }] : [];
    }
    if (sql.includes('INSERT INTO "Website"')) {
      const [id, workspaceId, domain, url] = values;
      let site = websites.find((item) => item.workspaceId === workspaceId && item.domain === domain);
      if (!site) {
        site = { id, workspaceId, domain, url };
        websites.push(site);
      }
      return [site];
    }
    if (sql.includes('FROM "Subscription"')) {
      const row = subscriptions.find((item) => item.workspaceId === values[0]);
      return row ? [{ ...row }] : [];
    }
    if (sql.includes('FROM "Workspace"')) return [{ id: values[0], clerkUserId: "user_a" }];
    if (sql.includes('INSERT INTO "TechnicalReport"')) {
      const [id, workspaceId, websiteId, sourceUrl, scannerVersion, idempotencyKey, requestFingerprint, fence, lease] = values;
      reports.push({
        id, workspaceId, websiteId, sourceUrl, scannerVersion, idempotencyKey, requestFingerprint,
        status: "pending", executionFence: fence, leaseExpiresAt: asDate(lease),
        attemptCount: 1, createdAt: values[9], updatedAt: values[10],
        scannedAt: null, overallScore: null, foundScore: null, understoodScore: null,
        recommendedScore: null, boughtScore: null, findings: null, evidence: null, issues: null,
        verdict: null, scanScope: null,
      });
      return [{ id }];
    }
    if (sql.includes('UPDATE "TechnicalReport"') && sql.includes("attemptCount")) {
      const [fence, lease, updated, id, workspaceId, fingerprint, maxAttempts, nowStamp] = values;
      const now = asDate(nowStamp);
      const row = reports.find((item) => item.id === id && item.workspaceId === workspaceId
        && item.requestFingerprint === fingerprint && item.attemptCount < maxAttempts
        && (item.status === "failed" || (item.status === "pending" && item.leaseExpiresAt <= now)));
      if (!row) return [];
      row.status = "pending";
      row.executionFence = fence;
      row.leaseExpiresAt = asDate(lease);
      row.attemptCount += 1;
      row.updatedAt = updated;
      return [{ id: row.id, websiteId: row.websiteId, executionFence: row.executionFence }];
    }
    if (sql.includes('UPDATE "TechnicalReport"') && sql.includes("'completed'")) {
      const websiteId = values[0];
      const id = values[13];
      const workspaceId = values[14];
      const fence = values[15];
      const now = asDate(values[16]);
      const row = reports.find((item) => item.id === id && item.workspaceId === workspaceId
        && item.executionFence === fence && item.status === "pending"
        && item.leaseExpiresAt && item.leaseExpiresAt.getTime() > now.getTime()
        && (item.websiteId == null || item.websiteId === websiteId));
      if (!row) return [];
      Object.assign(row, {
        status: "completed",
        websiteId,
        scannedAt: values[1],
        overallScore: values[2],
        foundScore: values[3],
        understoodScore: values[4],
        recommendedScore: values[5],
        boughtScore: values[6],
        findings: JSON.parse(values[7]),
        evidence: JSON.parse(values[8]),
        issues: JSON.parse(values[9]),
        verdict: values[10],
        scanScope: values[11],
        updatedAt: values[12],
        executionFence: null,
        leaseExpiresAt: null,
      });
      return [{ ...row }];
    }
    if (sql.includes('UPDATE "TechnicalReport"') && sql.includes("'failed'")) {
      const [updated, id, workspaceId, fence] = values;
      const row = reports.find((item) => item.id === id && item.workspaceId === workspaceId
        && item.executionFence === fence && item.status === "pending");
      if (!row) return [];
      row.status = "failed";
      row.executionFence = null;
      row.leaseExpiresAt = null;
      row.updatedAt = updated;
      return [{ id: row.id, requestFingerprint: row.requestFingerprint }];
    }
    if (sql.includes('FROM "TechnicalReport"') && sql.includes("'pending'") && sql.includes("leaseExpiresAt")) {
      const workspaceScoped = sql.includes('"workspaceId" =');
      const workspaceId = workspaceScoped ? values[0] : null;
      const now = asDate(workspaceScoped ? values[1] : values[0]);
      const take = Number(workspaceScoped ? values[2] : values[1]) || 100;
      return reports
        .filter((item) => item.status === "pending" && item.leaseExpiresAt && item.leaseExpiresAt.getTime() <= now.getTime()
          && (!workspaceId || item.workspaceId === workspaceId))
        .sort((a, b) => a.leaseExpiresAt.getTime() - b.leaseExpiresAt.getTime() || String(a.id).localeCompare(String(b.id)))
        .slice(0, take)
        .map((item) => ({ ...item }));
    }
    if (sql.includes('FROM "TechnicalReport"') && sql.includes("FOR UPDATE") && sql.includes('"idempotencyKey" =')) {
      return reports.filter((item) => item.workspaceId === values[0] && item.idempotencyKey === values[1]).map((item) => ({ ...item }));
    }
    if (sql.includes('FROM "TechnicalReport"') && sql.includes("FOR UPDATE")) {
      return reports.filter((item) => item.id === values[0] && item.workspaceId === values[1]).map((item) => ({ ...item }));
    }
    if (sql.includes('FROM "TechnicalReport"') && sql.includes("ORDER BY")) {
      return reports
        .filter((item) => item.workspaceId === values[0])
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.id).localeCompare(String(a.id)))
        .slice(values[2], values[2] + values[1])
        .map((item) => ({ ...item }));
    }
    if (sql.includes('FROM "TechnicalReport"') && sql.includes('"idempotencyKey" =')) {
      return reports.filter((item) => item.workspaceId === values[0] && item.idempotencyKey === values[1]).map((item) => ({ ...item }));
    }
    if (sql.includes('FROM "TechnicalReport"')) {
      return reports.filter((item) => item.id === values[0] && item.workspaceId === values[1]).map((item) => ({ ...item }));
    }
    throw new Error(`unexpected sql ${sql.slice(0, 160)}`);
  }

  const db = {
    reports,
    websites,
    reservations,
    subscriptions,
    counters,
    async $queryRaw(...args) {
      return query(...args);
    },
    $transaction(fn) {
      const run = chain.then(async () => {
        const snap = {
          reports: cloneRows(reports),
          websites: cloneRows(websites),
          reservations: cloneRows(reservations),
          subscriptions: cloneRows(subscriptions),
        };
        const tx = { $queryRaw: (...args) => db.$queryRaw(...args) };
        try {
          return await fn(tx);
        } catch (error) {
          restoreRows(reports, snap.reports);
          restoreRows(websites, snap.websites);
          restoreRows(reservations, snap.reservations);
          restoreRows(subscriptions, snap.subscriptions);
          throw error;
        }
      });
      chain = run.then(() => {}, () => {});
      return run;
    },
  };
  return db;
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

function seedHistorical(db, overrides = {}) {
  const sourceUrl = overrides.sourceUrl || "https://legacy.example";
  const row = {
    id: overrides.id || "tr_hist",
    workspaceId: overrides.workspaceId || "ws_a",
    websiteId: overrides.websiteId || "site_hist",
    sourceUrl,
    scannerVersion: "homepage-technical-1",
    idempotencyKey: overrides.idempotencyKey || "technical-key-hist01",
    requestFingerprint: overrides.requestFingerprint || fingerprintOf(sourceUrl),
    status: overrides.status || "completed",
    executionFence: overrides.executionFence || null,
    leaseExpiresAt: overrides.leaseExpiresAt || null,
    attemptCount: overrides.attemptCount || 1,
    createdAt: "2026-01-01 00:00:00.000",
    updatedAt: "2026-01-01 00:00:00.000",
    scannedAt: overrides.status === "pending" || overrides.status === "failed" ? null : "2026-01-01 00:00:00.000",
    overallScore: overrides.status === "completed" ? 64 : null,
    foundScore: overrides.status === "completed" ? 60 : null,
    understoodScore: overrides.status === "completed" ? 61 : null,
    recommendedScore: overrides.status === "completed" ? 62 : null,
    boughtScore: overrides.status === "completed" ? 63 : null,
    findings: overrides.status === "completed" ? scan().findings : null,
    evidence: overrides.status === "completed" ? scan().evidence : null,
    issues: overrides.status === "completed" ? scan().issues : null,
    verdict: overrides.status === "completed" ? "Historical ready." : null,
    scanScope: overrides.status === "completed" ? "homepage" : null,
    ...overrides,
  };
  db.reports.push(row);
  if (row.websiteId && !db.websites.some((item) => item.id === row.websiteId)) {
    db.websites.push({
      id: row.websiteId,
      workspaceId: row.workspaceId,
      domain: new globalThis.URL(row.sourceUrl).host,
      url: row.sourceUrl,
    });
  }
  return row;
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

test("a new-domain claim creates no Website and list/detail hide reservation data", async () => {
  const db = memory();
  const claimed = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY,
  });
  assert.equal(claimed.decision, "claimed");
  assert.equal(claimed.websiteId, null);
  assert.equal(db.websites.length, 0);
  assert.equal(db.reports[0].websiteId, null);
  assert.equal(db.reservations.length, 1);
  assert.equal(db.reservations[0].status, "reserved");
  assert.equal(db.reservations[0].websiteId, null);
  const listed = await handleTechnicalReportList(new Request("https://agenticaso.test/api/technical-reports"), deps(db));
  const body = await listed.json();
  assert.equal(body.reports[0].websiteId, null);
  assert.equal(body.reports[0].kind, "technical");
  assert.equal(body.reports[0].executionFence, undefined);
  assert.equal(body.reports[0].requestFingerprint, undefined);
  assert.equal(body.reports[0].reservation, undefined);
  const publicPending = publicTechnicalReport(db.reports[0]);
  assert.equal(publicPending.websiteId, null);
  assert.equal(publicPending.executionFence, undefined);
  assert.equal(publicPending.requestFingerprint, undefined);
  assert.equal(publicPending.overallScore, undefined);
});

test("one workspace claims a request once and another workspace keeps its own key", async () => {
  const db = memory();
  const first = claimTechnicalReport(db, { workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY });
  const second = claimTechnicalReport(db, { workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY });
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual([a.decision, b.decision].sort(), ["claimed", "pending"]);
  const other = await claimTechnicalReport(db, { workspaceId: "ws_b", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY });
  assert.equal(other.decision, "claimed");
  assert.equal(db.reports.length, 2);
  assert.equal(db.websites.length, 0);
});

test("successful completion materializes the Website atomically", async () => {
  const db = memory();
  const claimed = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY,
  });
  assert.equal(db.websites.length, 0);
  const saved = await completeTechnicalReport(db, {
    id: claimed.id, workspaceId: "ws_a", fence: claimed.fence, result: technicalResult(scan()),
  });
  assert.equal(saved.status, "completed");
  assert.ok(saved.websiteId);
  assert.equal(db.websites.length, 1);
  assert.equal(db.websites[0].domain, "shop.example");
  assert.equal(db.reports[0].websiteId, saved.websiteId);
  assert.equal(db.reservations[0].status, "materialized");
  assert.equal(db.reservations[0].websiteId, saved.websiteId);
  assert.equal(occupiedDomains(db, "ws_a").length, 1);
});

test("confirmed failure releases capacity so another domain can admit", async () => {
  const db = memory();
  const claimed = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY,
  });
  const failed = await failTechnicalReport(db, {
    id: claimed.id, workspaceId: "ws_a", fence: claimed.fence,
  });
  assert.equal(failed.id, claimed.id);
  assert.equal(db.reports[0].status, "failed");
  assert.equal(db.reports[0].idempotencyKey, KEY);
  assert.equal(db.websites.length, 0);
  assert.equal(db.reservations[0].status, "released");
  assert.equal(occupiedDomains(db, "ws_a").length, 0);
  const other = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: "https://other.example", domain: "other.example", idempotencyKey: "technical-key-0002",
  });
  assert.equal(other.decision, "claimed");
  assert.equal(other.websiteId, null);
  assert.equal(db.reservations.filter((item) => item.status === "reserved").length, 1);
});

test("same-key retry reacquires capacity and a different fingerprint conflicts", async () => {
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

  const retryDb = memory();
  const first = await claimTechnicalReport(retryDb, {
    workspaceId: "ws_a", sourceUrl: "https://retry.example", domain: "retry.example", idempotencyKey: "technical-key-retry1",
  });
  await failTechnicalReport(retryDb, { id: first.id, workspaceId: "ws_a", fence: first.fence });
  const retried = await claimTechnicalReport(retryDb, {
    workspaceId: "ws_a", sourceUrl: "https://retry.example", domain: "retry.example", idempotencyKey: "technical-key-retry1",
  });
  assert.equal(retried.decision, "claimed");
  assert.notEqual(retried.fence, first.fence);
  assert.equal(retryDb.reservations.find((item) => item.idempotencyKey === "technical-key-retry1").status, "reserved");
  assert.equal(retryDb.reports.filter((item) => item.idempotencyKey === "technical-key-retry1").length, 1);
});

test("a full workspace rejects retry of a released failed key", async () => {
  const db = memory();
  const first = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY,
  });
  await failTechnicalReport(db, { id: first.id, workspaceId: "ws_a", fence: first.fence });
  const occupier = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: "https://taken.example", domain: "taken.example", idempotencyKey: "technical-key-0002",
  });
  assert.equal(occupier.decision, "claimed");
  const blocked = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY,
  });
  assert.equal(blocked.decision, "slot");
  assert.equal(blocked.slot.response.status, 402);
  assert.equal(db.reports.find((item) => item.idempotencyKey === KEY).status, "failed");
  assert.equal(db.reservations.find((item) => item.idempotencyKey === KEY).status, "released");
});

test("expired claims recover and a stale fence cannot complete or release", async () => {
  const db = memory();
  const claimed = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:00:00Z"),
  });
  db.reports[0].leaseExpiresAt = new Date("2026-12-01T00:00:00Z");
  const recovered = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:02:00Z"),
  });
  assert.equal(recovered.decision, "claimed");
  assert.equal(db.reports[0].attemptCount, 2);
  assert.equal(db.reservations[0].status, "reserved");
  const staleComplete = await completeTechnicalReport(db, {
    id: recovered.id, workspaceId: "ws_a", fence: claimed.fence, result: technicalResult(scan()),
  });
  assert.equal(staleComplete, null);
  assert.equal(db.websites.length, 0);
  const staleFail = await failTechnicalReport(db, {
    id: recovered.id, workspaceId: "ws_a", fence: claimed.fence,
  });
  assert.equal(staleFail, null);
  assert.equal(db.reservations[0].status, "reserved");
  const saved = await completeTechnicalReport(db, {
    id: recovered.id, workspaceId: "ws_a", fence: recovered.fence, result: technicalResult(scan()), now: new Date("2026-12-01T00:02:10Z"),
  });
  assert.equal(saved.status, "completed");
  const late = await completeTechnicalReport(db, {
    id: recovered.id, workspaceId: "ws_a", fence: recovered.fence, result: technicalResult(scan()),
  });
  assert.equal(late, null);
  assert.equal(db.reports.filter((item) => item.status === "completed").length, 1);
});

test("expired technical recovery fails the current fence and a stale worker cannot release a reclaim", async () => {
  const db = memory();
  const claimed = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:00:00Z"),
  });
  db.reports[0].leaseExpiresAt = new Date("2026-12-01T00:00:00Z");
  const listed = await listExpiredPendingTechnicalReports(db, { now: new Date("2026-12-01T00:02:00Z"), take: 10 });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, claimed.id);
  const recovered = await recoverExpiredTechnicalReport(db, {
    id: claimed.id, workspaceId: "ws_a", now: new Date("2026-12-01T00:02:00Z"),
  });
  assert.equal(recovered.status, "released");
  assert.equal(recovered.attemptCount, 1);
  assert.equal(db.reports[0].status, "failed");
  assert.equal(db.reports[0].idempotencyKey, KEY);
  assert.equal(db.reservations[0].status, "released");
  assert.equal(db.websites.length, 0);
  const duplicate = await recoverExpiredTechnicalReport(db, {
    id: claimed.id, workspaceId: "ws_a", now: new Date("2026-12-01T00:03:00Z"),
  });
  assert.equal(duplicate.status, "already_failed");

  const again = memory();
  const first = await claimTechnicalReport(again, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:00:00Z"),
  });
  again.reports[0].leaseExpiresAt = new Date("2026-12-01T00:00:00Z");
  const reclaimed = await claimTechnicalReport(again, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:02:00Z"),
  });
  assert.equal(reclaimed.decision, "claimed");
  assert.notEqual(reclaimed.fence, first.fence);
  const stale = await recoverExpiredTechnicalReport(again, {
    id: first.id, workspaceId: "ws_a", now: new Date("2026-12-01T00:02:10Z"),
  });
  assert.equal(stale.status, "pending");
  assert.equal(again.reports[0].status, "pending");
  assert.equal(again.reservations[0].status, "reserved");
  const staleFail = await failTechnicalReport(again, { id: first.id, workspaceId: "ws_a", fence: first.fence });
  assert.equal(staleFail, null);
  assert.equal(again.reservations[0].status, "reserved");
});

test("an abandoned expired reservation is recovered before a new-domain admission is rejected", async () => {
  const db = memory();
  const claimed = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:00:00Z"),
  });
  assert.equal(claimed.decision, "claimed");
  db.reports[0].leaseExpiresAt = new Date("2026-12-01T00:00:00Z");
  const occupier = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: "https://other.example", domain: "other.example", idempotencyKey: "technical-key-0002",
    now: new Date("2026-12-01T00:02:00Z"),
  });
  assert.equal(occupier.decision, "claimed");
  assert.equal(occupier.websiteId, null);
  assert.equal(db.reports.find((item) => item.idempotencyKey === KEY).status, "failed");
  assert.equal(db.reservations.find((item) => item.idempotencyKey === KEY).status, "released");
  assert.equal(db.reservations.find((item) => item.idempotencyKey === "technical-key-0002").status, "reserved");
  assert.equal(db.websites.length, 0);
});

test("expired recovery unblocks another domain and preserves exhausted retry limits", async () => {
  const db = memory();
  const claimed = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:00:00Z"),
  });
  db.reports[0].leaseExpiresAt = new Date("2026-12-01T00:00:00Z");
  db.reports[0].attemptCount = 3;
  const recovered = await recoverExpiredTechnicalReport(db, {
    id: claimed.id, workspaceId: "ws_a", now: new Date("2026-12-01T00:02:00Z"),
  });
  assert.equal(recovered.status, "released");
  assert.equal(recovered.attemptCount, 3);
  const occupier = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: "https://other.example", domain: "other.example", idempotencyKey: "technical-key-0002",
    now: new Date("2026-12-01T00:03:00Z"),
  });
  assert.equal(occupier.decision, "claimed");
  const exhausted = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:04:00Z"),
  });
  assert.equal(exhausted.decision, "exhausted");
  assert.equal(db.reports.find((item) => item.idempotencyKey === KEY).idempotencyKey, KEY);
});

test("new technical reports missing a reservation fail closed and historical pending reports recover without rewriting Websites", async () => {
  const db = memory();
  const claimed = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:00:00Z"),
  });
  db.reservations.splice(0, db.reservations.length);
  db.reports[0].leaseExpiresAt = new Date("2026-12-01T00:00:00Z");
  const missing = await recoverExpiredTechnicalReport(db, {
    id: claimed.id, workspaceId: "ws_a", now: new Date("2026-12-01T00:02:00Z"),
  });
  assert.equal(missing.status, "missing_reservation");
  assert.equal(db.reports[0].status, "pending");
  const stolen = await recoverExpiredTechnicalReport(db, {
    id: claimed.id, workspaceId: "ws_b", now: new Date("2026-12-01T00:02:00Z"),
  });
  assert.equal(stolen.status, "not_found");

  const historical = memory();
  const pending = seedHistorical(historical, {
    id: "tr_hist_pending_rec",
    websiteId: "site_hist_pending_rec",
    idempotencyKey: "technical-key-hist04",
    sourceUrl: "https://pending-recover.example",
    requestFingerprint: fingerprintOf("https://pending-recover.example"),
    status: "pending",
    executionFence: "histfence000000000000000000000000",
    leaseExpiresAt: new Date("2026-12-01T00:00:00Z"),
    attemptCount: 1,
  });
  const recovered = await recoverExpiredTechnicalReport(historical, {
    id: pending.id, workspaceId: "ws_a", now: new Date("2026-12-01T00:02:00Z"),
  });
  assert.equal(recovered.status, "released");
  assert.equal(recovered.capacity, "historical");
  assert.equal(historical.reports[0].status, "failed");
  assert.equal(historical.reports[0].websiteId, "site_hist_pending_rec");
  assert.equal(historical.websites[0].id, "site_hist_pending_rec");
  assert.equal(historical.reservations.length, 0);
});

test("an expired lease cannot complete and exhausted attempts stay failed", async () => {
  const db = memory();
  const claimed = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:00:00Z"),
  });
  db.reports[0].leaseExpiresAt = new Date("2026-12-01T00:00:00Z");
  const expired = await completeTechnicalReport(db, {
    id: claimed.id, workspaceId: "ws_a", fence: claimed.fence, result: technicalResult(scan()), now: new Date("2026-12-01T00:02:00Z"),
  });
  assert.equal(expired, null);
  assert.equal(db.websites.length, 0);
  assert.equal(db.reports[0].status, "pending");

  db.reports[0].attemptCount = 3;
  const exhausted = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:03:00Z"),
  });
  assert.equal(exhausted.decision, "exhausted");
  assert.equal(db.reports[0].status, "failed");
  assert.equal(db.reports[0].idempotencyKey, KEY);
  assert.equal(db.reservations[0].status, "released");
  const again = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY, now: new Date("2026-12-01T00:04:00Z"),
  });
  assert.equal(again.decision, "exhausted");
});

test("historical schema-24 reports replay, retain their Website, and do not create reservations", async () => {
  const db = memory();
  seedHistorical(db, { status: "completed" });
  let scans = 0;
  const replay = await handleTechnicalReportPost(
    post({ url: "https://legacy.example", idempotencyKey: "technical-key-hist01" }),
    deps(db, { scanStore: async () => { scans += 1; return scan(); } }),
  );
  const body = await replay.json();
  assert.equal(replay.status, 200);
  assert.equal(body.replay, true);
  assert.equal(body.report.overallScore, 64);
  assert.equal(scans, 0);
  assert.equal(db.reservations.length, 0);
  assert.equal(db.websites.length, 1);

  const pending = seedHistorical(db, {
    id: "tr_hist_pending",
    websiteId: "site_hist_pending",
    idempotencyKey: "technical-key-hist02",
    sourceUrl: "https://pending-legacy.example",
    requestFingerprint: fingerprintOf("https://pending-legacy.example"),
    status: "pending",
    executionFence: "livefence000000000000000000000000",
    leaseExpiresAt: new Date("2026-12-02T12:00:00Z"),
    attemptCount: 1,
  });
  const completed = await completeTechnicalReport(db, {
    id: pending.id,
    workspaceId: "ws_a",
    fence: pending.executionFence,
    result: technicalResult({ ...scan(), evidence: { scannedUrl: pending.sourceUrl, checks: { homepage: { reachable: true } } } }),
    now: new Date("2026-12-02T11:59:00Z"),
  });
  assert.equal(completed.status, "completed");
  assert.equal(completed.websiteId, "site_hist_pending");
  assert.equal(db.reservations.length, 0);
  assert.equal(db.websites.filter((item) => item.id === "site_hist_pending").length, 1);

  const failed = seedHistorical(db, {
    id: "tr_hist_failed",
    websiteId: "site_hist_failed",
    idempotencyKey: "technical-key-hist03",
    sourceUrl: "https://failed-legacy.example",
    requestFingerprint: fingerprintOf("https://failed-legacy.example"),
    status: "failed",
    executionFence: null,
    leaseExpiresAt: null,
    attemptCount: 1,
  });
  const recovered = await claimTechnicalReport(db, {
    workspaceId: "ws_a",
    sourceUrl: failed.sourceUrl,
    domain: "failed-legacy.example",
    idempotencyKey: failed.idempotencyKey,
    now: new Date("2026-12-02T12:00:00Z"),
  });
  assert.equal(recovered.decision, "claimed");
  assert.equal(recovered.websiteId, "site_hist_failed");
  assert.equal(db.reservations.length, 0);
  assert.equal(db.websites.some((item) => item.id === "site_hist_failed"), true);
});

test("a committed report is replayed when the acknowledgement is lost", async () => {
  const db = memory();
  let scans = 0;
  const original = db.$transaction.bind(db);
  db.$transaction = async (fn) => {
    const result = await original(fn);
    if (result?.status === "completed") throw new Error("ack lost");
    return result;
  };
  const response = await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY }), deps(db, { scanStore: async () => { scans += 1; return scan(); } }));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.replay, true);
  assert.equal(body.report.foundScore, 70);
  assert.equal(scans, 1);
  assert.equal(db.reports.filter((item) => item.status === "completed").length, 1);
  assert.equal(db.reservations[0].status, "materialized");
});

test("a lost completion acknowledgement stays retryable and does not create a second report", async () => {
  const db = memory();
  const original = db.$queryRaw.bind(db);
  db.$queryRaw = async (strings, ...values) => {
    if (strings.join(" ").includes("'completed'")) throw new Error("connection lost");
    return original(strings, ...values);
  };
  const response = await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY }), deps(db));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "ambiguous");
  assert.equal(db.reports.length, 1);
  assert.equal(db.reports[0].status, "pending");
  assert.equal(db.websites.length, 0);
  assert.equal(db.reservations[0].status, "reserved");
});

test("website slots and technical scores are enforced without creating a Website on reject", async () => {
  const db = memory();
  await claimTechnicalReport(db, { workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY });
  const blocked = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: "https://second.example", domain: "second.example", idempotencyKey: "technical-key-0002",
  });
  assert.equal(blocked.decision, "slot");
  assert.equal(blocked.slot.response.status, 402);
  assert.equal(db.reports.length, 1);
  assert.equal(db.reservations.length, 1);
  assert.equal(db.websites.length, 0);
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
  assert.equal(body.report.executionFence, undefined);
  assert.equal(scans, 1);
  const unavailable = await handleTechnicalReportList(new Request("https://agenticaso.test/api/technical-reports"), deps(db, { database: false }));
  assert.equal(unavailable.status, 503);
});

test("cross-workspace completion and failure are rejected", async () => {
  const db = memory();
  const claimed = await claimTechnicalReport(db, {
    workspaceId: "ws_a", sourceUrl: SOURCE, domain: "shop.example", idempotencyKey: KEY,
  });
  const stolen = await completeTechnicalReport(db, {
    id: claimed.id, workspaceId: "ws_b", fence: claimed.fence, result: technicalResult(scan()),
  });
  assert.equal(stolen, null);
  assert.equal(db.reports[0].status, "pending");
  assert.equal(db.websites.length, 0);
  const stolenFail = await failTechnicalReport(db, {
    id: claimed.id, workspaceId: "ws_b", fence: claimed.fence,
  });
  assert.equal(stolenFail, null);
  assert.equal(db.reservations[0].status, "reserved");
});

test("technical report saves do not reserve usage or increment paid counters", async () => {
  const db = memory();
  const source = readFileSync("lib/technical-report/http.js", "utf8");
  await handleTechnicalReportPost(post({ url: SOURCE, idempotencyKey: KEY }), deps(db));
  assert.equal(db.counters.provider, 0);
  assert.equal(source.includes("reserveUsage"), false);
  assert.equal(source.includes("AiProviderSpend"), false);
  assert.equal(source.includes("scanStore"), true);
  assert.equal(source.includes("beginPaidVisibility"), false);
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
  assert.match(dashboard, /readDashboardReports/);
  assert.match(readFileSync("lib/dashboard/report-reader.js", "utf8"), /rows.map\(mapTechnicalReadinessReport\)/);
  assert.match(ownership, /FROM "Workspace" WHERE "id" = \$\{workspaceId\} FOR UPDATE/);
  assert.equal(visibility.includes("allocateOwnedWebsite"), false);
  assert.ok(visibility.indexOf("beginPaidVisibility(") < visibility.indexOf("await siteSignals"));
  assert.match(persist, /allocatedWebsite/);
  assert.match(technical, /getOrCreateWebsite/);
  assert.match(technical, /admitCapacityReservation/);
  assert.equal(technical.includes("allocateOwnedWebsite"), false);
  assert.equal(publicTechnicalReport({ status: "pending", id: "tr", sourceUrl: SOURCE, websiteId: null, scannerVersion: "homepage-technical-1", createdAt: "t", updatedAt: "t", overallScore: 80, executionFence: "x" }).overallScore, undefined);
  assert.equal(publicTechnicalReport({ status: "pending", id: "tr", sourceUrl: SOURCE, websiteId: null, scannerVersion: "homepage-technical-1", createdAt: "t", updatedAt: "t" }).websiteId, null);
  assert.equal(publicTechnicalReport({ status: "completed", id: "tr", sourceUrl: SOURCE, websiteId: null, scannerVersion: "homepage-technical-1", createdAt: "t", updatedAt: "t", overallScore: 80 }).overallScore, undefined);
  assert.equal(publicTechnicalReport({ status: "completed", id: "tr", sourceUrl: SOURCE, websiteId: "site_1", scannerVersion: "homepage-technical-1", createdAt: "t", updatedAt: "t", overallScore: 80 }).overallScore, 80);
  assert.match(technical, /recoverAbandonedVisibilityCapacity/);
  assert.ok(technical.indexOf("recoverAbandonedVisibilityCapacity") < technical.indexOf("recoverAbandonedTechnicalCapacity"));
  assert.equal(technicalFingerprint(SOURCE).length, 64);
});
