/**
 * Real PostgreSQL verification for migration 24.
 * Not part of npm test. Do not execute unless RC1_RUN_TECHNICAL_REPORT_POSTGRES=1.
 * Do not replay migration 24. Do not delete append-only recovery rows.
 *
 * Migration failure atomicity for the exact migration SQL is verified outside
 * this file with a single-transaction psql probe (BEGIN, the exact file, and a
 * controlled failure), because Prisma $executeRawUnsafe rejects multi-statement
 * scripts before any DDL. This file verifies the applied result, the real
 * constraints, HTTP persistence with mocked scanner and Clerk dependencies,
 * cross-path website allocation concurrency, and the allocation lifecycle.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { assertApprovedMigrationBytes, assertApprovedStoredChecksum } from "../../db/migration-checksum.js";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { schemaCatalogOptions, verifyProtectionCatalog } from "../../db/migration-safety-gate.js";
import { validateStoreUrl } from "../../ai/audit.js";
import { runVisibilityAuditV2 } from "../../ai/visibility-v2.js";
import { openMockedProviderScanBudget, withMockedProviderExecution } from "../../testing/mocked-provider-execution.js";
import { allocateOwnedWebsite } from "../../db/ownership.js";
import {
  claimTechnicalReport,
  completeTechnicalReport,
  listTechnicalReports,
  readTechnicalReport,
  technicalResult,
} from "../report.js";
import {
  handleTechnicalReportList,
  handleTechnicalReportPost,
  handleTechnicalReportRead,
} from "../http.js";
import {
  approvedDatabaseUrl,
  approvedMigrationCount,
  assertApprovedDatabase,
  backendPid,
  disconnectAll,
  openApprovedPostgresClient,
  postgresTargetMode,
  waitForBlocked,
} from "../../testing/rc1-postgres-entry.mjs";

const enabled = process.env.RC1_RUN_TECHNICAL_REPORT_POSTGRES === "1";
const ENTRY_SPECIFIER = new URL("../../testing/rc1-postgres-entry.mjs", import.meta.url).href;

function childDatabaseEnv(url) {
  const env = { ...process.env };
  delete env.DATABASE_URL;
  delete env.DIRECT_URL;
  env.RC1_APPROVED_DATABASE_URL = url.toString();
  if (postgresTargetMode() === "ci") {
    env.RC1_CI_DATABASE_URL = url.toString();
    env.CI = "true";
    env.GITHUB_ACTIONS = "true";
  }
  return env;
}

function assertChildDatabaseTarget(env) {
  const probe = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { assertApprovedTargetUrl } from ${JSON.stringify(ENTRY_SPECIFIER)};
    const url = assertApprovedTargetUrl(process.env.RC1_APPROVED_DATABASE_URL);
    if (url.hostname !== "127.0.0.1") throw new Error("Rejected child database host.");
    if (Number(url.port) === 5432 && process.env.CI !== "true") throw new Error("Rejected production PostgreSQL port.");
  `], { env, encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
}
const MIGRATION = "prisma/migrations/20261201120000_technical_report_persistence/migration.sql";
const MIGRATION_23_NAME = "20261130153000_visibility_durable_settlement";
const MIGRATION_24_NAME = "20261201120000_technical_report_persistence";
const prefix = `rc1tr24_${randomBytes(4).toString("hex")}`;
const sqlstates = [];

function scan() {
  return {
    total: 80,
    verdict: "Ready for a technical review.",
    scanScope: "homepage",
    evidence: { scannedUrl: "https://rc1tr.example", checks: { homepage: { reachable: true } } },
    issues: [{ id: "robots_unverified", pillar: "Found", severity: "medium", problem: "robots.txt could not be verified", evidence: { available: false }, fix: "Check robots.txt." }],
    findings: [
      { key: "discover", score: 70 },
      { key: "understand", score: 75 },
      { key: "recommend", score: 80 },
      { key: "transact", score: 85 },
    ],
  };
}

async function counts(db) {
  const [row] = await db.$queryRaw`
    SELECT
      (SELECT count(*)::int FROM "MonitoringRecoveryReview") AS monitoring_reviews,
      (SELECT count(*)::int FROM "VisibilityRecoveryReview") AS visibility_reviews,
      (SELECT count(*)::int FROM "VisibilityRecoveryGrantAudit") AS grant_audits,
      (SELECT count(*)::int FROM "VisibilityUsageOperation") AS usage_operations,
      (SELECT count(*)::int FROM "AiProviderSpendDay") AS provider_spend
  `;
  return row;
}

async function accounting(db) {
  const [row] = await db.$queryRaw`
    SELECT
      (SELECT count(*)::int FROM "VisibilityUsageOperation") AS operations,
      (SELECT count(*)::int FROM "AiProviderSpendDay") AS spend_days,
      (SELECT coalesce(sum("spentCalls"), 0)::int FROM "AiProviderSpendDay") AS spend_calls,
      (SELECT coalesce(sum("spentCents"), 0)::int FROM "AiProviderSpendDay") AS spend_cents,
      (SELECT count(*)::int FROM "AiProviderScanBudget") AS scan_budgets,
      (SELECT coalesce(sum("aiTests"), 0)::int FROM "UsagePeriod") AS period_ai_tests,
      (SELECT coalesce(sum("audits"), 0)::int FROM "UsagePeriod") AS period_audits,
      (SELECT count(*)::int FROM "Audit") AS audits
  `;
  return row;
}

async function makeWorkspace(db, label) {
  const id = `${prefix}_${label}`;
  await db.$executeRaw`
    INSERT INTO "Workspace" ("id", "clerkUserId", "createdAt", "updatedAt")
    VALUES (${id}, ${`${prefix}_${label}_clerk`}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `;
  return id;
}

async function addProSubscription(db, workspaceId, label) {
  await db.subscription.create({
    data: {
      workspaceId,
      plan: "pro",
      status: "active",
      provider: "paddle",
      providerSubscriptionId: `${prefix}_${label}_sub`,
      currentPeriodEnd: new Date("2099-01-01T00:00:00.000Z"),
    },
  });
}

async function cleanupWorkspaces(db, ids) {
  for (const id of ids) {
    await db.$executeRaw`DELETE FROM "WebsiteCapacityReservation" WHERE "workspaceId" = ${id}`.catch(() => {});
    await db.$executeRaw`
      UPDATE "Monitoring"
      SET "currentExecutionId" = NULL
      WHERE "websiteId" IN (SELECT "id" FROM "Website" WHERE "workspaceId" = ${id})
    `.catch(() => {});
    await db.$executeRaw`DELETE FROM "MonitoringExecution" WHERE "workspaceId" = ${id}`.catch(() => {});
    await db.$executeRaw`DELETE FROM "VisibilityUsageOperation" WHERE "workspaceId" = ${id}`.catch(() => {});
    await db.$executeRaw`DELETE FROM "TechnicalReport" WHERE "workspaceId" = ${id}`.catch(() => {});
    await db.$executeRaw`DELETE FROM "Audit" WHERE "websiteId" IN (SELECT "id" FROM "Website" WHERE "workspaceId" = ${id})`.catch(() => {});
    await db.$executeRaw`DELETE FROM "Workspace" WHERE "id" = ${id}`.catch(() => {});
  }
}

function sqlstateOf(error) {
  const text = `${error?.meta?.code || ""} ${error?.code || ""} ${error?.meta?.message || ""} ${error?.message || ""}`;
  const match = text.match(/\b(23\d{3}|22\d{3}|42\d{3})\b/);
  return match ? match[1] : text.slice(0, 80);
}

test("migration 24 ownership, scores, and rollback probe", { skip: !enabled }, async () => {
  const db = openApprovedPostgresClient();
  try {
    await assertApprovedDatabase(db, { expectedMigrations: approvedMigrationCount() });
    const script = readFileSync(MIGRATION);
    assertApprovedMigrationBytes(MIGRATION_24_NAME, script);
    const [applied] = await db.$queryRaw`
      SELECT checksum FROM "_prisma_migrations"
      WHERE migration_name = '20261201120000_technical_report_persistence'
        AND finished_at IS NOT NULL AND rolled_back_at IS NULL
    `;
    assertApprovedStoredChecksum(MIGRATION_24_NAME, applied.checksum);
    const [previous] = await db.$queryRaw`
      SELECT checksum FROM "_prisma_migrations"
      WHERE migration_name = '20261130153000_visibility_durable_settlement'
    `;
    assertApprovedStoredChecksum(MIGRATION_23_NAME, previous.checksum);
    await verifyProtectionCatalog(db, schemaCatalogOptions(approvedMigrationCount()));
    await assert.rejects(db.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE TABLE rc1_migration24_probe (id INT)`;
      await tx.$executeRaw`SELECT 1/0`;
    }));
    const probe = await db.$queryRaw`SELECT to_regclass('public.rc1_migration24_probe')::text AS name`;
    assert.equal(probe[0].name, null);
  } finally {
    await db.$disconnect();
  }
});

test("concurrent technical claims, slots, replay, fencing, and accounting isolation", { skip: !enabled }, async () => {
  const db = openApprovedPostgresClient();
  const workspaceId = `${prefix}_ws`;
  const other = `${prefix}_other`;
  try {
    const before = await counts(db);
    await db.$executeRaw`
      INSERT INTO "Workspace" ("id", "clerkUserId", "createdAt", "updatedAt")
      VALUES (${workspaceId}, ${`${prefix}_clerk`}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `;
    const key = `${prefix}_key_000001`;
    const claimed = await Promise.all([
      claimTechnicalReport(db, { workspaceId, sourceUrl: "https://rc1tr.example", domain: "rc1tr.example", idempotencyKey: key, websiteLimit: 1 }),
      claimTechnicalReport(db, { workspaceId, sourceUrl: "https://rc1tr.example", domain: "rc1tr.example", idempotencyKey: key, websiteLimit: 1 }),
    ]);
    assert.deepEqual(claimed.map((item) => item.decision).sort(), ["claimed", "pending"]);
    const slot = await claimTechnicalReport(db, { workspaceId, sourceUrl: "https://rc1tr-two.example", domain: "rc1tr-two.example", idempotencyKey: `${prefix}_key_000002`, websiteLimit: 1 });
    assert.equal(slot.decision, "slot");
    const winner = claimed.find((item) => item.decision === "claimed");
    assert.equal(await completeTechnicalReport(db, { id: winner.id, workspaceId, fence: "stale-fence", result: technicalResult(scan()) }), null);
    const saved = await completeTechnicalReport(db, { id: winner.id, workspaceId, fence: winner.fence, result: technicalResult(scan()) });
    assert.equal(saved.status, "completed");
    const replay = await claimTechnicalReport(db, { workspaceId, sourceUrl: "https://rc1tr.example", domain: "rc1tr.example", idempotencyKey: key, websiteLimit: 1 });
    assert.equal(replay.decision, "replay");
    await db.$executeRaw`
      INSERT INTO "Workspace" ("id", "clerkUserId", "createdAt", "updatedAt")
      VALUES (${other}, ${`${prefix}_other_clerk`}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `;
    const hidden = await db.$queryRaw`
      SELECT "id" FROM "TechnicalReport" WHERE "id" = ${winner.id} AND "workspaceId" = ${other}
    `;
    assert.equal(hidden.length, 0);
    for (const column of ["overallScore", "foundScore", "understoodScore", "recommendedScore", "boughtScore"]) {
      await assert.rejects(db.$executeRawUnsafe(
        `UPDATE "TechnicalReport" SET "${column}" = NULL WHERE "id" = $1`,
        winner.id,
      ));
      await assert.rejects(db.$executeRawUnsafe(
        `UPDATE "TechnicalReport" SET "${column}" = -1 WHERE "id" = $1`,
        winner.id,
      ));
      await assert.rejects(db.$executeRawUnsafe(
        `UPDATE "TechnicalReport" SET "${column}" = 101 WHERE "id" = $1`,
        winner.id,
      ));
    }
    await assert.rejects(db.$executeRaw`
      UPDATE "TechnicalReport"
      SET "overallScore" = NULL, "foundScore" = NULL, "understoodScore" = NULL,
          "recommendedScore" = NULL, "boughtScore" = NULL
      WHERE "id" = ${winner.id}
    `);
    await assert.rejects(db.$executeRaw`
      UPDATE "TechnicalReport" SET "findings" = 'null'::jsonb WHERE "id" = ${winner.id}
    `);
    await assert.rejects(db.$executeRaw`
      UPDATE "TechnicalReport" SET "evidence" = '[]'::jsonb WHERE "id" = ${winner.id}
    `);
    await assert.rejects(db.$executeRaw`
      UPDATE "TechnicalReport" SET "issues" = '{}'::jsonb WHERE "id" = ${winner.id}
    `);
    await assert.rejects(db.$executeRaw`
      UPDATE "TechnicalReport" SET "verdict" = '' WHERE "id" = ${winner.id}
    `);
    await db.$executeRaw`SET TIME ZONE 'Asia/Kolkata'`;
    const [kolkata] = await db.$queryRaw`
      SELECT to_char("scannedAt", 'YYYY-MM-DD HH24:MI:SS.MS') AS scanned
      FROM "TechnicalReport" WHERE "id" = ${winner.id}
    `;
    await db.$executeRaw`SET TIME ZONE 'UTC'`;
    const [utc] = await db.$queryRaw`
      SELECT to_char("scannedAt", 'YYYY-MM-DD HH24:MI:SS.MS') AS scanned
      FROM "TechnicalReport" WHERE "id" = ${winner.id}
    `;
    assert.equal(kolkata.scanned, utc.scanned);
    const pendingId = `${prefix}_pending`;
    await db.$executeRaw`
      INSERT INTO "TechnicalReport" (
        "id", "workspaceId", "websiteId", "sourceUrl", "scannerVersion", "idempotencyKey",
        "requestFingerprint", "status", "executionFence", "leaseExpiresAt", "attemptCount", "createdAt", "updatedAt"
      )
      SELECT ${pendingId}, "workspaceId", "websiteId", "sourceUrl", "scannerVersion", ${`${prefix}_key_000003`},
             "requestFingerprint", 'pending', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', TIMESTAMP '2026-12-01 00:02:00.000', 1, TIMESTAMP '2026-12-01 00:00:00.000', TIMESTAMP '2026-12-01 00:00:00.000'
      FROM "TechnicalReport" WHERE "id" = ${winner.id}
    `;
    await assert.rejects(db.$transaction(async (tx) => {
      await tx.$executeRaw`
        UPDATE "TechnicalReport"
        SET "status" = 'completed',
            "scannedAt" = CURRENT_TIMESTAMP,
            "overallScore" = 80, "foundScore" = 70, "understoodScore" = 75,
            "recommendedScore" = 80, "boughtScore" = 85,
            "findings" = '[]'::jsonb, "evidence" = '{}'::jsonb, "issues" = '[]'::jsonb,
            "verdict" = 'probe', "scanScope" = 'homepage',
            "executionFence" = NULL, "leaseExpiresAt" = NULL
        WHERE "id" = ${pendingId}
      `;
      throw new Error("lost acknowledgement");
    }));
    const [pending] = await db.$queryRaw`SELECT "status" FROM "TechnicalReport" WHERE "id" = ${pendingId}`;
    assert.equal(pending.status, "pending");
    const after = await counts(db);
    assert.deepEqual(after, before);
    const url = approvedDatabaseUrl();
    const childEnv = childDatabaseEnv(url);
    assertChildDatabaseTarget(childEnv);
    const diff = spawnSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-url", url.toString(), "--to-schema-datamodel", "prisma/schema.prisma", "--script"], { encoding: "utf8", env: childEnv });
    assert.equal(diff.status, 0, diff.stderr);
    assert.equal(diff.stdout.trim(), "-- This is an empty migration.");
  } finally {
    await cleanupWorkspaces(db, [workspaceId, other]);
    await db.$disconnect();
  }
});

test("real TechnicalReport constraints reject invalid rows and record SQLSTATEs", { skip: !enabled }, async () => {
  const db = openApprovedPostgresClient();
  const wsA = await makeWorkspace(db, "sql_a").catch(() => null);
  const ids = [];
  try {
    const workspaceId = `${prefix}_sql_a`;
    ids.push(workspaceId);
    const websiteId = `${prefix}_sql_site`;
    await db.$executeRaw`
      INSERT INTO "Website" ("id", "workspaceId", "domain", "url", "createdAt", "updatedAt")
      VALUES (${websiteId}, ${workspaceId}, ${`${prefix}-sql.example`}, ${`https://${prefix}-sql.example`}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `;
    const otherWorkspace = await makeWorkspace(db, "sql_b");
    void otherWorkspace;
    ids.push(`${prefix}_sql_b`);
    const otherWebsite = `${prefix}_sql_other_site`;
    await db.$executeRaw`
      INSERT INTO "Website" ("id", "workspaceId", "domain", "url", "createdAt", "updatedAt")
      VALUES (${otherWebsite}, ${`${prefix}_sql_b`}, ${`${prefix}-sql-other.example`}, ${`https://${prefix}-sql-other.example`}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `;
    let seq = 0;
    const base = () => ({
      id: `${prefix}_row_${seq}`,
      workspaceId,
      websiteId,
      sourceUrl: "https://rc1tr-sql.example",
      scannedAt: "2026-12-01 00:00:00.000",
      overallScore: 80,
      foundScore: 70,
      understoodScore: 75,
      recommendedScore: 80,
      boughtScore: 85,
      findings: JSON.stringify([{ key: "discover", score: 70 }]),
      evidence: JSON.stringify({ scannedUrl: "https://rc1tr-sql.example", checks: {} }),
      issues: "[]",
      verdict: "Ready.",
      scanScope: "homepage",
      scannerVersion: "homepage-technical-1",
      idempotencyKey: `${prefix}_sqlkey_${String(seq).padStart(4, "0")}`,
      requestFingerprint: "a".repeat(64),
      status: "completed",
      executionFence: null,
      leaseExpiresAt: null,
      attemptCount: 1,
    });
    const insert = (row) => db.$executeRawUnsafe(
      `INSERT INTO "TechnicalReport" (
        "id", "workspaceId", "websiteId", "sourceUrl", "scannedAt",
        "overallScore", "foundScore", "understoodScore", "recommendedScore", "boughtScore",
        "findings", "evidence", "issues", "verdict", "scanScope", "scannerVersion",
        "idempotencyKey", "requestFingerprint", "status", "executionFence", "leaseExpiresAt",
        "attemptCount", "createdAt", "updatedAt"
      ) VALUES (
        $1, $2, $3, $4, $5::timestamp(3), $6, $7, $8, $9, $10,
        $11::jsonb, $12::jsonb, $13::jsonb, $14, $15, $16,
        $17, $18, $19::"TechnicalReportStatus", $20, $21::timestamp(3),
        $22, TIMESTAMP '2026-12-01 00:00:00.000', TIMESTAMP '2026-12-01 00:00:00.000'
      )`,
      row.id, row.workspaceId, row.websiteId, row.sourceUrl, row.scannedAt,
      row.overallScore, row.foundScore, row.understoodScore, row.recommendedScore, row.boughtScore,
      row.findings, row.evidence, row.issues, row.verdict, row.scanScope, row.scannerVersion,
      row.idempotencyKey, row.requestFingerprint, row.status, row.executionFence, row.leaseExpiresAt,
      row.attemptCount,
    );
    const expectReject = async (label, overrides) => {
      seq += 1;
      const row = { ...base(), id: `${prefix}_row_${seq}`, idempotencyKey: `${prefix}_sqlkey_${String(seq).padStart(4, "0")}`, ...overrides };
      let error = null;
      try {
        await insert(row);
      } catch (caught) {
        error = caught;
      }
      assert.ok(error, `${label} was accepted`);
      sqlstates.push(`${label}=${sqlstateOf(error)}`);
    };
    // Legitimate rows, including an empty issue array, are accepted.
    seq += 1;
    await insert({ ...base(), id: `${prefix}_row_${seq}`, idempotencyKey: `${prefix}_sqlkey_${String(seq).padStart(4, "0")}` });
    seq += 1;
    await insert({ ...base(), id: `${prefix}_row_${seq}`, idempotencyKey: `${prefix}_sqlkey_${String(seq).padStart(4, "0")}`, issues: "[]" });
    for (const column of ["overallScore", "foundScore", "understoodScore", "recommendedScore", "boughtScore"]) {
      await expectReject(`${column}_null`, { [column]: null });
      await expectReject(`${column}_below`, { [column]: -1 });
      await expectReject(`${column}_above`, { [column]: 101 });
    }
    await expectReject("all_scores_null", { overallScore: null, foundScore: null, understoodScore: null, recommendedScore: null, boughtScore: null });
    for (const field of ["findings", "evidence", "issues"]) {
      await expectReject(`${field}_sql_null`, { [field]: null });
      await expectReject(`${field}_json_null`, { [field]: "null" });
    }
    await expectReject("findings_object", { findings: "{}" });
    await expectReject("evidence_array", { evidence: "[]" });
    await expectReject("issues_object", { issues: "{}" });
    for (const bad of ["[1]", "[[]]", "[null]", "[\"x\"]"]) {
      await expectReject(`findings_bad_element_${bad}`, { findings: bad });
      await expectReject(`issues_bad_element_${bad}`, { issues: bad });
    }
    await expectReject("verdict_empty", { verdict: "" });
    await expectReject("scanScope_empty", { scanScope: "" });
    await expectReject("pending_without_fence", { status: "pending", scannedAt: null, overallScore: null, foundScore: null, understoodScore: null, recommendedScore: null, boughtScore: null, findings: null, evidence: null, issues: null, verdict: null, scanScope: null, executionFence: null, leaseExpiresAt: "2026-12-01 00:02:00.000" });
    await expectReject("pending_bad_fence", { status: "pending", scannedAt: null, overallScore: null, foundScore: null, understoodScore: null, recommendedScore: null, boughtScore: null, findings: null, evidence: null, issues: null, verdict: null, scanScope: null, executionFence: "xyz", leaseExpiresAt: "2026-12-01 00:02:00.000" });
    await expectReject("pending_without_lease", { status: "pending", scannedAt: null, overallScore: null, foundScore: null, understoodScore: null, recommendedScore: null, boughtScore: null, findings: null, evidence: null, issues: null, verdict: null, scanScope: null, executionFence: "a".repeat(32), leaseExpiresAt: null });
    await expectReject("completed_with_fence", { executionFence: "a".repeat(32), leaseExpiresAt: "2026-12-01 00:02:00.000" });
    await expectReject("failed_with_lease", { status: "failed", scannedAt: null, overallScore: null, foundScore: null, understoodScore: null, recommendedScore: null, boughtScore: null, findings: null, evidence: null, issues: null, verdict: null, scanScope: null, executionFence: null, leaseExpiresAt: "2026-12-01 00:02:00.000" });
    await expectReject("attempt_zero", { attemptCount: 0 });
    await expectReject("attempt_four", { attemptCount: 4 });
    await expectReject("cross_workspace_website", { websiteId: otherWebsite });
    seq += 1;
    const duplicateKey = `${prefix}_sqlkey_dup01`;
    await insert({ ...base(), id: `${prefix}_row_${seq}`, idempotencyKey: duplicateKey });
    await expectReject("duplicate_workspace_key", { idempotencyKey: duplicateKey });
    console.log(`SQLSTATE outcomes: ${sqlstates.join(" ")}`);
    assert.ok(sqlstates.length >= 40, sqlstates.join(" "));
    assert.ok(sqlstates.some((item) => item.includes("=23514")), sqlstates.join(" "));
    assert.ok(sqlstates.some((item) => item.includes("=23505")), sqlstates.join(" "));
    assert.ok(sqlstates.some((item) => item.includes("=23503")), sqlstates.join(" "));
  } finally {
    await cleanupWorkspaces(db, ids);
    await db.$disconnect();
  }
});

function httpDeps(db, { workspaceId, clerkUserId, websites = 3, scanStore }) {
  return {
    requireClerkUser: async () => ({
      ok: true,
      userId: clerkUserId,
      prisma: db,
      workspace: { id: workspaceId, clerkUserId },
      entitlements: { planId: "free", entitlements: { websites } },
    }),
    isDatabaseConfigured: () => true,
    validateStoreUrl,
    consumeHashedRateLimit: async () => ({ ok: true }),
    scanStore,
  };
}

function postRequest(url, idempotencyKey) {
  return new Request("http://localhost/api/technical-reports", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url, idempotencyKey }),
  });
}

test("real technical report HTTP persistence with mocked scanner and Clerk", { skip: !enabled }, async () => {
  const db = openApprovedPostgresClient();
  const workspaceId = await makeWorkspace(db, "http");
  await addProSubscription(db, workspaceId, "http");
  const created = [workspaceId];
  let scanCalls = 0;
  const deps = () => httpDeps(db, {
    workspaceId,
    clerkUserId: `${prefix}_http_clerk`,
    scanStore: async () => {
      scanCalls += 1;
      return scan();
    },
  });
  try {
    const before = await accounting(db);
    const key1 = `${prefix}_http_key_0001`;
    const first = await handleTechnicalReportPost(postRequest("https://rc1tr-http.example", key1), deps());
    assert.equal(first.status, 201);
    const firstBody = await first.json();
    assert.equal(firstBody.report.status, "completed");
    assert.equal(firstBody.report.overallScore, 80);
    assert.equal(scanCalls, 1);
    const replay = await handleTechnicalReportPost(postRequest("https://rc1tr-http.example", key1), deps());
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).replay, true);
    assert.equal(scanCalls, 1);
    const conflict = await handleTechnicalReportPost(postRequest("https://rc1tr-other.example", key1), deps());
    assert.equal(conflict.status, 409);
    // Concurrent identical requests: one scanner, one pending response.
    const key2 = `${prefix}_http_key_0002`;
    let slowCalls = 0;
    const slowDeps = httpDeps(db, {
      workspaceId,
      clerkUserId: `${prefix}_http_clerk`,
      scanStore: async () => {
        slowCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 250));
        return scan();
      },
    });
    const concurrent = await Promise.all([
      handleTechnicalReportPost(postRequest("https://rc1tr-slow.example", key2), slowDeps),
      handleTechnicalReportPost(postRequest("https://rc1tr-slow.example", key2), slowDeps),
    ]);
    assert.deepEqual(concurrent.map((item) => item.status).sort(), [201, 202]);
    assert.equal(slowCalls, 1);
    // Saved retrieval does not crawl and cross-workspace reads are hidden.
    const savedId = firstBody.report.id;
    const readDeps = httpDeps(db, { workspaceId, clerkUserId: `${prefix}_http_clerk`, scanStore: async () => { throw new Error("must not crawl"); } });
    const read = await handleTechnicalReportRead(new Request("http://localhost/api/technical-reports/x"), readDeps, savedId);
    assert.equal(read.status, 200);
    const otherWorkspace = await makeWorkspace(db, "http_other");
    created.push(otherWorkspace);
    const hiddenDeps = httpDeps(db, { workspaceId: otherWorkspace, clerkUserId: `${prefix}_http_other_clerk`, scanStore: async () => scan() });
    const hidden = await handleTechnicalReportRead(new Request("http://localhost/api/technical-reports/x"), hiddenDeps, savedId);
    assert.equal(hidden.status, 404);
    // Pagination is deterministic.
    const listDeps = httpDeps(db, { workspaceId, clerkUserId: `${prefix}_http_clerk`, scanStore: async () => scan() });
    const page1 = await (await handleTechnicalReportList(new Request("http://localhost/api/technical-reports?limit=2&offset=0"), listDeps)).json();
    const page1Again = await (await handleTechnicalReportList(new Request("http://localhost/api/technical-reports?limit=2&offset=0"), listDeps)).json();
    const page2 = await (await handleTechnicalReportList(new Request("http://localhost/api/technical-reports?limit=2&offset=2"), listDeps)).json();
    assert.deepEqual(page1.reports.map((row) => row.id), page1Again.reports.map((row) => row.id));
    assert.equal(page1.reports.filter((row) => page2.reports.some((item) => item.id === row.id)).length, 0);
    assert.ok(page1.reports.length + page2.reports.length >= 2);
    // A new key is a new intentional scan of the same website and reuses it.
    const [sitesBefore] = await db.$queryRaw`SELECT count(*)::int AS count FROM "Website" WHERE "workspaceId" = ${workspaceId}`;
    const again = await handleTechnicalReportPost(postRequest("https://rc1tr-http.example", `${prefix}_http_key_0003`), deps());
    assert.equal(again.status, 201);
    const [sitesAfter] = await db.$queryRaw`SELECT count(*)::int AS count FROM "Website" WHERE "workspaceId" = ${workspaceId}`;
    assert.equal(sitesAfter.count, sitesBefore.count);
    assert.equal(scanCalls, 2);
    const after = await accounting(db);
    assert.deepEqual(after, before);
  } finally {
    await cleanupWorkspaces(db, created);
    await db.$disconnect();
  }
});

test("expired lease recovery, stale fencing, and lost completion acknowledgement", { skip: !enabled }, async () => {
  const db = openApprovedPostgresClient();
  const workspaceId = await makeWorkspace(db, "lease");
  const httpWorkspace = await makeWorkspace(db, "ack");
  try {
    const claimed = await claimTechnicalReport(db, { workspaceId, sourceUrl: "https://rc1tr-lease.example", domain: "rc1tr-lease.example", idempotencyKey: `${prefix}_lease_key_01`, websiteLimit: 1 });
    assert.equal(claimed.decision, "claimed");
    await db.$executeRaw`UPDATE "TechnicalReport" SET "leaseExpiresAt" = TIMESTAMP '2020-01-01 00:00:00.000' WHERE "id" = ${claimed.id}`;
    const reclaimed = await claimTechnicalReport(db, { workspaceId, sourceUrl: "https://rc1tr-lease.example", domain: "rc1tr-lease.example", idempotencyKey: `${prefix}_lease_key_01`, websiteLimit: 1 });
    assert.equal(reclaimed.decision, "claimed");
    assert.notEqual(reclaimed.fence, claimed.fence);
    assert.equal(await completeTechnicalReport(db, { id: claimed.id, workspaceId, fence: claimed.fence, result: technicalResult(scan()) }), null);
    const saved = await completeTechnicalReport(db, { id: claimed.id, workspaceId, fence: reclaimed.fence, result: technicalResult(scan()) });
    assert.equal(saved.status, "completed");
    assert.equal(saved.attemptCount, undefined);
    const [row] = await db.$queryRaw`SELECT "attemptCount" FROM "TechnicalReport" WHERE "id" = ${claimed.id}`;
    assert.equal(row.attemptCount, 2);
    await addProSubscription(db, httpWorkspace, "ack");
    // Lost acknowledgement: completion commits, then the client loses the ack.
    let thrown = false;
    const ackDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "$transaction") {
          return async (fn, options) => {
            const result = await target.$transaction(fn, options);
            if (!thrown && result?.status === "completed" && result.websiteId) {
              thrown = true;
              const error = new Error("lost acknowledgement");
              error.code = "P2028";
              throw error;
            }
            return result;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const deps = httpDeps(ackDb, { workspaceId: httpWorkspace, clerkUserId: `${prefix}_ack_clerk`, scanStore: async () => scan() });
    const response = await handleTechnicalReportPost(postRequest("https://rc1tr-ack.example", `${prefix}_ack_key_0001`), deps);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).replay, true);
    assert.equal(thrown, true);
  } finally {
    await cleanupWorkspaces(db, [workspaceId, httpWorkspace]);
    await db.$disconnect();
  }
});

function visibilityDeps(providerCalls) {
  return {
    openProviderScanBudget: openMockedProviderScanBudget,
    siteSignals: async () => ({ ok: true, title: "T", desc: "D", h1: "H", bodyText: "body" }),
    runAllProviders: async ({ domain }) => {
      providerCalls.push(domain);
      return [{ provider: "openai", model: "gpt", answer: "Acme is recommended", brandMentioned: true, recommended: true, brandPosition: 1 }];
    },
  };
}

function visibilityInput(db, { workspaceId, clerkUserId, domain, key, websites = 1, aiTestsPerMonth = 100 }) {
  return {
    url: `https://${domain}`,
    brand: "Acme",
    question: "best acme tool",
    clerkUserId,
    idempotencyKey: key,
    workspace: { id: workspaceId, clerkUserId },
    entitlements: { planId: "pro", isPaid: true, entitlements: { websites, aiTestsPerMonth, buyerQuestions: 5 } },
    usage: { aiTests: 0, aiTestsEffective: 0, audits: 0, monitoringRuns: 0 },
    prisma: db,
  };
}

test("cross-path website slots use the shared workspace lock", { skip: !enabled }, async () => withMockedProviderExecution(async () => {
  const clientA = openApprovedPostgresClient();
  const clientB = openApprovedPostgresClient();
  const watch = openApprovedPostgresClient();
  const created = [];
  try {
    // Deterministic lock wait: A holds the Workspace row, B blocks allocating.
    const lockWorkspace = await makeWorkspace(clientA, "lock");
    created.push(lockWorkspace);
    const pidB = await backendPid(clientB);
    let releaseLock;
    const lockHeld = new Promise((resolve) => { releaseLock = resolve; });
    let lockedResolve;
    const locked = new Promise((resolve) => { lockedResolve = resolve; });
    const holder = clientA.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${lockWorkspace} FOR UPDATE`;
      lockedResolve();
      await lockHeld;
      return null;
    }, { timeout: 30000, maxWait: 10000 });
    await locked;
    const blockedAllocation = allocateOwnedWebsite(clientB, {
      workspaceId: lockWorkspace,
      clerkUserId: `${prefix}_lock_clerk`,
      domain: `${prefix}-blocked.example`,
      url: `https://${prefix}-blocked.example`,
      entitlements: { planId: "free", entitlements: { websites: 1 } },
    });
    const waiting = await waitForBlocked(watch, [pidB], 1);
    assert.ok(waiting.length >= 1);
    releaseLock();
    const blockedResult = await blockedAllocation;
    await holder;
    assert.equal(blockedResult.ok, true);
    // Technical vs technical for the final slot.
    const raceTech = await makeWorkspace(clientA, "race_tech");
    created.push(raceTech);
    const techRace = await Promise.all([
      claimTechnicalReport(clientA, { workspaceId: raceTech, sourceUrl: `https://${prefix}-ta.example`, domain: `${prefix}-ta.example`, idempotencyKey: `${prefix}_race_key_ta01`, websiteLimit: 1 }),
      claimTechnicalReport(clientB, { workspaceId: raceTech, sourceUrl: `https://${prefix}-tb.example`, domain: `${prefix}-tb.example`, idempotencyKey: `${prefix}_race_key_tb01`, websiteLimit: 1 }),
    ]);
    assert.deepEqual(techRace.map((item) => item.decision).sort(), ["claimed", "slot"]);
    const [techSites] = await clientA.$queryRaw`SELECT count(*)::int AS count FROM "Website" WHERE "workspaceId" = ${raceTech}`;
    assert.equal(techSites.count, 0);
    const [techCaps] = await clientA.$queryRaw`SELECT count(*)::int AS count FROM "WebsiteCapacityReservation" WHERE "workspaceId" = ${raceTech} AND "status" IN ('reserved', 'held')`;
    assert.equal(techCaps.count, 1);
    // Technical vs paid visibility for the final slot.
    const raceCross = await makeWorkspace(clientA, "race_cross");
    created.push(raceCross);
    const crossCalls = [];
    const [crossTech, crossVis] = await Promise.all([
      claimTechnicalReport(clientA, { workspaceId: raceCross, sourceUrl: `https://${prefix}-ct.example`, domain: `${prefix}-ct.example`, idempotencyKey: `${prefix}_race_key_ct01`, websiteLimit: 1 }),
      runVisibilityAuditV2(visibilityInput(clientB, { workspaceId: raceCross, clerkUserId: `${prefix}_race_cross_clerk`, domain: `${prefix}-cv.example`, key: `${prefix}_race_vis_cv01` }), visibilityDeps(crossCalls)),
    ]);
    const [crossOccupied] = await clientA.$queryRaw`
      SELECT count(*)::int AS count FROM (
        SELECT "domain" FROM "Website" WHERE "workspaceId" = ${raceCross}
        UNION
        SELECT "domain" FROM "WebsiteCapacityReservation"
        WHERE "workspaceId" = ${raceCross} AND "status" IN ('reserved', 'held')
      ) occupancy
    `;
    assert.equal(crossOccupied.count, 1);
    const techWon = crossTech.decision === "claimed";
    const visWon = crossVis.ok === true;
    assert.notEqual(techWon, visWon);
    if (!visWon) {
      assert.equal(crossVis.status === 402 || crossVis.status === 409, true);
      assert.equal(crossCalls.length, 0);
    }
    // Paid visibility vs paid visibility for the final slot.
    const raceVis = await makeWorkspace(clientA, "race_vis");
    created.push(raceVis);
    const visCalls = [];
    const visRace = await Promise.all([
      runVisibilityAuditV2(visibilityInput(clientA, { workspaceId: raceVis, clerkUserId: `${prefix}_race_vis_clerk`, domain: `${prefix}-va.example`, key: `${prefix}_race_vis_va01` }), visibilityDeps(visCalls)),
      runVisibilityAuditV2(visibilityInput(clientB, { workspaceId: raceVis, clerkUserId: `${prefix}_race_vis_clerk`, domain: `${prefix}-vb.example`, key: `${prefix}_race_vis_vb01` }), visibilityDeps(visCalls)),
    ]);
    assert.deepEqual(visRace.map((item) => item.ok).sort(), [false, true]);
    const visLost = visRace.find((item) => !item.ok);
    assert.equal(visLost.status === 402 || visLost.status === 409, true);
    const winner = visRace.find((item) => item.ok);
    assert.equal(visCalls.length, 1);
    const visSites = await clientA.$queryRaw`SELECT "id", "domain" FROM "Website" WHERE "workspaceId" = ${raceVis}`;
    assert.equal(visSites.length, 1);
    assert.equal(winner.payload.persistence.websiteId, visSites[0].id);
    assert.equal(winner.payload.persistence.saved, true);
    const [visOps] = await clientA.$queryRaw`SELECT count(*)::int AS count FROM "VisibilityUsageOperation" WHERE "workspaceId" = ${raceVis} AND "status" = 'committed'`;
    assert.equal(visOps.count, 1);
    const [visAudits] = await clientA.$queryRaw`SELECT count(*)::int AS count FROM "Audit" WHERE "websiteId" = ${visSites[0].id}`;
    assert.equal(visAudits.count, 1);
    // Same-domain concurrent allocation reuses one row, even with slots full.
    const raceSame = await makeWorkspace(clientA, "race_same");
    created.push(raceSame);
    const same = await Promise.all([
      allocateOwnedWebsite(clientA, { workspaceId: raceSame, clerkUserId: `${prefix}_race_same_clerk`, domain: `${prefix}-same.example`, url: `https://${prefix}-same.example`, entitlements: { planId: "free", entitlements: { websites: 1 } } }),
      allocateOwnedWebsite(clientB, { workspaceId: raceSame, clerkUserId: `${prefix}_race_same_clerk`, domain: `${prefix}-same.example`, url: `https://${prefix}-same.example`, entitlements: { planId: "free", entitlements: { websites: 1 } } }),
    ]);
    assert.ok(same.every((item) => item.ok));
    assert.equal(same[0].website.id, same[1].website.id);
    const reuse = await allocateOwnedWebsite(clientA, { workspaceId: raceSame, clerkUserId: `${prefix}_race_same_clerk`, domain: `${prefix}-same.example`, url: `https://${prefix}-same.example`, entitlements: { planId: "free", entitlements: { websites: 1 } } });
    assert.equal(reuse.ok, true);
    assert.equal(reuse.created, false);
    const [sameSites] = await clientA.$queryRaw`SELECT count(*)::int AS count FROM "Website" WHERE "workspaceId" = ${raceSame}`;
    assert.equal(sameSites.count, 1);
    // Cross-workspace isolation for the same domain.
    const otherWorkspace = await makeWorkspace(clientA, "race_other");
    created.push(otherWorkspace);
    const isolated = await allocateOwnedWebsite(clientA, { workspaceId: otherWorkspace, clerkUserId: `${prefix}_race_other_clerk`, domain: `${prefix}-same.example`, url: `https://${prefix}-same.example`, entitlements: { planId: "free", entitlements: { websites: 1 } } });
    assert.equal(isolated.ok, true);
    assert.notEqual(isolated.website.id, same[0].website.id);
  } finally {
    await cleanupWorkspaces(clientA, created);
    await disconnectAll([clientA, clientB, watch]);
  }
}));

test("website allocation lifecycle leaves the slot consumed without unauthorized billing", { skip: !enabled }, async () => withMockedProviderExecution(async () => {
  const db = openApprovedPostgresClient();
  const created = [];
  const savedEnv = {
    AI_PROVIDER_EXECUTION: process.env.AI_PROVIDER_EXECUTION,
    AI_PROVIDER_MAX_CALLS_PER_SCAN: process.env.AI_PROVIDER_MAX_CALLS_PER_SCAN,
  };
  try {
    // Technical scan failure after allocation.
    const failWorkspace = await makeWorkspace(db, "life_scan");
    created.push(failWorkspace);
    const failDeps = httpDeps(db, {
      workspaceId: failWorkspace,
      clerkUserId: `${prefix}_life_scan_clerk`,
      websites: 1,
      scanStore: async () => { throw new Error("scan boom"); },
    });
    const failed = await handleTechnicalReportPost(postRequest(`https://${prefix}-life.example`, `${prefix}_life_key_0001`), failDeps);
    assert.equal(failed.status, 502);
    const [failSites] = await db.$queryRaw`SELECT count(*)::int AS count FROM "Website" WHERE "workspaceId" = ${failWorkspace}`;
    assert.equal(failSites.count, 0);
    const [failReport] = await db.$queryRaw`SELECT "status" FROM "TechnicalReport" WHERE "workspaceId" = ${failWorkspace}`;
    assert.equal(failReport.status, "failed");
    const released = await claimTechnicalReport(db, { workspaceId: failWorkspace, sourceUrl: `https://${prefix}-life-two.example`, domain: `${prefix}-life-two.example`, idempotencyKey: `${prefix}_life_key_0002`, websiteLimit: 1 });
    assert.equal(released.decision, "claimed");
    // Provider budget unavailable: allocation commits, no reservation, no provider.
    const budgetWorkspace = await makeWorkspace(db, "life_budget");
    created.push(budgetWorkspace);
    process.env.AI_PROVIDER_EXECUTION = "enabled";
    process.env.AI_PROVIDER_MAX_CALLS_PER_SCAN = "invalid";
    const budgetCalls = [];
    try {
      const budgetResult = await runVisibilityAuditV2(
        visibilityInput(db, { workspaceId: budgetWorkspace, clerkUserId: `${prefix}_life_budget_clerk`, domain: `${prefix}-budget.example`, key: `${prefix}_life_vis_bg01` }),
        visibilityDeps(budgetCalls),
      );
      assert.equal(budgetResult.ok, false);
      assert.equal(budgetResult.status, 503);
    } finally {
      if (savedEnv.AI_PROVIDER_EXECUTION === undefined) delete process.env.AI_PROVIDER_EXECUTION;
      else process.env.AI_PROVIDER_EXECUTION = savedEnv.AI_PROVIDER_EXECUTION;
      if (savedEnv.AI_PROVIDER_MAX_CALLS_PER_SCAN === undefined) delete process.env.AI_PROVIDER_MAX_CALLS_PER_SCAN;
      else process.env.AI_PROVIDER_MAX_CALLS_PER_SCAN = savedEnv.AI_PROVIDER_MAX_CALLS_PER_SCAN;
    }
    assert.equal(budgetCalls.length, 0);
    const [budgetSites] = await db.$queryRaw`SELECT count(*)::int AS count FROM "Website" WHERE "workspaceId" = ${budgetWorkspace}`;
    assert.equal(budgetSites.count, 0);
    const [budgetOps] = await db.$queryRaw`SELECT count(*)::int AS count FROM "VisibilityUsageOperation" WHERE "workspaceId" = ${budgetWorkspace}`;
    assert.equal(budgetOps.count, 0);
    // Usage allowance exhausted at preflight: no reservation, no provider.
    const allowanceWorkspace = await makeWorkspace(db, "life_allow");
    created.push(allowanceWorkspace);
    const allowanceCalls = [];
    const allowance = await runVisibilityAuditV2(
      visibilityInput(db, { workspaceId: allowanceWorkspace, clerkUserId: `${prefix}_life_allow_clerk`, domain: `${prefix}-allow.example`, key: `${prefix}_life_vis_al01`, aiTestsPerMonth: 1 }),
      visibilityDeps(allowanceCalls),
    );
    assert.equal(allowance.ok, false);
    assert.equal(allowance.status, 402);
    assert.equal(allowanceCalls.length, 0);
    const [allowanceOps] = await db.$queryRaw`SELECT count(*)::int AS count FROM "VisibilityUsageOperation" WHERE "workspaceId" = ${allowanceWorkspace}`;
    assert.equal(allowanceOps.count, 0);
    const [allowanceSites] = await db.$queryRaw`SELECT count(*)::int AS count FROM "Website" WHERE "workspaceId" = ${allowanceWorkspace}`;
    assert.equal(allowanceSites.count, 0);
    // Provider failure after reservation: under review, website remains.
    const providerWorkspace = await makeWorkspace(db, "life_provider");
    created.push(providerWorkspace);
    const providerResult = await runVisibilityAuditV2(
      visibilityInput(db, { workspaceId: providerWorkspace, clerkUserId: `${prefix}_life_provider_clerk`, domain: `${prefix}-provider.example`, key: `${prefix}_life_vis_pv01` }),
      {
        siteSignals: async () => ({ ok: true, title: "T", desc: "D", h1: "H", bodyText: "body" }),
        runAllProviders: async () => { throw new Error("provider_execution_disabled"); },
      },
    );
    assert.equal(providerResult.ok, false);
    const [providerSites] = await db.$queryRaw`SELECT count(*)::int AS count FROM "Website" WHERE "workspaceId" = ${providerWorkspace}`;
    assert.equal(providerSites.count, 0);
    const providerOps = await db.$queryRaw`SELECT "status", "providerStartedAt" FROM "VisibilityUsageOperation" WHERE "workspaceId" = ${providerWorkspace}`;
    assert.equal(providerOps.length, 1);
    assert.equal(providerOps[0].status, "reserved");
    assert.ok(providerOps[0].providerStartedAt);
    // Audit persistence failure: rolled back stays under review; a commit
    // acknowledgement lost after the write stays unconfirmed.
    for (const [label, error, expectedError] of [
      ["life_persist", Object.assign(new Error("write failed"), { transactionOutcome: "rolled_back" }), "persist_failed"],
      ["life_ack", null, "persist_unconfirmed"],
    ]) {
      const workspaceId = await makeWorkspace(db, label);
      created.push(workspaceId);
      const calls = [];
      const input = visibilityInput(db, { workspaceId, clerkUserId: `${prefix}_${label}_clerk`, domain: `${prefix}-${label}.example`, key: `${prefix}_life_vis_${label}` });
      let ackCommit = false;
      if (label === "life_ack") {
        const realTransaction = db.$transaction.bind(db);
        const ackPrisma = Object.create(db);
        ackPrisma.$transaction = async (fn, options) => {
          const result = await realTransaction(fn, options);
          if (ackCommit) throw Object.assign(new Error("commit acknowledgement lost"), { code: "P2028" });
          return result;
        };
        input.prisma = ackPrisma;
      }
      const result = await runVisibilityAuditV2(
        input,
        {
          ...visibilityDeps(calls),
          persistCompletedAudit: async (_db, args) => {
            if (label === "life_ack") {
              ackCommit = true;
              const website = args.allocatedWebsite || { id: `${prefix}_ack_site` };
              return { audit: { id: `${prefix}_ack_audit`, websiteId: website.id }, website, billableAiTests: 1 };
            }
            throw error;
          },
        },
      );
      assert.equal(result.ok, true);
      assert.equal(result.payload.persistence.saved, false);
      assert.equal(result.payload.persistence.error, expectedError);
      const [sites] = await db.$queryRaw`SELECT count(*)::int AS count FROM "Website" WHERE "workspaceId" = ${workspaceId}`;
      assert.equal(sites.count, 0);
      const [audits] = await db.$queryRaw`SELECT count(*)::int AS count FROM "Audit" a JOIN "Website" w ON w."id" = a."websiteId" WHERE w."workspaceId" = ${workspaceId}`;
      assert.equal(audits.count, 0);
    }
  } finally {
    if (savedEnv.AI_PROVIDER_EXECUTION === undefined) delete process.env.AI_PROVIDER_EXECUTION;
    else process.env.AI_PROVIDER_EXECUTION = savedEnv.AI_PROVIDER_EXECUTION;
    if (savedEnv.AI_PROVIDER_MAX_CALLS_PER_SCAN === undefined) delete process.env.AI_PROVIDER_MAX_CALLS_PER_SCAN;
    else process.env.AI_PROVIDER_MAX_CALLS_PER_SCAN = savedEnv.AI_PROVIDER_MAX_CALLS_PER_SCAN;
    await cleanupWorkspaces(db, created);
    await db.$disconnect();
  }
}));
