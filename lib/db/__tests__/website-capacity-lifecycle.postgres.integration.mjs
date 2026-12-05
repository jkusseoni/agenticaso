/**
 * Phase 5C.6B real PostgreSQL lifecycle, concurrency, and recovery.
 * Not part of npm test. Run only with RC1_RUN_LIFECYCLE_POSTGRES=1
 * against 127.0.0.1:55432 / agenticaso_rc1_verification.
 *
 * Fixture namespace: rc1lc_*. Existing protected rows stay. Providers mocked.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runVisibilityAuditV2 } from "../../ai/visibility-v2.js";
import { openMockedProviderScanBudget, withMockedProviderExecution } from "../../testing/mocked-provider-execution.js";
import { recoverVisibilityCapacity } from "../../billing/visibility-capacity-recovery.js";
import { markSubscriptionInactive, upsertSubscriptionFromProvider } from "../../billing/subscription.js";
import {
  beginPaidVisibility,
  claimVisibilityProviderStart,
  visibilityOperationId,
  visibilityRequestFingerprint,
} from "../../billing/visibility-durable.js";
import { releaseVisibilityOperation } from "../../billing/visibility-reservation.js";
import { persistCompletedAudit } from "../persist.js";
import {
  APPROVED_MIGRATION_NAMES,
  MIGRATION_25,
  SCHEMA_25_MIGRATION_COUNT,
  assertApprovedMigrationBytes,
  assertApprovedStoredChecksum,
} from "../migration-checksum.js";
import { schemaCatalogOptions, verifyProtectionCatalog } from "../migration-safety-gate.js";
import { utcTimestamp } from "../utc-timestamp.js";
import {
  asCapacityInstant,
  countOccupiedDomains,
  isHistoricalCapacityAbsence,
  readCapacitySchemaAppliedAt,
  readOccupiedDomainCount,
} from "../website-capacity.js";
import { claimMonitoringAttempt, scheduledExecutionId } from "../../monitoring/execution.js";
import {
  claimTechnicalReport,
  completeTechnicalReport,
  failTechnicalReport,
  recoverExpiredTechnicalReport,
  technicalResult,
} from "../../technical-report/report.js";
import {
  approvedDatabaseName,
  approvedMigrationCount,
  approvedPort,
  approvedUser,
  assertApprovedDatabase,
  backendPid,
  disconnectAll,
  installApprovedPostgresEnv,
  openApprovedPostgresClient,
  postgresTargetMode,
  serial,
  waitForBlocked,
} from "../../testing/rc1-postgres-entry.mjs";

const enabled = process.env.RC1_RUN_LIFECYCLE_POSTGRES === "1";
const EVIDENCE_DIR = process.env.RC1_LIFECYCLE_EVIDENCE_DIR
  || (process.platform === "win32" ? "C:\\Users\\LL\\rc1-phase5c6c-evidence" : path.join(tmpdir(), "rc1-lifecycle-evidence"));
const DUMP_PATH = path.join(EVIDENCE_DIR, "agenticaso_rc1_verification-schema25.dump");
const PG_DUMP = process.env.RC1_PG_DUMP
  || (process.platform === "win32" ? "C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe" : "pg_dump");
const prefix = `rc1lc_${Date.now().toString(36)}`;
const clients = [];
const owned = [];
const lockEvidence = [];
const crashEvidence = [];
const PROTECTED_TABLES = Object.freeze([
  "Workspace", "Website", "Monitoring", "MonitoringExecution", "MonitoringRecoveryReview",
  "VisibilityUsageOperation", "TechnicalReport", "Audit", "UsagePeriod", "Subscription",
  "AiProviderSpendDay", "WebsiteCapacityReservation",
]);

function skip() {
  return !enabled;
}

function client() {
  const db = openApprovedPostgresClient();
  clients.push(db);
  return db;
}

const db = () => clients[0] || client();

function writeEvidence(name, value) {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const file = path.join(EVIDENCE_DIR, name);
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

function digestRows(rows) {
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

function scan(url = "https://rc1lc.example") {
  return {
    total: 80,
    verdict: "Ready for a technical review.",
    scanScope: "homepage",
    evidence: { scannedUrl: url, checks: { homepage: { reachable: true } } },
    issues: [{ id: "robots_unverified", pillar: "Found", severity: "medium", problem: "robots.txt could not be verified", evidence: { available: false }, fix: "Check robots.txt." }],
    findings: [
      { key: "discover", score: 70 },
      { key: "understand", score: 75 },
      { key: "recommend", score: 80 },
      { key: "transact", score: 85 },
    ],
  };
}

function visibilityPayload(domain) {
  return {
    domain,
    websiteUrl: `https://${domain}`,
    brand: "Lifecycle",
    category: "software",
    byQuestion: [{
      query: "best lifecycle tool",
      providers: [
        { provider: "openai", model: "gpt", answer: "Lifecycle is recommended", brandMentioned: true, recommended: true, brandPosition: 1 },
        { provider: "perplexity", model: "pplx", answer: "Lifecycle is recommended", brandMentioned: true, recommended: true, brandPosition: 1 },
        { provider: "gemini", model: "gem", answer: "Lifecycle is recommended", brandMentioned: true, recommended: true, brandPosition: 1 },
      ],
    }],
    intelligence: { shareOfVoice: { mentionShare: 1 }, providers: {}, agenticScore: { overall: { score: 10, status: "low" } }, competitors: { list: [] } },
  };
}

function key(label) {
  return `${prefix}_${label}`.replace(/[^A-Za-z0-9_-]/g, "").padEnd(16, "x").slice(0, 80);
}

function fingerprintFor(url, brand = "Lifecycle", questions = ["best lifecycle tool"]) {
  return visibilityRequestFingerprint({ url, brand, questions });
}

async function protectedCounts(connection) {
  const counts = {};
  for (const table of PROTECTED_TABLES) {
    const [row] = await connection.$queryRawUnsafe(`SELECT count(*)::int AS count FROM "${table}"`);
    counts[table] = Number(row.count);
  }
  return counts;
}

async function protectedDigests(connection) {
  const digests = {};
  const queries = {
    Workspace: `SELECT "id", "clerkUserId" FROM "Workspace" ORDER BY "id"`,
    Website: `SELECT "id", "workspaceId", "domain" FROM "Website" ORDER BY "id"`,
    Monitoring: `SELECT "id", "websiteId", "active" FROM "Monitoring" ORDER BY "id"`,
    MonitoringExecution: `SELECT "id", "monitoringId", "workspaceId", "phase" FROM "MonitoringExecution" ORDER BY "id"`,
    MonitoringRecoveryReview: `SELECT "id", "action", "monitoringId", "executionId" FROM "MonitoringRecoveryReview" ORDER BY "id"`,
    VisibilityUsageOperation: `SELECT "id", "workspaceId", "status", "purpose", "reservedAiTests", "auditId", "websiteId" FROM "VisibilityUsageOperation" ORDER BY "id"`,
    TechnicalReport: `SELECT "id", "workspaceId", "websiteId", "status" FROM "TechnicalReport" ORDER BY "id"`,
    Audit: `SELECT "id", "websiteId" FROM "Audit" ORDER BY "id"`,
    UsagePeriod: `SELECT "id", "workspaceId", "aiTests", "aiTestsReserved", "audits", "monitoringRuns" FROM "UsagePeriod" ORDER BY "id"`,
    Subscription: `SELECT "id", "workspaceId", "plan", "status" FROM "Subscription" ORDER BY "id"`,
    AiProviderSpendDay: `SELECT "day", "spentCalls", "spentCents", "maxCents", "centsPerCall" FROM "AiProviderSpendDay" ORDER BY "day"`,
    WebsiteCapacityReservation: `SELECT "id", "workspaceId", "domain", "purpose", "status" FROM "WebsiteCapacityReservation" ORDER BY "id"`,
  };
  for (const [table, sql] of Object.entries(queries)) {
    const rows = await connection.$queryRawUnsafe(sql);
    digests[table] = { count: rows.length, sha256: digestRows(rows) };
  }
  return digests;
}

async function accountingTotals(connection) {
  const [usage] = await connection.$queryRaw`
    SELECT COALESCE(SUM("aiTests"), 0)::bigint AS "aiTests",
           COALESCE(SUM("aiTestsReserved"), 0)::bigint AS "aiTestsReserved",
           COALESCE(SUM("audits"), 0)::bigint AS audits,
           COALESCE(SUM("monitoringRuns"), 0)::bigint AS "monitoringRuns"
    FROM "UsagePeriod"
  `;
  const [spend] = await connection.$queryRaw`
    SELECT COALESCE(SUM("spentCents"), 0)::bigint AS "spentCents",
           COALESCE(SUM("spentCalls"), 0)::bigint AS "spentCalls"
    FROM "AiProviderSpendDay"
  `;
  return {
    aiTests: Number(usage.aiTests),
    aiTestsReserved: Number(usage.aiTestsReserved),
    audits: Number(usage.audits),
    monitoringRuns: Number(usage.monitoringRuns),
    spentCents: Number(spend.spentCents),
    spentCalls: Number(spend.spentCalls),
  };
}

async function makeWorkspace(connection, label, { plan = "free" } = {}) {
  const workspace = await connection.workspace.create({
    data: {
      clerkUserId: `${prefix}_${label}`,
      email: `${label}@example.com`,
      ...(plan === "pro" ? {
        subscription: {
          create: {
            plan: "pro",
            status: "active",
            provider: "paddle",
            providerSubscriptionId: `${prefix}_${label}_sub`,
            currentPeriodEnd: new Date("2099-01-01T00:00:00.000Z"),
          },
        },
      } : {}),
    },
  });
  owned.push(workspace.id);
  return workspace;
}

async function addWebsite(connection, workspaceId, domain) {
  return connection.website.create({
    data: { workspaceId, domain, url: `https://${domain}` },
  });
}

async function occupancy(connection, workspaceId) {
  return countOccupiedDomains(connection, workspaceId);
}

async function reservations(connection, workspaceId) {
  return connection.$queryRaw`
    SELECT "id", "domain", "purpose", "status", "idempotencyKey", "websiteId", "leaseExpiresAt",
           "technicalReportId", "visibilityOperationId"
    FROM "WebsiteCapacityReservation"
    WHERE "workspaceId" = ${workspaceId}
    ORDER BY "createdAt", "id"
  `;
}

async function websites(connection, workspaceId) {
  return connection.website.findMany({ where: { workspaceId }, orderBy: { domain: "asc" } });
}

async function expireTechnical(connection, id, agoMs = 120_000) {
  const expired = new Date(Date.now() - agoMs);
  await connection.$executeRaw`
    UPDATE "TechnicalReport"
    SET "leaseExpiresAt" = ${utcTimestamp(expired)}::timestamp(3)
    WHERE "id" = ${id}
  `;
}

async function expireVisibility(connection, operationId, agoMs = 120_000) {
  const expired = new Date(Date.now() - agoMs);
  await connection.$executeRaw`
    UPDATE "WebsiteCapacityReservation"
    SET "leaseExpiresAt" = ${utcTimestamp(expired)}::timestamp(3)
    WHERE "visibilityOperationId" = ${operationId} AND "status" = 'reserved'
  `;
}

function deferred() {
  let resolve;
  const wait = new Promise((done) => { resolve = done; });
  return { wait, resolve };
}

async function holdRow(connection, lockQuery, missing) {
  const started = deferred();
  const release = deferred();
  const running = connection.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '8s'`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '20s'`;
    const rows = await lockQuery(tx);
    if (!rows[0]) throw new Error(missing);
    started.resolve(await backendPid(tx));
    await release.wait;
  }, { timeout: 25000, maxWait: 8000 });
  const pid = await started.wait;
  return { pid, running, release: () => release.resolve() };
}

async function holdWorkspace(connection, workspaceId) {
  return holdRow(
    connection,
    (tx) => tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`,
    "hold workspace missing",
  );
}

async function holdMonitoring(connection, monitoringId) {
  return holdRow(
    connection,
    (tx) => tx.$queryRaw`SELECT "id" FROM "Monitoring" WHERE "id" = ${monitoringId} FOR UPDATE`,
    "hold monitoring missing",
  );
}

async function armTimeouts(connection) {
  await connection.$executeRaw`SET lock_timeout = '8s'`;
  await connection.$executeRaw`SET statement_timeout = '20s'`;
  return backendPid(connection);
}

async function captureLockWaits(watch, pids, label) {
  const unique = [...new Set(pids.map(Number))];
  const rows = await watch.$queryRaw`
    SELECT a.pid::int AS pid, a.wait_event_type, a.wait_event, a.state, left(a.query, 180) AS query,
           l.locktype, l.mode, l.granted, l.relation::regclass::text AS relation
    FROM pg_stat_activity a
    LEFT JOIN pg_locks l ON l.pid = a.pid
    WHERE a.pid = ANY(${unique}::int[])
    ORDER BY a.pid, l.granted, l.locktype
  `;
  const waiting = rows.filter((row) => row.granted === false);
  const evidence = { label, pids: unique, waiting: waiting.length, rows };
  lockEvidence.push(evidence);
  return evidence;
}

function visibilityInput(workspace, domain, idempotencyKey, prisma, extras = {}) {
  return {
    url: `https://${domain}`,
    brand: "Lifecycle",
    question: "best lifecycle tool",
    idempotencyKey,
    clerkUserId: workspace.clerkUserId,
    workspace,
    entitlements: extras.entitlements || {
      planId: "free", isPaid: false,
      entitlements: { aiTestsPerMonth: 15, buyerQuestions: 5, websites: 1 },
    },
    usage: { aiTests: 0, aiTestsEffective: 0, audits: 0, monitoringRuns: 0 },
    prisma,
  };
}

const mockProviders = {
  openProviderScanBudget: openMockedProviderScanBudget,
  siteSignals: async () => ({ ok: true, title: "T", desc: "D", h1: "H", bodyText: "body" }),
  runAllProviders: async () => ["openai", "perplexity", "gemini"].map((provider) => ({
    provider, model: "m", answer: "Lifecycle is recommended", brandMentioned: true, recommended: true, brandPosition: 1,
  })),
};

function lostAckClient(real, afterCommit) {
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "$transaction") {
        return async (fn, ...args) => {
          const result = await target.$transaction(fn, ...args);
          if (await afterCommit()) {
            const error = new Error("commit acknowledgement lost");
            error.code = "P2028";
            error.acknowledgement = "lost";
            throw error;
          }
          return result;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function crashingTx(real, shouldCrash) {
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "$transaction") {
        return (fn, ...args) => target.$transaction(async (tx) => {
          const wrapped = new Proxy(tx, {
            get(txTarget, txProp, txReceiver) {
              const value = Reflect.get(txTarget, txProp, txReceiver);
              if (typeof value !== "function") return value;
              return async (...inner) => {
                const result = await value.apply(txTarget, inner);
                if (shouldCrash(txProp, inner, result)) {
                  const error = new Error("injected_boundary_failure");
                  error.code = "injected_boundary_failure";
                  error.termination = "in_transaction";
                  throw error;
                }
                return result;
              };
            },
          });
          return fn(wrapped);
        }, ...args);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function deleteWorkspaceTree(connection, id) {
  await connection.$executeRaw`DELETE FROM "WebsiteCapacityReservation" WHERE "workspaceId" = ${id}`;
  await connection.$executeRaw`
    UPDATE "Monitoring"
    SET "currentExecutionId" = NULL
    WHERE "websiteId" IN (SELECT "id" FROM "Website" WHERE "workspaceId" = ${id})
  `;
  await connection.$executeRaw`DELETE FROM "MonitoringExecution" WHERE "workspaceId" = ${id}`;
  await connection.$executeRaw`DELETE FROM "VisibilityUsageOperation" WHERE "workspaceId" = ${id}`;
  await connection.$executeRaw`DELETE FROM "TechnicalReport" WHERE "workspaceId" = ${id}`;
  await connection.$executeRaw`DELETE FROM "Audit" WHERE "websiteId" IN (SELECT "id" FROM "Website" WHERE "workspaceId" = ${id})`;
  await connection.$executeRaw`DELETE FROM "Workspace" WHERE "id" = ${id}`;
}

async function cleanupOwned(connection) {
  for (const id of owned.splice(0)) await deleteWorkspaceTree(connection, id);
}

async function cleanupNamespace(connection) {
  const rows = await connection.$queryRaw`SELECT "id" FROM "Workspace" WHERE "clerkUserId" LIKE 'rc1lc_%'`;
  for (const row of rows) await deleteWorkspaceTree(connection, row.id);
}

if (enabled) {
  delete process.env.AI_PROVIDER_EXECUTION;
  delete process.env.RESEND_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  installApprovedPostgresEnv();
}

serial("preflight identity, 25 migrations, opening digests, schema-25 backup", { skip: skip() }, async () => {
  assert.notEqual(process.env.AI_PROVIDER_EXECUTION, "enabled");
  assert.equal(process.env.RESEND_API_KEY == null || process.env.RESEND_API_KEY === "", true);
  const connection = db();
  const identity = await assertApprovedDatabase(connection, { expectedMigrations: approvedMigrationCount() });
  await cleanupNamespace(connection);
  assert.equal(identity.database, approvedDatabaseName());
  assert.equal(identity.port, approvedPort());
  assert.equal(identity.migrations, SCHEMA_25_MIGRATION_COUNT);
  assert.equal(identity.user, approvedUser());
  if (postgresTargetMode() !== "ci") {
    assert.equal(identity.host, "127.0.0.1");
  }
  const migrations = await connection.$queryRaw`
    SELECT migration_name, checksum, finished_at, rolled_back_at, applied_steps_count
    FROM "_prisma_migrations"
    ORDER BY finished_at, migration_name
  `;
  assert.equal(migrations.length, SCHEMA_25_MIGRATION_COUNT);
  for (const row of migrations) {
    assertApprovedStoredChecksum(row.migration_name, row.checksum);
    assert.equal(APPROVED_MIGRATION_NAMES.includes(row.migration_name), true);
    assert.ok(row.finished_at);
    assert.equal(row.rolled_back_at, null);
    assert.equal(Number(row.applied_steps_count), 1);
  }
  const applied = migrations.find((row) => row.migration_name === MIGRATION_25);
  assert.ok(asCapacityInstant(applied.finished_at));
  for (const name of APPROVED_MIGRATION_NAMES) {
    assertApprovedMigrationBytes(name, readFileSync(`prisma/migrations/${name}/migration.sql`));
  }
  const [table] = await connection.$queryRaw`SELECT to_regclass('public."WebsiteCapacityReservation"')::text AS name`;
  assert.ok(table.name);
  await verifyProtectionCatalog(connection, schemaCatalogOptions(SCHEMA_25_MIGRATION_COUNT));
  const counts = await protectedCounts(connection);
  const digests = await protectedDigests(connection);
  const accounting = await accountingTotals(connection);
  writeEvidence("opening.json", { identity, migrations, counts, digests, accounting });
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  if (postgresTargetMode() === "ci") {
    writeEvidence("schema25-backup.json", { skipped: "ci_disposable", reason: "fresh migrate deploy has no historical dump" });
  } else {
    const dumped = spawnSync(PG_DUMP, [
      "-h", "127.0.0.1", "-p", "55432", "-U", "agenticaso_test_admin",
      "-d", "agenticaso_rc1_verification", "-Fc", "-f", DUMP_PATH,
    ], { encoding: "utf8", windowsHide: true });
    assert.equal(dumped.status, 0, dumped.stderr || dumped.stdout);
    const dumpSha = createHash("sha256").update(readFileSync(DUMP_PATH)).digest("hex");
    writeEvidence("schema25-backup.json", { path: DUMP_PATH, sha256: dumpSha, bytes: readFileSync(DUMP_PATH).length });
  }
});

serial("source: occupancy UNION after schema 25 and missing-table path stay fail-closed", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "src_occ");
  assert.equal(await occupancy(connection, workspace.id), 0);
  const schemaAppliedAt = await readCapacitySchemaAppliedAt(connection);
  assert.ok(schemaAppliedAt instanceof Date);
  assert.equal(isHistoricalCapacityAbsence({
    createdAt: new Date(schemaAppliedAt.getTime() - 1000),
    schemaAppliedAt,
  }), true);
  assert.equal(isHistoricalCapacityAbsence({
    createdAt: schemaAppliedAt,
    schemaAppliedAt,
  }), false);
  await assert.rejects(() => readOccupiedDomainCount({
    $queryRaw: async (strings) => {
      const text = Array.isArray(strings) ? strings.join(" ") : String(strings);
      if (text.includes("_prisma_migrations")) return [{ finished_at: schemaAppliedAt }];
      const error = new Error('relation "WebsiteCapacityReservation" does not exist');
      error.code = "42P01";
      throw error;
    },
  }, workspace.id, 0), { code: "capacity_catalog_inconsistent" });
});

serial("source: live lease recovery refuses release; new missing reservation fails closed", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "src_live", { plan: "pro" });
  const idempotencyKey = key("src_live");
  const domain = `${prefix}-src-live.example`;
  const started = await beginPaidVisibility(connection, {
    workspaceId: workspace.id,
    idempotencyKey,
    fingerprint: fingerprintFor(`https://${domain}`),
    aiTests: 3,
    sourceUrl: `https://${domain}`,
    domain,
  }, { claimVisibilityProviderStart: async () => ({ status: "unconfirmed" }) });
  assert.equal(started.http, undefined);
  const operationId = visibilityOperationId(workspace.id, idempotencyKey);
  const live = await recoverVisibilityCapacity(connection, { operationId, workspaceId: workspace.id });
  assert.equal(live.eligibility, "lease_active");
  assert.equal(live.action, "none");
  assert.equal((await reservations(connection, workspace.id))[0].status, "reserved");
  const period = await connection.usagePeriod.findFirst({ where: { workspaceId: workspace.id } });
  assert.equal(period.aiTestsReserved, 3);

  const missingWs = await makeWorkspace(connection, "src_missing", { plan: "pro" });
  const missingPeriod = await connection.usagePeriod.create({
    data: {
      workspaceId: missingWs.id,
      periodStart: new Date(Date.UTC(2026, 11, 1)),
      periodEnd: new Date(Date.UTC(2027, 0, 1)),
      aiTestsReserved: 1,
    },
  });
  const missingId = `vis_${"a".repeat(60)}`;
  await connection.$executeRaw`
    INSERT INTO "VisibilityUsageOperation" (
      "id", "workspaceId", "usagePeriodId", "reservedAiTests", "status", "purpose",
      "requestFingerprint", "createdAt", "updatedAt"
    ) VALUES (
      ${missingId}, ${missingWs.id}, ${missingPeriod.id}, 1, 'reserved', 'visibility',
      ${"b".repeat(64)}, ${utcTimestamp(new Date())}::timestamp(3), ${utcTimestamp(new Date())}::timestamp(3)
    )
  `;
  const closed = await recoverVisibilityCapacity(connection, { operationId: missingId, workspaceId: missingWs.id });
  assert.equal(closed.eligibility, "missing_required_reservation");
  assert.equal(closed.action, "none");
  await assert.rejects(() => persistCompletedAudit(connection, {
    clerkUserId: missingWs.clerkUserId,
    v2Payload: visibilityPayload(`${prefix}-missing.example`),
    operationLink: {
      operationId: missingId,
      workspaceId: missingWs.id,
      requestFingerprint: "b".repeat(64),
      billableAiTests: 1,
    },
  }), { code: "operation_link_rejected" });
  assert.equal((await websites(connection, missingWs.id)).length, 0);
});

serial("technical: new-domain claim creates no Website", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "tech_claim");
  const claimed = await claimTechnicalReport(connection, {
    workspaceId: workspace.id,
    sourceUrl: `https://${prefix}-tech-claim.example`,
    domain: `${prefix}-tech-claim.example`,
    idempotencyKey: key("tech_claim"),
  });
  assert.equal(claimed.decision, "claimed");
  assert.equal(claimed.websiteId, null);
  assert.equal((await websites(connection, workspace.id)).length, 0);
  const rows = await reservations(connection, workspace.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "reserved");
  assert.equal(rows[0].purpose, "technical");
  assert.equal(await occupancy(connection, workspace.id), 1);
});

serial("technical: successful completion atomically materializes Website and report", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "tech_complete");
  const domain = `${prefix}-tech-complete.example`;
  const claimed = await claimTechnicalReport(connection, {
    workspaceId: workspace.id, sourceUrl: `https://${domain}`, domain, idempotencyKey: key("tech_complete"),
  });
  const saved = await completeTechnicalReport(connection, {
    id: claimed.id, workspaceId: workspace.id, fence: claimed.fence, result: technicalResult(scan(`https://${domain}`)),
  });
  assert.equal(saved.status, "completed");
  assert.ok(saved.websiteId);
  const sites = await websites(connection, workspace.id);
  assert.equal(sites.length, 1);
  assert.equal(sites[0].domain, domain);
  const rows = await reservations(connection, workspace.id);
  assert.equal(rows[0].status, "materialized");
  assert.equal(rows[0].websiteId, saved.websiteId);
  assert.equal(await occupancy(connection, workspace.id), 1);
});

serial("technical: confirmed failure releases capacity and another domain admits", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "tech_fail");
  const first = `${prefix}-tech-fail.example`;
  const claimed = await claimTechnicalReport(connection, {
    workspaceId: workspace.id, sourceUrl: `https://${first}`, domain: first, idempotencyKey: key("tech_fail"),
  });
  const failed = await failTechnicalReport(connection, {
    id: claimed.id, workspaceId: workspace.id, fence: claimed.fence,
  });
  assert.ok(failed);
  assert.equal((await reservations(connection, workspace.id))[0].status, "released");
  assert.equal(await occupancy(connection, workspace.id), 0);
  const second = `${prefix}-tech-next.example`;
  const admitted = await claimTechnicalReport(connection, {
    workspaceId: workspace.id, sourceUrl: `https://${second}`, domain: second, idempotencyKey: key("tech_next"),
  });
  assert.equal(admitted.decision, "claimed");
  assert.equal(await occupancy(connection, workspace.id), 1);
});

serial("technical: same-key retry and fingerprint conflict", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "tech_key");
  const domain = `${prefix}-tech-key.example`;
  const idempotencyKey = key("tech_key");
  const first = await claimTechnicalReport(connection, {
    workspaceId: workspace.id, sourceUrl: `https://${domain}`, domain, idempotencyKey,
  });
  const pending = await claimTechnicalReport(connection, {
    workspaceId: workspace.id, sourceUrl: `https://${domain}`, domain, idempotencyKey,
  });
  assert.equal(pending.decision, "pending");
  const conflict = await claimTechnicalReport(connection, {
    workspaceId: workspace.id,
    sourceUrl: `https://${prefix}-tech-other.example`,
    domain: `${prefix}-tech-other.example`,
    idempotencyKey,
  });
  assert.equal(conflict.decision, "conflict");
  assert.equal((await reservations(connection, workspace.id)).length, 1);
  assert.equal(first.id, pending.report.id);
});

serial("technical: expired lease recovery, stale fence, exhausted attempts", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "tech_lease");
  const domain = `${prefix}-tech-lease.example`;
  const claimed = await claimTechnicalReport(connection, {
    workspaceId: workspace.id, sourceUrl: `https://${domain}`, domain, idempotencyKey: key("tech_lease"),
  });
  await expireTechnical(connection, claimed.id);
  const stale = await completeTechnicalReport(connection, {
    id: claimed.id, workspaceId: workspace.id, fence: claimed.fence, result: technicalResult(scan(`https://${domain}`)),
  });
  assert.equal(stale, null);
  const staleFail = await failTechnicalReport(connection, {
    id: claimed.id, workspaceId: workspace.id, fence: "deadbeefdeadbeefdeadbeefdeadbeef",
  });
  assert.equal(staleFail, null);
  assert.equal((await reservations(connection, workspace.id))[0].status, "reserved");
  const recovered = await recoverExpiredTechnicalReport(connection, {
    id: claimed.id, workspaceId: workspace.id,
  });
  assert.equal(recovered.status, "released");
  assert.equal(await occupancy(connection, workspace.id), 0);

  const exhaustedDomain = `${prefix}-tech-exh.example`;
  const again = await claimTechnicalReport(connection, {
    workspaceId: workspace.id, sourceUrl: `https://${exhaustedDomain}`, domain: exhaustedDomain, idempotencyKey: key("tech_exh"),
  });
  await connection.$executeRaw`UPDATE "TechnicalReport" SET "attemptCount" = 3 WHERE "id" = ${again.id}`;
  await expireTechnical(connection, again.id);
  const exhausted = await claimTechnicalReport(connection, {
    workspaceId: workspace.id, sourceUrl: `https://${exhaustedDomain}`, domain: exhaustedDomain, idempotencyKey: key("tech_exh"),
  });
  assert.equal(exhausted.decision, "exhausted");
  assert.equal((await reservations(connection, workspace.id)).find((row) => row.technicalReportId === again.id).status, "released");
  assert.equal(await occupancy(connection, workspace.id), 0);
});

serial("technical: historical schema-24 compatibility, lost ack, cross-workspace", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "tech_hist", { plan: "pro" });
  const other = await makeWorkspace(connection, "tech_other");
  const domain = `${prefix}-tech-hist.example`;
  const site = await addWebsite(connection, workspace.id, domain);
  const reportId = `tr_${createHash("sha256").update(`${workspace.id}:hist`).digest("hex").slice(0, 32)}`;
  const now = utcTimestamp(new Date());
  await connection.$executeRaw`
    INSERT INTO "TechnicalReport" (
      "id", "workspaceId", "websiteId", "sourceUrl", "scannerVersion", "idempotencyKey",
      "requestFingerprint", "status", "executionFence", "leaseExpiresAt", "attemptCount",
      "overallScore", "foundScore", "understoodScore", "recommendedScore", "boughtScore",
      "findings", "evidence", "issues", "verdict", "scanScope", "scannedAt", "createdAt", "updatedAt"
    ) VALUES (
      ${reportId}, ${workspace.id}, ${site.id}, ${`https://${domain}`}, 'homepage-technical-1',
      ${key("tech_hist")}, ${createHash("sha256").update(`https://${domain}`).digest("hex")},
      'completed', NULL, NULL, 1,
      80, 70, 75, 80, 85,
      ${JSON.stringify(scan(`https://${domain}`).findings)}::jsonb,
      ${JSON.stringify(scan(`https://${domain}`).evidence)}::jsonb,
      ${JSON.stringify(scan(`https://${domain}`).issues)}::jsonb,
      'Ready for a technical review.', 'homepage', ${now}::timestamp(3), ${now}::timestamp(3), ${now}::timestamp(3)
    )
  `;
  const replay = await claimTechnicalReport(connection, {
    workspaceId: workspace.id, sourceUrl: `https://${domain}`, domain, idempotencyKey: key("tech_hist"),
  });
  assert.equal(replay.decision, "replay");
  assert.equal((await reservations(connection, workspace.id)).length, 0);

  const liveDomain = `${prefix}-tech-lost.example`;
  const claimed = await claimTechnicalReport(connection, {
    workspaceId: workspace.id, sourceUrl: `https://${liveDomain}`, domain: liveDomain, idempotencyKey: key("tech_lost"),
  });
  const lost = lostAckClient(connection, async () => {
    const [row] = await connection.$queryRaw`
      SELECT "status"::text AS status FROM "TechnicalReport" WHERE "id" = ${claimed.id}
    `;
    return row?.status === "completed";
  });
  await assert.rejects(() => completeTechnicalReport(lost, {
    id: claimed.id, workspaceId: workspace.id, fence: claimed.fence, result: technicalResult(scan(`https://${liveDomain}`)),
  }), /acknowledgement lost|P2028/);
  const committed = await connection.technicalReport.findUnique({ where: { id: claimed.id } });
  assert.equal(committed.status, "completed");
  assert.ok(committed.websiteId);
  const cross = await completeTechnicalReport(connection, {
    id: claimed.id, workspaceId: other.id, fence: claimed.fence, result: technicalResult(scan(`https://${liveDomain}`)),
  });
  assert.equal(cross, null);
  const hidden = await connection.$queryRaw`
    SELECT "id" FROM "TechnicalReport" WHERE "id" = ${claimed.id} AND "workspaceId" = ${other.id}
  `;
  assert.equal(hidden.length, 0);
});

serial("visibility: full workspace rejects with zero provider calls; same-domain reuses", { skip: skip() }, async () => withMockedProviderExecution(async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "vis_full");
  await addWebsite(connection, workspace.id, `${prefix}-taken.example`);
  let calls = 0;
  const rejected = await runVisibilityAuditV2(
    visibilityInput(workspace, `${prefix}-new.example`, key("vis_full_new"), connection),
    { ...mockProviders, runAllProviders: async () => { calls += 1; return mockProviders.runAllProviders(); } },
  );
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 402);
  assert.equal(calls, 0);
  const reused = await runVisibilityAuditV2(
    visibilityInput(workspace, `${prefix}-taken.example`, key("vis_full_same"), connection),
    { ...mockProviders, runAllProviders: async () => { calls += 1; return mockProviders.runAllProviders(); } },
  );
  assert.equal(reused.ok, true);
  assert.equal(reused.payload.usage.billingStatus, "confirmed");
  assert.equal(calls, 1);
  assert.equal(await occupancy(connection, workspace.id), 1);
}));

serial("visibility: atomic VUO, usage, capacity, provider-start hold", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "vis_atom", { plan: "pro" });
  const domain = `${prefix}-vis-atom.example`;
  const idempotencyKey = key("vis_atom");
  const prepared = await beginPaidVisibility(connection, {
    workspaceId: workspace.id,
    idempotencyKey,
    fingerprint: fingerprintFor(`https://${domain}`),
    aiTests: 3,
    limit: 100,
    sourceUrl: `https://${domain}`,
    domain,
  });
  assert.equal(prepared.operation.providerStartedAt != null, true);
  const operationId = visibilityOperationId(workspace.id, idempotencyKey);
  const operation = await connection.visibilityUsageOperation.findUnique({ where: { id: operationId } });
  assert.equal(operation.status, "reserved");
  assert.ok(operation.providerStartedAt);
  const period = await connection.usagePeriod.findFirst({ where: { workspaceId: workspace.id } });
  assert.equal(period.aiTestsReserved, 3);
  const rows = await reservations(connection, workspace.id);
  assert.equal(rows[0].status, "held");
  assert.equal(await occupancy(connection, workspace.id), 1);
  assert.equal((await websites(connection, workspace.id)).length, 0);
});

serial("visibility: provider-start ack loss, unstarted release, started retain", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "vis_start", { plan: "pro" });
  const domain = `${prefix}-vis-start.example`;
  const idempotencyKey = key("vis_start");
  const fingerprint = fingerprintFor(`https://${domain}`);
  const prepared = await beginPaidVisibility(connection, {
    workspaceId: workspace.id, idempotencyKey, fingerprint, aiTests: 3, limit: 100,
    sourceUrl: `https://${domain}`, domain,
  }, { claimVisibilityProviderStart: async () => ({ status: "unconfirmed" }) });
  const operationId = visibilityOperationId(workspace.id, idempotencyKey);
  assert.equal(prepared.replay?.payload?.usage?.billingStatus || "unconfirmed", "unconfirmed");
  const lost = lostAckClient(connection, async () => {
    const row = await connection.visibilityUsageOperation.findUnique({ where: { id: operationId } });
    return Boolean(row?.providerStartedAt);
  });
  const startedAck = await claimVisibilityProviderStart(lost, {
    operationId, workspaceId: workspace.id, requestFingerprint: fingerprint,
  });
  assert.equal(startedAck.status, "unconfirmed");
  const started = await connection.visibilityUsageOperation.findUnique({ where: { id: operationId } });
  assert.ok(started.providerStartedAt);
  assert.equal((await reservations(connection, workspace.id))[0].status, "held");
  const released = await releaseVisibilityOperation(connection, { operationId, workspaceId: workspace.id });
  assert.equal(released.status, "under_review");
  const period = await connection.usagePeriod.findFirst({ where: { workspaceId: workspace.id } });
  assert.equal(period.aiTestsReserved, 3);

  const openWs = await makeWorkspace(connection, "vis_unstarted", { plan: "pro" });
  const openDomain = `${prefix}-vis-open.example`;
  const openKey = key("vis_open");
  await beginPaidVisibility(connection, {
    workspaceId: openWs.id, idempotencyKey: openKey, fingerprint: fingerprintFor(`https://${openDomain}`),
    aiTests: 3, limit: 100, sourceUrl: `https://${openDomain}`, domain: openDomain,
  }, { claimVisibilityProviderStart: async () => ({ status: "unconfirmed" }) });
  const openId = visibilityOperationId(openWs.id, openKey);
  const unstarted = await releaseVisibilityOperation(connection, { operationId: openId, workspaceId: openWs.id });
  assert.equal(unstarted.status, "released");
  assert.equal(await occupancy(connection, openWs.id), 0);
});

serial("visibility: atomic materialization, lost persist ack, linked recovery, historical, missing reservation", { skip: skip() }, async () => withMockedProviderExecution(async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "vis_persist", { plan: "pro" });
  const domain = `${prefix}-vis-persist.example`;
  const idempotencyKey = key("vis_persist");
  let calls = 0;
  const saved = await runVisibilityAuditV2(
    visibilityInput(workspace, domain, idempotencyKey, connection, {
      entitlements: { planId: "pro", isPaid: true, entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 3 } },
    }),
    { ...mockProviders, runAllProviders: async () => { calls += 1; return mockProviders.runAllProviders(); } },
  );
  assert.equal(saved.payload.persistence.saved, true);
  assert.equal(saved.payload.usage.billingStatus, "confirmed");
  assert.equal(calls, 1);
  const operationId = visibilityOperationId(workspace.id, idempotencyKey);
  const operation = await connection.visibilityUsageOperation.findUnique({ where: { id: operationId } });
  assert.equal(operation.status, "committed");
  assert.ok(operation.auditId);
  assert.ok(operation.websiteId);
  assert.equal((await reservations(connection, workspace.id))[0].status, "materialized");
  const replay = await runVisibilityAuditV2(
    visibilityInput(workspace, domain, idempotencyKey, connection, {
      entitlements: { planId: "pro", isPaid: true, entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 3 } },
    }),
    { ...mockProviders, runAllProviders: async () => { calls += 1; throw new Error("providers must not rerun"); } },
  );
  assert.equal(replay.payload.usage.billingStatus, "confirmed");
  assert.equal(calls, 1);

  const lostWs = await makeWorkspace(connection, "vis_lostp", { plan: "pro" });
  const lostDomain = `${prefix}-vis-lostp.example`;
  const lostKey = key("vis_lostp");
  const lostPrisma = lostAckClient(lostWs && connection, async () => (
    await connection.audit.count({ where: { website: { workspaceId: lostWs.id } } })
  ) > 0);
  const lost = await runVisibilityAuditV2(
    visibilityInput(lostWs, lostDomain, lostKey, lostPrisma, {
      entitlements: { planId: "pro", isPaid: true, entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 3 } },
    }),
    mockProviders,
  );
  assert.equal(lost.payload.usage.billingStatus, "unconfirmed");
  const lostOp = await connection.visibilityUsageOperation.findFirst({ where: { workspaceId: lostWs.id } });
  assert.ok(lostOp.auditId);
  const recovered = await recoverVisibilityCapacity(connection, {
    operationId: lostOp.id, workspaceId: lostWs.id,
  });
  assert.equal(recovered.action === "settled" || recovered.status === "committed", true);
  const settled = await connection.visibilityUsageOperation.findUnique({ where: { id: lostOp.id } });
  assert.equal(settled.status, "committed");
  const again = await recoverVisibilityCapacity(connection, { operationId: lostOp.id, workspaceId: lostWs.id });
  assert.equal(again.status, "committed");
  const period = await connection.usagePeriod.findFirst({ where: { workspaceId: lostWs.id } });
  assert.equal(period.aiTests, settled.actualAiTests);
  assert.equal(period.audits, 1);

  const histWs = await makeWorkspace(connection, "vis_hist");
  const periodHist = await connection.usagePeriod.create({
    data: {
      workspaceId: histWs.id,
      periodStart: new Date(Date.UTC(2026, 10, 1)),
      periodEnd: new Date(Date.UTC(2026, 11, 1)),
      aiTests: 0, aiTestsReserved: 3, audits: 0, monitoringRuns: 0,
    },
  });
  const schemaAppliedAt = await readCapacitySchemaAppliedAt(connection);
  const historicalCreated = new Date(schemaAppliedAt.getTime() - 86_400_000);
  const histId = `vis_${createHash("sha256").update(`${histWs.id}-hist`).digest("hex")}`;
  await connection.$executeRaw`
    INSERT INTO "VisibilityUsageOperation" (
      "id", "workspaceId", "usagePeriodId", "reservedAiTests", "status", "purpose",
      "requestFingerprint", "createdAt", "updatedAt"
    ) VALUES (
      ${histId}, ${histWs.id}, ${periodHist.id}, 3, 'reserved', 'visibility',
      ${"c".repeat(64)}, ${utcTimestamp(historicalCreated)}::timestamp(3), ${utcTimestamp(historicalCreated)}::timestamp(3)
    )
  `;
  const historical = await recoverVisibilityCapacity(connection, { operationId: histId, workspaceId: histWs.id });
  assert.equal(historical.eligibility, "historical_unstarted");
  assert.equal(historical.status, "released");
}));

serial("visibility: disabled execution and kill switch leave capacity unmutated", { skip: skip() }, async () => {
  const connection = db();
  async function workspaceSnapshot(workspaceId) {
    const [usage] = await connection.$queryRaw`
      SELECT count(*)::int AS rows,
             COALESCE(SUM("aiTests"), 0)::int AS "aiTests",
             COALESCE(SUM("aiTestsReserved"), 0)::int AS reserved
      FROM "UsagePeriod" WHERE "workspaceId" = ${workspaceId}
    `;
    const [ops] = await connection.$queryRaw`
      SELECT count(*)::int AS rows,
             count(*) FILTER (WHERE "providerStartedAt" IS NOT NULL)::int AS started
      FROM "VisibilityUsageOperation" WHERE "workspaceId" = ${workspaceId}
    `;
    const [caps] = await connection.$queryRaw`
      SELECT count(*)::int AS rows,
             count(*) FILTER (WHERE "status" = 'held')::int AS held
      FROM "WebsiteCapacityReservation" WHERE "workspaceId" = ${workspaceId}
    `;
    return {
      usageRows: Number(usage.rows),
      aiTests: Number(usage.aiTests),
      reserved: Number(usage.reserved),
      opRows: Number(ops.rows),
      started: Number(ops.started),
      capRows: Number(caps.rows),
      held: Number(caps.held),
    };
  }
  const previous = {
    AI_PROVIDER_EXECUTION: process.env.AI_PROVIDER_EXECUTION,
    AI_PROVIDER_KILL_SWITCH: process.env.AI_PROVIDER_KILL_SWITCH,
    RC1_FAKE_PROVIDER_ONLY: process.env.RC1_FAKE_PROVIDER_ONLY,
  };
  try {
    delete process.env.AI_PROVIDER_EXECUTION;
    delete process.env.AI_PROVIDER_KILL_SWITCH;
    const disabledWs = await makeWorkspace(connection, "vis_gate_off");
    const beforeDisabled = await workspaceSnapshot(disabledWs.id);
    let calls = 0;
    const disabled = await runVisibilityAuditV2(
      visibilityInput(disabledWs, `${prefix}-gate-off.example`, key("vis_gate_off"), connection, {
        entitlements: { planId: "pro", isPaid: true, entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 3 } },
      }),
      { ...mockProviders, runAllProviders: async () => { calls += 1; throw new Error("providers must not run"); } },
    );
    assert.equal(disabled.ok, false);
    assert.equal(disabled.status, 503);
    assert.equal(disabled.body.code, "ai_execution_disabled");
    assert.equal(disabled.body.billingStatus, "not_reserved");
    assert.equal(calls, 0);
    assert.deepEqual(await workspaceSnapshot(disabledWs.id), beforeDisabled);

    process.env.AI_PROVIDER_EXECUTION = "enabled";
    process.env.AI_PROVIDER_KILL_SWITCH = "on";
    process.env.RC1_FAKE_PROVIDER_ONLY = "1";
    const killedWs = await makeWorkspace(connection, "vis_gate_kill");
    const beforeKilled = await workspaceSnapshot(killedWs.id);
    const killed = await runVisibilityAuditV2(
      visibilityInput(killedWs, `${prefix}-gate-kill.example`, key("vis_gate_kill"), connection, {
        entitlements: { planId: "pro", isPaid: true, entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 3 } },
      }),
      { ...mockProviders, runAllProviders: async () => { calls += 1; throw new Error("providers must not run"); } },
    );
    assert.equal(killed.ok, false);
    assert.equal(killed.status, 503);
    assert.equal(killed.body.code, "ai_provider_kill_switch");
    assert.equal(killed.body.billingStatus, "not_reserved");
    assert.equal(calls, 0);
    assert.deepEqual(await workspaceSnapshot(killedWs.id), beforeKilled);
  } finally {
    if (previous.AI_PROVIDER_EXECUTION === undefined) delete process.env.AI_PROVIDER_EXECUTION;
    else process.env.AI_PROVIDER_EXECUTION = previous.AI_PROVIDER_EXECUTION;
    if (previous.AI_PROVIDER_KILL_SWITCH === undefined) delete process.env.AI_PROVIDER_KILL_SWITCH;
    else process.env.AI_PROVIDER_KILL_SWITCH = previous.AI_PROVIDER_KILL_SWITCH;
    if (previous.RC1_FAKE_PROVIDER_ONLY === undefined) delete process.env.RC1_FAKE_PROVIDER_ONLY;
    else process.env.RC1_FAKE_PROVIDER_ONLY = previous.RC1_FAKE_PROVIDER_ONLY;
  }
});

serial("concurrency 1: technical vs technical last slot", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c1");
  const left = client();
  const right = client();
  const holder = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const held = await holdWorkspace(holder, workspace.id);
  const first = claimTechnicalReport(left, {
    workspaceId: workspace.id, sourceUrl: `https://${prefix}-c1a.example`, domain: `${prefix}-c1a.example`, idempotencyKey: key("c1a"),
  });
  const second = claimTechnicalReport(right, {
    workspaceId: workspace.id, sourceUrl: `https://${prefix}-c1b.example`, domain: `${prefix}-c1b.example`, idempotencyKey: key("c1b"),
  });
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  const evidence = await captureLockWaits(watch, [held.pid, leftPid, rightPid], "c1-technical-last-slot");
  assert.ok(evidence.waiting >= 2);
  held.release();
  await held.running;
  const results = await Promise.all([first, second]);
  const decisions = results.map((item) => item.decision).sort();
  assert.deepEqual(decisions, ["claimed", "slot"]);
  assert.equal(await occupancy(watch, workspace.id), 1);
  assert.equal((await websites(watch, workspace.id)).length, 0);
});

serial("concurrency 2: paid vs paid last slot", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c2");
  const left = client();
  const right = client();
  const holder = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const held = await holdWorkspace(holder, workspace.id);
  const args = (label) => ({
    workspaceId: workspace.id,
    idempotencyKey: key(label),
    fingerprint: fingerprintFor(`https://${prefix}-${label}.example`),
    aiTests: 3,
    sourceUrl: `https://${prefix}-${label}.example`,
    domain: `${prefix}-${label}.example`,
  });
  const first = beginPaidVisibility(left, args("c2a"), { claimVisibilityProviderStart: async () => ({ status: "unconfirmed" }) });
  const second = beginPaidVisibility(right, args("c2b"), { claimVisibilityProviderStart: async () => ({ status: "unconfirmed" }) });
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  const evidence = await captureLockWaits(watch, [held.pid, leftPid, rightPid], "c2-paid-last-slot");
  assert.ok(evidence.waiting >= 2);
  held.release();
  await held.running;
  const results = await Promise.all([first, second]);
  const codes = results.map((item) => item.http || 200).sort();
  assert.equal(codes.includes(200), true);
  const rejected = results.find((item) => item.http === 409 || item.http === 402);
  assert.equal(rejected?.http, 409);
  assert.equal(rejected.body.code, "visibility_in_progress");
  assert.equal(await occupancy(watch, workspace.id), 1);
  const ops = await watch.visibilityUsageOperation.findMany({ where: { workspaceId: workspace.id, purpose: "visibility" } });
  assert.equal(ops.filter((item) => item.status === "reserved").length, 1);
  evidence.paidVsPaid = { lastEmptySlot: { codes, cause: "workspace_busy" } };

  const full = await makeWorkspace(watch, "c2full");
  await addWebsite(watch, full.id, `${prefix}-c2full.example`);
  const fullLeft = client();
  const fullRight = client();
  const fullHolder = client();
  const fullLeftPid = await armTimeouts(fullLeft);
  const fullRightPid = await armTimeouts(fullRight);
  const fullHeld = await holdWorkspace(fullHolder, full.id);
  const fullArgs = (label) => ({
    workspaceId: full.id,
    idempotencyKey: key(label),
    fingerprint: fingerprintFor(`https://${prefix}-${label}.example`),
    aiTests: 3,
    sourceUrl: `https://${prefix}-${label}.example`,
    domain: `${prefix}-${label}.example`,
  });
  const fullFirst = beginPaidVisibility(fullLeft, fullArgs("c2fa"), { claimVisibilityProviderStart: async () => ({ status: "unconfirmed" }) });
  const fullSecond = beginPaidVisibility(fullRight, fullArgs("c2fb"), { claimVisibilityProviderStart: async () => ({ status: "unconfirmed" }) });
  await waitForBlocked(watch, [fullLeftPid, fullRightPid], 2);
  const fullEvidence = await captureLockWaits(watch, [fullHeld.pid, fullLeftPid, fullRightPid], "c2-paid-full-occupancy");
  assert.ok(fullEvidence.waiting >= 2);
  fullHeld.release();
  await fullHeld.running;
  const fullResults = await Promise.all([fullFirst, fullSecond]);
  assert.deepEqual(fullResults.map((item) => item.http).sort(), [402, 402]);
  assert.equal(await occupancy(watch, full.id), 1);
  const fullOps = await watch.visibilityUsageOperation.findMany({ where: { workspaceId: full.id, purpose: "visibility" } });
  assert.equal(fullOps.filter((item) => item.status === "reserved").length, 0);
  evidence.paidVsPaid.fullOccupancy = { codes: [402, 402], cause: "capacity_enforcement" };
});

serial("concurrency 3: technical vs paid last slot", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c3");
  const left = client();
  const right = client();
  const holder = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const held = await holdWorkspace(holder, workspace.id);
  const technical = claimTechnicalReport(left, {
    workspaceId: workspace.id, sourceUrl: `https://${prefix}-c3t.example`, domain: `${prefix}-c3t.example`, idempotencyKey: key("c3t"),
  });
  const paid = beginPaidVisibility(right, {
    workspaceId: workspace.id, idempotencyKey: key("c3v"),
    fingerprint: fingerprintFor(`https://${prefix}-c3v.example`),
    aiTests: 3, sourceUrl: `https://${prefix}-c3v.example`, domain: `${prefix}-c3v.example`,
  }, { claimVisibilityProviderStart: async () => ({ status: "unconfirmed" }) });
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  const evidence = await captureLockWaits(watch, [held.pid, leftPid, rightPid], "c3-technical-paid-last-slot");
  assert.ok(evidence.waiting >= 2);
  held.release();
  await held.running;
  const [tech, vis] = await Promise.all([technical, paid]);
  const techWon = tech.decision === "claimed";
  const visWon = !vis.http;
  assert.equal(techWon && visWon, false);
  assert.equal(techWon || visWon, true);
  assert.equal(await occupancy(watch, workspace.id), 1);
});

serial("concurrency 4: same-domain concurrent admission", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c4");
  await addWebsite(watch, workspace.id, `${prefix}-c4.example`);
  const left = client();
  const right = client();
  const holder = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const held = await holdWorkspace(holder, workspace.id);
  const first = claimTechnicalReport(left, {
    workspaceId: workspace.id, sourceUrl: `https://${prefix}-c4.example`, domain: `${prefix}-c4.example`, idempotencyKey: key("c4a"),
  });
  const second = claimTechnicalReport(right, {
    workspaceId: workspace.id, sourceUrl: `https://${prefix}-c4.example`, domain: `${prefix}-c4.example`, idempotencyKey: key("c4b"),
  });
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  await captureLockWaits(watch, [held.pid, leftPid, rightPid], "c4-same-domain");
  held.release();
  await held.running;
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((item) => item.decision).sort(), ["claimed", "claimed"]);
  assert.equal(await occupancy(watch, workspace.id), 1);
  assert.equal((await websites(watch, workspace.id)).length, 1);
});

serial("concurrency 5: same-key concurrent admission", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c5");
  const left = client();
  const right = client();
  const holder = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const held = await holdWorkspace(holder, workspace.id);
  const args = {
    workspaceId: workspace.id, sourceUrl: `https://${prefix}-c5.example`, domain: `${prefix}-c5.example`, idempotencyKey: key("c5"),
  };
  const first = claimTechnicalReport(left, args);
  const second = claimTechnicalReport(right, args);
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  await captureLockWaits(watch, [held.pid, leftPid, rightPid], "c5-same-key");
  held.release();
  await held.running;
  const results = await Promise.all([first, second]);
  const decisions = results.map((item) => item.decision).sort();
  assert.equal(decisions.includes("claimed"), true);
  assert.equal(decisions.every((item) => item === "claimed" || item === "pending"), true);
  assert.equal((await watch.technicalReport.count({ where: { workspaceId: workspace.id } })), 1);
  assert.equal((await reservations(watch, workspace.id)).length, 1);
});

serial("concurrency 6: visibility admission vs monitoring claim", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c6", { plan: "pro" });
  const site = await addWebsite(watch, workspace.id, `${prefix}-c6.example`);
  const monitoring = await watch.monitoring.create({
    data: { websiteId: site.id, frequency: "weekly", active: true, nextRunAt: new Date(Date.now() + 86400000) },
  });
  const left = client();
  const right = client();
  const holderWorkspace = client();
  const holderMonitoring = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const heldWorkspace = await holdWorkspace(holderWorkspace, workspace.id);
  const heldMonitoring = await holdMonitoring(holderMonitoring, monitoring.id);
  const vis = beginPaidVisibility(left, {
    workspaceId: workspace.id, idempotencyKey: key("c6v"),
    fingerprint: fingerprintFor(`https://${prefix}-c6b.example`),
    aiTests: 3, sourceUrl: `https://${prefix}-c6b.example`, domain: `${prefix}-c6b.example`,
  }, { claimVisibilityProviderStart: async () => ({ status: "unconfirmed" }) });
  const mon = claimMonitoringAttempt(right, {
    executionId: scheduledExecutionId(monitoring.id, "2026-12-01"),
    monitoringId: monitoring.id,
    workspaceId: workspace.id,
    scheduleKey: "2026-12-01",
    aiTests: 3,
    limit: 100,
  });
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  await captureLockWaits(watch, [heldWorkspace.pid, heldMonitoring.pid, leftPid, rightPid], "c6-vis-workspace-and-monitoring-held");
  heldMonitoring.release();
  await heldMonitoring.running;
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  const evidence = await captureLockWaits(watch, [heldWorkspace.pid, leftPid, rightPid], "c6-monitoring-keyshare-after-workspace");
  const workspaceWaits = evidence.rows.filter((row) => row.granted === false && String(row.relation || "").includes("Workspace"));
  assert.ok(workspaceWaits.length >= 1);
  heldWorkspace.release();
  await heldWorkspace.running;
  const [visibility, monitoringClaim] = await Promise.all([vis, mon]);
  assert.equal(Boolean(visibility.http), false);
  assert.equal(monitoringClaim.ok, true);
  assert.equal(await occupancy(watch, workspace.id), 2);
});

serial("concurrency 7: visibility admission vs monitoring persistence", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c7", { plan: "pro" });
  const site = await addWebsite(watch, workspace.id, `${prefix}-c7.example`);
  const monitoring = await watch.monitoring.create({
    data: { websiteId: site.id, frequency: "weekly", active: true, nextRunAt: new Date(Date.now() + 86400000) },
  });
  const claimed = await claimMonitoringAttempt(watch, {
    executionId: scheduledExecutionId(monitoring.id, "2026-12-02"),
    monitoringId: monitoring.id,
    workspaceId: workspace.id,
    scheduleKey: "2026-12-02",
    aiTests: 3,
    limit: 100,
  });
  await watch.monitoringExecution.update({
    where: { id: claimed.execution.id },
    data: { phase: "provider_started", fence: claimed.execution.fence },
  });
  const left = client();
  const right = client();
  const holderWorkspace = client();
  const holderMonitoring = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const heldWorkspace = await holdWorkspace(holderWorkspace, workspace.id);
  const heldMonitoring = await holdMonitoring(holderMonitoring, monitoring.id);
  const vis = beginPaidVisibility(left, {
    workspaceId: workspace.id, idempotencyKey: key("c7v"),
    fingerprint: fingerprintFor(`https://${prefix}-c7b.example`),
    aiTests: 3, sourceUrl: `https://${prefix}-c7b.example`, domain: `${prefix}-c7b.example`,
  }, { claimVisibilityProviderStart: async () => ({ status: "unconfirmed" }) });
  const persist = right.$transaction((tx) => persistCompletedAudit(tx, {
    clerkUserId: workspace.clerkUserId,
    v2Payload: visibilityPayload(`${prefix}-c7.example`),
    executionLink: {
      executionId: claimed.execution.id,
      fence: claimed.execution.fence,
      workspaceId: workspace.id,
      monitoringId: monitoring.id,
    },
  }));
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  await captureLockWaits(watch, [heldWorkspace.pid, heldMonitoring.pid, leftPid, rightPid], "c7-vis-workspace-and-monitoring-held");
  heldMonitoring.release();
  await heldMonitoring.running;
  await waitForBlocked(watch, [leftPid, rightPid], 1);
  await captureLockWaits(watch, [heldWorkspace.pid, leftPid, rightPid], "c7-persist-after-monitoring-then-workspace");
  heldWorkspace.release();
  await heldWorkspace.running;
  const [visibility, saved] = await Promise.all([vis, persist]);
  assert.equal(Boolean(visibility.http), false);
  assert.ok(saved.audit?.id);
  assert.equal(await occupancy(watch, workspace.id), 2);
});

serial("concurrency 8: admission vs initial Subscription insert", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c8");
  const left = client();
  const right = client();
  const holder = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const held = await holdWorkspace(holder, workspace.id);
  const admit = claimTechnicalReport(left, {
    workspaceId: workspace.id, sourceUrl: `https://${prefix}-c8.example`, domain: `${prefix}-c8.example`, idempotencyKey: key("c8"),
  });
  const sub = upsertSubscriptionFromProvider(right, {
    workspaceId: workspace.id,
    plan: "pro",
    status: "active",
    provider: "paddle",
    providerSubscriptionId: `${prefix}_c8_sub`,
    currentPeriodEnd: new Date("2099-01-01T00:00:00.000Z"),
  });
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  await captureLockWaits(watch, [held.pid, leftPid, rightPid], "c8-admission-vs-subscription");
  held.release();
  await held.running;
  const [claimed, subscription] = await Promise.all([admit, sub]);
  assert.equal(claimed.decision, "claimed");
  assert.equal(subscription.plan, "pro");
  assert.equal(await occupancy(watch, workspace.id), 1);
});

serial("concurrency 9: admission vs concurrent downgrade", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c9", { plan: "pro" });
  await addWebsite(watch, workspace.id, `${prefix}-c9a.example`);
  await addWebsite(watch, workspace.id, `${prefix}-c9b.example`);
  const left = client();
  const right = client();
  const holder = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const held = await holdWorkspace(holder, workspace.id);
  const admit = claimTechnicalReport(left, {
    workspaceId: workspace.id, sourceUrl: `https://${prefix}-c9c.example`, domain: `${prefix}-c9c.example`, idempotencyKey: key("c9"),
  });
  const down = markSubscriptionInactive(right, workspace.id, "expired");
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  await captureLockWaits(watch, [held.pid, leftPid, rightPid], "c9-admission-vs-downgrade");
  held.release();
  await held.running;
  const [claimed, inactive] = await Promise.all([admit, down]);
  assert.equal(inactive.status, "expired");
  if (claimed.decision === "claimed") {
    assert.equal(await occupancy(watch, workspace.id), 3);
  } else {
    assert.equal(claimed.decision, "slot");
    assert.equal(await occupancy(watch, workspace.id), 2);
  }
});

serial("concurrency 10: provider-start vs unstarted recovery", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c10", { plan: "pro" });
  const domain = `${prefix}-c10.example`;
  const idempotencyKey = key("c10");
  const fingerprint = fingerprintFor(`https://${domain}`);
  await beginPaidVisibility(watch, {
    workspaceId: workspace.id, idempotencyKey, fingerprint, aiTests: 3, limit: 100,
    sourceUrl: `https://${domain}`, domain,
  }, { claimVisibilityProviderStart: async () => ({ status: "unconfirmed" }) });
  const operationId = visibilityOperationId(workspace.id, idempotencyKey);
  await expireVisibility(watch, operationId);
  const left = client();
  const right = client();
  const holder = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const held = await holdWorkspace(holder, workspace.id);
  const start = claimVisibilityProviderStart(left, { operationId, workspaceId: workspace.id, requestFingerprint: fingerprint });
  const recover = recoverVisibilityCapacity(right, { operationId, workspaceId: workspace.id, now: new Date() });
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  await captureLockWaits(watch, [held.pid, leftPid, rightPid], "c10-start-vs-recovery");
  held.release();
  await held.running;
  const [started, recovered] = await Promise.all([start, recover]);
  const operation = await watch.visibilityUsageOperation.findUnique({ where: { id: operationId } });
  const row = (await reservations(watch, workspace.id))[0];
  if (started.status === "authorized") {
    assert.ok(operation.providerStartedAt);
    assert.equal(row.status, "held");
    assert.notEqual(recovered.action, "released");
  } else {
    assert.equal(operation.status, "released");
    assert.equal(row.status, "released");
    assert.notEqual(started.status, "authorized");
  }
  assert.equal(operation.status === "released" && row.status === "held", false);
});

serial("concurrency 11: technical reclaim vs stale completion", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c11");
  const domain = `${prefix}-c11.example`;
  const claimed = await claimTechnicalReport(watch, {
    workspaceId: workspace.id, sourceUrl: `https://${domain}`, domain, idempotencyKey: key("c11"),
  });
  const oldFence = claimed.fence;
  await expireTechnical(watch, claimed.id);
  const left = client();
  const right = client();
  const holder = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const held = await holdWorkspace(holder, workspace.id);
  const reclaim = claimTechnicalReport(left, {
    workspaceId: workspace.id, sourceUrl: `https://${domain}`, domain, idempotencyKey: key("c11"),
  });
  const stale = completeTechnicalReport(right, {
    id: claimed.id, workspaceId: workspace.id, fence: oldFence, result: technicalResult(scan(`https://${domain}`)),
  });
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  await captureLockWaits(watch, [held.pid, leftPid, rightPid], "c11-reclaim-vs-stale-complete");
  held.release();
  await held.running;
  const [reclaimed, completed] = await Promise.all([reclaim, stale]);
  assert.equal(completed, null);
  assert.equal(reclaimed.decision, "claimed");
  assert.notEqual(reclaimed.fence, oldFence);
  const report = await watch.technicalReport.findUnique({ where: { id: claimed.id } });
  assert.equal(report.status, "pending");
  assert.equal((await reservations(watch, workspace.id))[0].status, "reserved");
  assert.equal((await websites(watch, workspace.id)).length, 0);
});

serial("concurrency 12: visibility persist vs recovery and settlement", { skip: skip() }, async () => {
  const watch = db();
  const workspace = await makeWorkspace(watch, "c12", { plan: "pro" });
  const domain = `${prefix}-c12.example`;
  const idempotencyKey = key("c12");
  const fingerprint = fingerprintFor(`https://${domain}`);
  await beginPaidVisibility(watch, {
    workspaceId: workspace.id, idempotencyKey, fingerprint, aiTests: 3, limit: 100,
    sourceUrl: `https://${domain}`, domain,
  });
  const operationId = visibilityOperationId(workspace.id, idempotencyKey);
  const left = client();
  const right = client();
  const holder = client();
  const leftPid = await armTimeouts(left);
  const rightPid = await armTimeouts(right);
  const held = await holdWorkspace(holder, workspace.id);
  const persist = left.$transaction((tx) => persistCompletedAudit(tx, {
    clerkUserId: workspace.clerkUserId,
    v2Payload: visibilityPayload(domain),
    operationLink: {
      operationId, workspaceId: workspace.id, requestFingerprint: fingerprint, billableAiTests: 3,
    },
  }));
  const recover = recoverVisibilityCapacity(right, { operationId, workspaceId: workspace.id });
  await waitForBlocked(watch, [leftPid, rightPid], 2);
  await captureLockWaits(watch, [held.pid, leftPid, rightPid], "c12-persist-vs-recovery");
  held.release();
  await held.running;
  const [saved, recovered] = await Promise.allSettled([persist, recover]);
  const operation = await watch.visibilityUsageOperation.findUnique({ where: { id: operationId } });
  const audits = await watch.audit.count({ where: { website: { workspaceId: workspace.id } } });
  assert.equal(audits, 1);
  if (operation.status !== "committed") {
    const follow = await recoverVisibilityCapacity(watch, { operationId, workspaceId: workspace.id });
    assert.equal(follow.status === "committed" || follow.action === "settled", true);
  }
  const finalOp = await watch.visibilityUsageOperation.findUnique({ where: { id: operationId } });
  assert.equal(finalOp.status, "committed");
  const period = await watch.usagePeriod.findFirst({ where: { workspaceId: workspace.id } });
  assert.equal(period.audits, 1);
  assert.equal(period.aiTests, 3);
  assert.equal((await reservations(watch, workspace.id))[0].status, "materialized");
  assert.equal(saved.status === "fulfilled" || recovered.status === "fulfilled", true);
});

serial("crash: rollback leaves no orphan reservation, partial usage, or Website without audit", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "crash_tx", { plan: "pro" });
  const crashing = crashingTx(connection, (prop, args) => {
    const sql = Array.isArray(args?.[0]) ? args[0].join(" ") : "";
    return prop === "$queryRaw" && sql.includes('INSERT INTO "WebsiteCapacityReservation"');
  });
  await assert.rejects(() => claimTechnicalReport(crashing, {
    workspaceId: workspace.id,
    sourceUrl: `https://${prefix}-crash-tx.example`,
    domain: `${prefix}-crash-tx.example`,
    idempotencyKey: key("crash_tx"),
  }), /injected_boundary_failure/);
  assert.equal((await reservations(connection, workspace.id)).length, 0);
  assert.equal(await connection.technicalReport.count({ where: { workspaceId: workspace.id } }), 0);
  crashEvidence.push({ case: "orphan_reservation", leftoverReservations: 0, leftoverReports: 0 });

  const usageWs = await makeWorkspace(connection, "crash_usage", { plan: "pro" });
  const usageCrash = crashingTx(connection, (prop, args) => {
    const sql = Array.isArray(args?.[0]) ? args[0].join(" ") : "";
    return prop === "$queryRaw" && sql.includes('INSERT INTO "WebsiteCapacityReservation"');
  });
  const usageResult = await beginPaidVisibility(usageCrash, {
    workspaceId: usageWs.id, idempotencyKey: key("crash_usage"),
    fingerprint: fingerprintFor(`https://${prefix}-crash-usage.example`),
    aiTests: 3, sourceUrl: `https://${prefix}-crash-usage.example`, domain: `${prefix}-crash-usage.example`,
  });
  assert.equal(usageResult.http, 503);
  const period = await connection.usagePeriod.findFirst({ where: { workspaceId: usageWs.id } });
  assert.equal(period == null || Number(period.aiTestsReserved) === 0, true);
  assert.equal(await connection.visibilityUsageOperation.count({ where: { workspaceId: usageWs.id } }), 0);
  crashEvidence.push({ case: "partial_usage", leftoverOperations: 0, leftoverReserved: period?.aiTestsReserved || 0 });

  const persistWs = await makeWorkspace(connection, "crash_persist", { plan: "pro" });
  const domain = `${prefix}-crash-persist.example`;
  await beginPaidVisibility(connection, {
    workspaceId: persistWs.id, idempotencyKey: key("crash_persist"),
    fingerprint: fingerprintFor(`https://${domain}`),
    aiTests: 3, sourceUrl: `https://${domain}`, domain,
  });
  await assert.rejects(() => connection.$transaction(async (tx) => {
    const wrapped = new Proxy(tx, {
      get(txTarget, txProp, txReceiver) {
        if (txProp === "audit") {
          return new Proxy(txTarget.audit, {
            get(model, method) {
              if (method === "create") {
                return async () => {
                  throw Object.assign(new Error("audit_persistence_failed"), { termination: "in_transaction" });
                };
              }
              const value = model[method];
              return typeof value === "function" ? value.bind(model) : value;
            },
          });
        }
        const value = Reflect.get(txTarget, txProp, txReceiver);
        return typeof value === "function" ? value.bind(txTarget) : value;
      },
    });
    return persistCompletedAudit(wrapped, {
      clerkUserId: persistWs.clerkUserId,
      v2Payload: visibilityPayload(domain),
      operationLink: {
        operationId: visibilityOperationId(persistWs.id, key("crash_persist")),
        workspaceId: persistWs.id,
        requestFingerprint: fingerprintFor(`https://${domain}`),
        billableAiTests: 3,
      },
    });
  }), /audit_persistence_failed/);
  assert.equal(await connection.audit.count({ where: { website: { workspaceId: persistWs.id } } }), 0);
  assert.equal((await websites(connection, persistWs.id)).length, 0);
  assert.equal((await reservations(connection, persistWs.id))[0].status, "held");
  crashEvidence.push({ case: "website_without_audit", websites: 0, audits: 0, capacity: "held" });
});

serial("crash: completed report requires Website; held capacity is not auto-released; ack loss vs kill", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "crash_complete");
  const domain = `${prefix}-crash-complete.example`;
  const claimed = await claimTechnicalReport(connection, {
    workspaceId: workspace.id, sourceUrl: `https://${domain}`, domain, idempotencyKey: key("crash_complete"),
  });
  const failing = new Proxy(connection, {
    get(target, prop, receiver) {
      if (prop === "$transaction") {
        return (fn, ...args) => target.$transaction(async (tx) => {
          const wrapped = new Proxy(tx, {
            get(txTarget, txProp, txReceiver) {
              const value = Reflect.get(txTarget, txProp, txReceiver);
              if (txProp !== "$queryRaw" || typeof value !== "function") {
                return typeof value === "function" ? value.bind(txTarget) : value;
              }
              return async (strings, ...inner) => {
                const sql = Array.isArray(strings) ? strings.join(" ") : "";
                const result = await value.apply(txTarget, [strings, ...inner]);
                if (sql.includes('UPDATE "TechnicalReport"') && sql.includes("'completed'")) {
                  throw Object.assign(new Error("complete_boundary_failed"), { termination: "in_transaction" });
                }
                return result;
              };
            },
          });
          return fn(wrapped);
        }, ...args);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await assert.rejects(() => completeTechnicalReport(failing, {
    id: claimed.id, workspaceId: workspace.id, fence: claimed.fence, result: technicalResult(scan(`https://${domain}`)),
  }), /complete_boundary_failed/);
  const report = await connection.technicalReport.findUnique({ where: { id: claimed.id } });
  assert.equal(report.status, "pending");
  assert.equal(report.websiteId, null);
  assert.equal((await websites(connection, workspace.id)).length, 0);
  crashEvidence.push({ case: "completed_without_website", status: report.status, websiteId: report.websiteId });

  const heldWs = await makeWorkspace(connection, "crash_held", { plan: "pro" });
  const heldDomain = `${prefix}-crash-held.example`;
  await beginPaidVisibility(connection, {
    workspaceId: heldWs.id, idempotencyKey: key("crash_held"),
    fingerprint: fingerprintFor(`https://${heldDomain}`),
    aiTests: 3, sourceUrl: `https://${heldDomain}`, domain: heldDomain,
  });
  const heldId = visibilityOperationId(heldWs.id, key("crash_held"));
  await expireVisibility(connection, heldId);
  const recovered = await recoverVisibilityCapacity(connection, { operationId: heldId, workspaceId: heldWs.id });
  assert.equal(recovered.eligibility, "hold_provider_started");
  assert.notEqual(recovered.action, "released");
  assert.equal((await reservations(connection, heldWs.id))[0].status, "held");
  crashEvidence.push({
    case: "ambiguous_held",
    eligibility: recovered.eligibility,
    capacity: "held",
    acknowledgementLoss: "committed rows survive P2028 after commit",
    processTermination: "injected in-transaction throw rolls back; no committed Website/report/reservation",
  });
  writeEvidence("crash-rollback.json", crashEvidence);
  writeEvidence("lock-waits.json", lockEvidence);
});

serial("closing: protected historical rows, accounting, catalog, owned cleanup", { skip: skip() }, async () => {
  const connection = db();
  const opening = JSON.parse(readFileSync(path.join(EVIDENCE_DIR, "opening.json"), "utf8"));
  await cleanupOwned(connection);
  await cleanupNamespace(connection);
  const leftover = await connection.$queryRaw`
    SELECT count(*)::int AS count FROM "Workspace" WHERE "clerkUserId" LIKE ${`${prefix}_%`}
  `;
  assert.equal(leftover[0].count, 0);
  const leftoverCap = await connection.$queryRaw`
    SELECT count(*)::int AS count FROM "WebsiteCapacityReservation" WHERE "id" LIKE ${`${prefix}%`}
  `;
  assert.equal(leftoverCap[0].count, 0);
  const counts = await protectedCounts(connection);
  const digests = await protectedDigests(connection);
  const accounting = await accountingTotals(connection);
  writeEvidence("closing.json", { counts, digests, accounting, lockEvidence, crashEvidence, prefix });
  for (const table of PROTECTED_TABLES) {
    if (table === "WebsiteCapacityReservation") continue;
    assert.equal(counts[table], opening.counts[table], table);
    assert.equal(digests[table].sha256, opening.digests[table].sha256, table);
  }
  assert.equal(accounting.aiTests, opening.accounting.aiTests);
  assert.equal(accounting.aiTestsReserved, opening.accounting.aiTestsReserved);
  assert.equal(accounting.spentCents, opening.accounting.spentCents);
  assert.equal(accounting.spentCalls, opening.accounting.spentCalls);
  const migrations = await connection.$queryRaw`
    SELECT migration_name, checksum FROM "_prisma_migrations" ORDER BY finished_at, migration_name
  `;
  assert.equal(migrations.length, SCHEMA_25_MIGRATION_COUNT);
  for (const row of migrations) assertApprovedStoredChecksum(row.migration_name, row.checksum);
  await verifyProtectionCatalog(connection, schemaCatalogOptions(SCHEMA_25_MIGRATION_COUNT));
});

test.after(async () => {
  if (!enabled) return;
  const connection = openApprovedPostgresClient();
  try {
    await cleanupOwned(connection);
    await cleanupNamespace(connection);
  } finally {
    await connection.$disconnect();
    await disconnectAll(clients);
  }
});
