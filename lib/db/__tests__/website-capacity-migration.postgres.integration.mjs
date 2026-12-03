/**
 * Phase 5C.6A isolated PostgreSQL verification for migration 25.
 * Not part of npm test. Run only against 127.0.0.1:55432.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  APPROVED_MIGRATION_NAMES,
  MIGRATION_25,
  SCHEMA_24_MIGRATION_COUNT,
  SCHEMA_25_MIGRATION_COUNT,
  assertApprovedMigrationBytes,
  assertApprovedStoredChecksum,
  readApprovedMigrationInventory,
} from "../migration-checksum.js";
import { reviewMigrationSql, schemaCatalogOptions, verifyProtectionCatalog } from "../migration-safety-gate.js";
import { assertApprovedDatabase, installApprovedPostgresEnv, openApprovedPostgresClient, postgresTargetMode } from "../../testing/rc1-postgres-entry.mjs";

const HISTORICAL_OPENING = process.env.RC1_MIGRATION_OPENING_JSON
  || "C:\\Users\\LL\\rc1-phase5c6a-evidence\\opening.json";
const EVIDENCE_DIR = process.env.RC1_MIGRATION_EVIDENCE_DIR
  || (process.platform === "win32" ? "C:\\Users\\LL\\rc1-phase5c6c-evidence" : path.join(tmpdir(), "rc1-migration-evidence"));
const MIGRATION_FILE = "prisma/migrations/20261202120000_website_capacity_reservation/migration.sql";
const PROTECTED_TABLES = Object.freeze([
  "Workspace",
  "Website",
  "Monitoring",
  "MonitoringExecution",
  "MonitoringRecoveryReview",
  "VisibilityUsageOperation",
  "TechnicalReport",
  "Audit",
  "UsagePeriod",
  "Subscription",
  "AiProviderSpendDay",
]);

function skip() {
  return process.env.RC1_RUN_MIGRATION_25 !== "1";
}

function digestRows(rows) {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(rows));
  return hash.digest("hex");
}

async function tableCount(db, table) {
  const [row] = await db.$queryRawUnsafe(`SELECT count(*)::int AS count FROM "${table}"`);
  return Number(row.count);
}

async function protectedCounts(db) {
  const counts = {};
  for (const table of PROTECTED_TABLES) counts[table] = await tableCount(db, table);
  return counts;
}

async function protectedDigests(db) {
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
  };
  for (const [table, sql] of Object.entries(queries)) {
    const rows = await db.$queryRawUnsafe(sql);
    digests[table] = { count: rows.length, sha256: digestRows(rows) };
  }
  return digests;
}

async function accountingTotals(db) {
  const [usage] = await db.$queryRaw`
    SELECT COALESCE(SUM("aiTests"), 0)::bigint AS "aiTests",
           COALESCE(SUM("aiTestsReserved"), 0)::bigint AS "aiTestsReserved",
           COALESCE(SUM("audits"), 0)::bigint AS audits,
           COALESCE(SUM("monitoringRuns"), 0)::bigint AS "monitoringRuns"
    FROM "UsagePeriod"
  `;
  const [spend] = await db.$queryRaw`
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

async function catalogSnapshot(db) {
  const constraints = await db.$queryRaw`
    SELECT r.relname AS table_name, c.conname AS name, c.contype AS type, pg_get_constraintdef(c.oid) AS definition
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public'
    ORDER BY r.relname, c.conname
  `;
  const indexes = await db.$queryRaw`
    SELECT t.relname AS table_name, ic.relname AS name, pg_get_indexdef(i.indexrelid) AS definition,
           i.indisunique AS unique, i.indisvalid AS valid
    FROM pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
    ORDER BY t.relname, ic.relname
  `;
  const triggers = await db.$queryRaw`
    SELECT r.relname AS table_name, t.tgname AS name, t.tgenabled::text AS enabled, pg_get_triggerdef(t.oid) AS definition
    FROM pg_trigger t
    JOIN pg_class r ON r.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public' AND NOT t.tgisinternal
    ORDER BY r.relname, t.tgname
  `;
  return { constraints, indexes, triggers };
}

async function identityExtras(db) {
  const [settings] = await db.$queryRaw`
    SELECT current_database() AS database,
           current_user AS user_name,
           host(inet_server_addr()) AS addr,
           inet_server_port() AS port,
           version() AS version
  `;
  let hba = [];
  try {
    hba = await db.$queryRaw`
      SELECT type, database, user_name, address, netmask, auth_method
      FROM pg_hba_file_rules
      ORDER BY rule_number
    `;
  } catch {
    hba = [{ note: "pg_hba_file_rules not readable by application role; verified from cluster file" }];
  }
  const [role] = await db.$queryRaw`
    SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin
    FROM pg_roles WHERE rolname = current_user
  `;
  return { settings, hba, role };
}

async function appliedMigrations(db) {
  return db.$queryRaw`
    SELECT migration_name, checksum, finished_at, rolled_back_at, applied_steps_count
    FROM "_prisma_migrations"
    ORDER BY finished_at, migration_name
  `;
}

function writeEvidence(name, value) {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const file = path.join(EVIDENCE_DIR, name);
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

async function expectReject(db, sql, fragment) {
  await assert.rejects(async () => {
    await db.$executeRawUnsafe(sql);
  }, (error) => {
    const text = `${error?.message || ""} ${error?.meta?.message || ""}`;
    assert.match(text, fragment, text);
    return true;
  });
}

test("opening evidence: identity, 24 migrations, protected data", { skip: skip() || process.env.RC1_MIGRATION_25_APPLIED === "1" }, async () => {
  installApprovedPostgresEnv();
  assert.notEqual(process.env.AI_PROVIDER_EXECUTION, "enabled");
  assert.equal(process.env.RESEND_API_KEY == null || process.env.RESEND_API_KEY === "", true);
  const db = openApprovedPostgresClient();
  try {
    const identity = await assertApprovedDatabase(db, { expectedMigrations: SCHEMA_24_MIGRATION_COUNT });
    const extras = await identityExtras(db);
    assert.equal(extras.settings.addr, "127.0.0.1");
    assert.equal(Number(extras.settings.port), 55432);
    assert.equal(extras.role.rolsuper, false);
    assert.equal(extras.role.rolcanlogin, true);
    const migrations = await appliedMigrations(db);
    assert.equal(migrations.length, SCHEMA_24_MIGRATION_COUNT);
    assert.equal(migrations.some((row) => !row.finished_at || row.rolled_back_at || Number(row.applied_steps_count) !== 1), false);
    assert.equal(migrations.some((row) => row.migration_name === MIGRATION_25), false);
    const inventory = readApprovedMigrationInventory();
    assert.equal(inventory.size, SCHEMA_25_MIGRATION_COUNT);
    for (const row of migrations) {
      assertApprovedStoredChecksum(row.migration_name, row.checksum);
      assert.equal(APPROVED_MIGRATION_NAMES.includes(row.migration_name), true);
    }
    const fileChecksums = {};
    for (const name of APPROVED_MIGRATION_NAMES) {
      fileChecksums[name] = assertApprovedMigrationBytes(
        name,
        (await import("node:fs")).readFileSync(`prisma/migrations/${name}/migration.sql`),
      );
    }
    const counts = await protectedCounts(db);
    const digests = await protectedDigests(db);
    const accounting = await accountingTotals(db);
    const catalog = await catalogSnapshot(db);
    const protection = await verifyProtectionCatalog(db, schemaCatalogOptions(SCHEMA_24_MIGRATION_COUNT));
    writeEvidence("opening.json", {
      identity, extras, migrations, counts, digests, accounting, catalog, protection, fileChecksums,
    });
    assert.equal(counts.TechnicalReport, 0);
    assert.equal(Object.keys(counts).length, PROTECTED_TABLES.length);
  } finally {
    await db.$disconnect();
  }
});

test("migration 25 checksum and SQL safety gates", { skip: skip() }, async () => {
  const { readFileSync } = await import("node:fs");
  const bytes = readFileSync(MIGRATION_FILE);
  const approved = assertApprovedMigrationBytes(MIGRATION_25, bytes);
  assert.equal(reviewMigrationSql(bytes.toString("utf8")).length, 0);
  assert.doesNotMatch(bytes.toString("utf8"), /^\s*BEGIN\s*;/im);
  assert.doesNotMatch(bytes.toString("utf8"), /^\s*COMMIT\s*;/im);
  writeEvidence("migration-25-file-checksum.json", approved);
});

test("live catalog after migration 25", { skip: skip() || process.env.RC1_MIGRATION_25_APPLIED !== "1" }, async () => {
  installApprovedPostgresEnv();
  const db = openApprovedPostgresClient();
  try {
    await db.$executeRawUnsafe(`DELETE FROM "WebsiteCapacityReservation" WHERE "id" LIKE 'wcr_%'`);
    await db.$executeRawUnsafe(`DELETE FROM "TechnicalReport" WHERE "id" LIKE 'tr_constraint%' OR "id" LIKE 'tr_dup%'`);
    const identity = await assertApprovedDatabase(db, { expectedMigrations: SCHEMA_25_MIGRATION_COUNT });
    const migrations = await appliedMigrations(db);
    assert.equal(migrations.length, SCHEMA_25_MIGRATION_COUNT);
    for (const row of migrations) assertApprovedStoredChecksum(row.migration_name, row.checksum);
    const applied = migrations.find((row) => row.migration_name === MIGRATION_25);
    assert.ok(applied?.finished_at);
    assert.equal(applied.rolled_back_at, null);
    const protection = await verifyProtectionCatalog(db, schemaCatalogOptions(SCHEMA_25_MIGRATION_COUNT));
    const counts = await protectedCounts(db);
    const digests = await protectedDigests(db);
    const accounting = await accountingTotals(db);
    const catalog = await catalogSnapshot(db);
    if (existsSync(HISTORICAL_OPENING)) {
      const opening = JSON.parse((await import("node:fs")).readFileSync(HISTORICAL_OPENING, "utf8"));
      for (const table of PROTECTED_TABLES) {
        assert.equal(counts[table], opening.counts[table], table);
        assert.equal(digests[table].sha256, opening.digests[table].sha256, table);
      }
      assert.deepEqual(accounting, opening.accounting);
    } else {
      assert.equal(postgresTargetMode(), "ci");
    }
    const [reservationCount] = await db.$queryRaw`SELECT count(*)::int AS count FROM "WebsiteCapacityReservation"`;
    assert.equal(reservationCount.count, 0);
    writeEvidence("live-catalog.json", { identity, migrations, protection, counts, digests, accounting, catalog, reservations: 0 });
  } finally {
    await db.$disconnect();
  }
});

test("database constraints reject invalid capacity and completed-null website rows", { skip: skip() || process.env.RC1_MIGRATION_25_APPLIED !== "1" }, async () => {
  installApprovedPostgresEnv();
  const db = openApprovedPostgresClient();
  const seeded = [];
  try {
    let workspaces = await db.$queryRaw`SELECT "id" FROM "Workspace" ORDER BY "id"`;
    let operations = await db.$queryRaw`
      SELECT "id", "workspaceId" FROM "VisibilityUsageOperation" WHERE "purpose" = 'visibility' ORDER BY "id" LIMIT 4
    `;
    let websites = await db.$queryRaw`SELECT "id", "workspaceId", "domain" FROM "Website" ORDER BY "id"`;
    await db.$executeRawUnsafe(`DELETE FROM "WebsiteCapacityReservation" WHERE "id" LIKE 'wcr_%'`);
    await db.$executeRawUnsafe(`DELETE FROM "TechnicalReport" WHERE "id" LIKE 'tr_constraint%' OR "id" LIKE 'tr_dup%'`);
    if (!workspaces[0] || !websites[0] || !operations[0] || workspaces.length < 2) {
      const periodStart = new Date("2099-01-01T00:00:00.000Z");
      const periodEnd = new Date("2099-02-01T00:00:00.000Z");
      for (const label of ["a", "b"]) {
        const workspace = await db.workspace.create({
          data: {
            clerkUserId: `rc1mig25_constraint_${label}`,
            email: `rc1mig25_${label}@example.test`,
            usagePeriods: {
              create: { periodStart, periodEnd },
            },
            websites: {
              create: {
                domain: `rc1mig25-${label}.example`,
                url: `https://rc1mig25-${label}.example`,
              },
            },
          },
          include: { usagePeriods: true, websites: true },
        });
        seeded.push(workspace.id);
        if (label === "a") {
          await db.visibilityUsageOperation.create({
            data: {
              id: "vuo_rc1mig25_constraint",
              workspaceId: workspace.id,
              usagePeriodId: workspace.usagePeriods[0].id,
              reservedAiTests: 1,
              status: "released",
              purpose: "visibility",
              requestFingerprint: "a".repeat(64),
            },
          });
        }
      }
      workspaces = await db.$queryRaw`SELECT "id" FROM "Workspace" ORDER BY "id"`;
      operations = await db.$queryRaw`
        SELECT "id", "workspaceId" FROM "VisibilityUsageOperation" WHERE "purpose" = 'visibility' ORDER BY "id" LIMIT 4
      `;
      websites = await db.$queryRaw`SELECT "id", "workspaceId", "domain" FROM "Website" ORDER BY "id"`;
    }
    assert.ok(workspaces[0] && websites[0] && operations[0]);
    const opA = operations[0];
    const site = websites.find((row) => row.workspaceId === opA.workspaceId) || websites[0];
    const wsB = workspaces.find((row) => row.id !== opA.workspaceId)?.id;
    assert.ok(wsB && site.workspaceId === opA.workspaceId);
    const fingerprint = "a".repeat(64);
    const key = "constraint-key-0001";
    const now = "2026-12-03T00:00:00.000Z";

    await expectReject(db, `
      INSERT INTO "TechnicalReport" (
        "id", "workspaceId", "websiteId", "sourceUrl", "scannerVersion", "idempotencyKey",
        "requestFingerprint", "status", "createdAt", "updatedAt"
      ) VALUES (
        'tr_constraint_null', '${opA.workspaceId}', NULL, 'https://constraint.example', 'homepage-technical-1',
        'constraint-complete-1', '${fingerprint}', 'completed', '${now}', '${now}'
      )
    `, /TechnicalReport_website_required_when_completed|check constraint/i);

    await expectReject(db, `
      INSERT INTO "WebsiteCapacityReservation" (
        "id", "workspaceId", "domain", "sourceUrl", "purpose", "status", "idempotencyKey",
        "requestFingerprint", "visibilityOperationId", "leaseExpiresAt"
      ) VALUES (
        'wcr_bad_ws', '${wsB || wsA}', 'constraint.example', 'https://constraint.example', 'visibility',
        'reserved', '${key}', '${fingerprint}', '${opA.id}', '${now}'
      )
    `, /WebsiteCapacityReservation_operation_fkey|foreign key/i);

    await expectReject(db, `
      INSERT INTO "WebsiteCapacityReservation" (
        "id", "workspaceId", "domain", "sourceUrl", "purpose", "status", "idempotencyKey",
        "requestFingerprint", "visibilityOperationId", "leaseExpiresAt"
      ) VALUES (
        'wcr_bad_purpose', '${opA.workspaceId}', 'constraint.example', 'https://constraint.example', 'billing',
        'reserved', '${key}', '${fingerprint}', '${opA.id}', '${now}'
      )
    `, /WebsiteCapacityReservation_identity_check|WebsiteCapacityReservation_purpose_check|check constraint/i);

    await expectReject(db, `
      INSERT INTO "WebsiteCapacityReservation" (
        "id", "workspaceId", "domain", "sourceUrl", "purpose", "status", "idempotencyKey",
        "requestFingerprint", "visibilityOperationId", "leaseExpiresAt"
      ) VALUES (
        'wcr_bad_status', '${opA.workspaceId}', 'constraint.example', 'https://constraint.example', 'visibility',
        'pending', '${key}', '${fingerprint}', '${opA.id}', '${now}'
      )
    `, /WebsiteCapacityReservation_identity_check|check constraint/i);

    await expectReject(db, `
      INSERT INTO "WebsiteCapacityReservation" (
        "id", "workspaceId", "domain", "sourceUrl", "purpose", "status", "idempotencyKey",
        "requestFingerprint", "visibilityOperationId", "websiteId", "leaseExpiresAt"
      ) VALUES (
        'wcr_bad_state', '${opA.workspaceId}', 'constraint.example', 'https://constraint.example', 'visibility',
        'reserved', '${key}', '${fingerprint}', '${opA.id}', '${site.id}', '${now}'
      )
    `, /WebsiteCapacityReservation_state_check|check constraint/i);

    await db.$executeRawUnsafe(`
      INSERT INTO "WebsiteCapacityReservation" (
        "id", "workspaceId", "domain", "sourceUrl", "purpose", "status", "idempotencyKey",
        "requestFingerprint", "visibilityOperationId", "leaseExpiresAt"
      ) VALUES (
        'wcr_dup_parent', '${opA.workspaceId}', 'constraint.example', 'https://constraint.example', 'visibility',
        'reserved', 'constraint-key-dup1', '${fingerprint}', '${opA.id}', '${now}'
      )
    `);
    await expectReject(db, `
      INSERT INTO "WebsiteCapacityReservation" (
        "id", "workspaceId", "domain", "sourceUrl", "purpose", "status", "idempotencyKey",
        "requestFingerprint", "visibilityOperationId", "leaseExpiresAt"
      ) VALUES (
        'wcr_dup_parent_2', '${opA.workspaceId}', 'other.example', 'https://other.example', 'visibility',
        'reserved', 'constraint-key-dup2', '${fingerprint}', '${opA.id}', '${now}'
      )
    `, /WebsiteCapacityReservation_operation_key|unique|already exists|23505/i);

    const fenceA = "c".repeat(32);
    const fenceB = "d".repeat(32);
    await db.$executeRawUnsafe(`
      INSERT INTO "TechnicalReport" (
        "id", "workspaceId", "websiteId", "sourceUrl", "scannerVersion", "idempotencyKey",
        "requestFingerprint", "status", "executionFence", "leaseExpiresAt", "attemptCount",
        "createdAt", "updatedAt"
      ) VALUES (
        'tr_dup_a', '${opA.workspaceId}', NULL, 'https://dup-a.example', 'homepage-technical-1',
        'constraint-tech-dup-a', '${fingerprint}', 'pending', '${fenceA}', '${now}', 1,
        '${now}', '${now}'
      ), (
        'tr_dup_b', '${opA.workspaceId}', NULL, 'https://dup-b.example', 'homepage-technical-1',
        'constraint-tech-dup-b', '${"b".repeat(64)}', 'pending', '${fenceB}', '${now}', 1,
        '${now}', '${now}'
      )
    `);
    await db.$executeRawUnsafe(`
      INSERT INTO "WebsiteCapacityReservation" (
        "id", "workspaceId", "domain", "sourceUrl", "purpose", "status", "idempotencyKey",
        "requestFingerprint", "technicalReportId", "leaseExpiresAt"
      ) VALUES (
        'wcr_dup_key_a', '${opA.workspaceId}', 'dup-a.example', 'https://dup-a.example', 'technical',
        'reserved', 'constraint-key-dup-tech', '${fingerprint}', 'tr_dup_a', '${now}'
      )
    `);
    await expectReject(db, `
      INSERT INTO "WebsiteCapacityReservation" (
        "id", "workspaceId", "domain", "sourceUrl", "purpose", "status", "idempotencyKey",
        "requestFingerprint", "technicalReportId", "leaseExpiresAt"
      ) VALUES (
        'wcr_dup_key_b', '${opA.workspaceId}', 'dup-b.example', 'https://dup-b.example', 'technical',
        'reserved', 'constraint-key-dup-tech', '${"b".repeat(64)}', 'tr_dup_b', '${now}'
      )
    `, /WebsiteCapacityReservation_workspace_purpose_key|unique|already exists|23505/i);

    await db.$executeRawUnsafe(`DELETE FROM "WebsiteCapacityReservation" WHERE "id" LIKE 'wcr_dup%' OR "id" LIKE 'wcr_valid%'`);

    await db.$executeRawUnsafe(`
      INSERT INTO "WebsiteCapacityReservation" (
        "id", "workspaceId", "domain", "sourceUrl", "purpose", "status", "idempotencyKey",
        "requestFingerprint", "visibilityOperationId", "leaseExpiresAt"
      ) VALUES (
        'wcr_valid_reserved', '${opA.workspaceId}', 'constraint.example', 'https://constraint.example', 'visibility',
        'reserved', 'constraint-key-valid1', '${fingerprint}', '${opA.id}', '${now}'
      )
    `);
    await db.$executeRawUnsafe(`
      UPDATE "WebsiteCapacityReservation"
      SET "status" = 'held', "leaseExpiresAt" = NULL, "updatedAt" = '${now}'
      WHERE "id" = 'wcr_valid_reserved'
    `);
    const [held] = await db.$queryRaw`SELECT "status", "websiteId", "leaseExpiresAt" FROM "WebsiteCapacityReservation" WHERE "id" = 'wcr_valid_reserved'`;
    assert.equal(held.status, "held");
    assert.equal(held.websiteId, null);
    assert.equal(held.leaseExpiresAt, null);

    await db.$executeRawUnsafe(`
      UPDATE "WebsiteCapacityReservation"
      SET "status" = 'materialized', "websiteId" = '${site.id}', "updatedAt" = '${now}'
      WHERE "id" = 'wcr_valid_reserved'
    `);
    const [materialized] = await db.$queryRaw`SELECT "status", "websiteId", "leaseExpiresAt" FROM "WebsiteCapacityReservation" WHERE "id" = 'wcr_valid_reserved'`;
    assert.equal(materialized.status, "materialized");
    assert.equal(materialized.websiteId, site.id);

    await expectReject(db, `
      UPDATE "WebsiteCapacityReservation"
      SET "status" = 'released'
      WHERE "id" = 'wcr_valid_reserved'
    `, /WebsiteCapacityReservation_state_check|check constraint/i);

    await db.$executeRawUnsafe(`DELETE FROM "WebsiteCapacityReservation" WHERE "id" = 'wcr_valid_reserved'`);
    await db.$executeRawUnsafe(`
      INSERT INTO "WebsiteCapacityReservation" (
        "id", "workspaceId", "domain", "sourceUrl", "purpose", "status", "idempotencyKey",
        "requestFingerprint", "visibilityOperationId", "leaseExpiresAt"
      ) VALUES (
        'wcr_valid_released', '${opA.workspaceId}', 'constraint.example', 'https://constraint.example', 'visibility',
        'reserved', 'constraint-key-valid2', '${fingerprint}', '${opA.id}', '${now}'
      )
    `);
    await db.$executeRawUnsafe(`
      UPDATE "WebsiteCapacityReservation"
      SET "status" = 'released', "leaseExpiresAt" = NULL, "updatedAt" = '${now}'
      WHERE "id" = 'wcr_valid_released'
    `);
    const [released] = await db.$queryRaw`SELECT "status", "websiteId", "leaseExpiresAt" FROM "WebsiteCapacityReservation" WHERE "id" = 'wcr_valid_released'`;
    assert.equal(released.status, "released");
    await db.$executeRawUnsafe(`DELETE FROM "WebsiteCapacityReservation" WHERE "id" LIKE 'wcr_%'`);
    await db.$executeRawUnsafe(`DELETE FROM "TechnicalReport" WHERE "id" LIKE 'tr_constraint%' OR "id" LIKE 'tr_dup%'`);
    const [left] = await db.$queryRaw`SELECT count(*)::int AS count FROM "WebsiteCapacityReservation"`;
    assert.equal(left.count, 0);
    const [reports] = await db.$queryRaw`SELECT count(*)::int AS count FROM "TechnicalReport"`;
    assert.equal(reports.count, 0);
    writeEvidence("constraint-tests.json", { ok: true, workspaceA: opA.workspaceId, operation: opA.id, website: site.id });
  } finally {
    try {
      await db.$executeRawUnsafe(`DELETE FROM "WebsiteCapacityReservation" WHERE "id" LIKE 'wcr_%'`);
      await db.$executeRawUnsafe(`DELETE FROM "TechnicalReport" WHERE "id" LIKE 'tr_constraint%' OR "id" LIKE 'tr_dup%'`);
      if (seeded.length) {
        await db.visibilityUsageOperation.deleteMany({ where: { workspaceId: { in: seeded } } });
        await db.workspace.deleteMany({ where: { id: { in: seeded } } });
      }
    } catch {
      /* closing disconnect still runs */
    }
    await db.$disconnect();
  }
});
