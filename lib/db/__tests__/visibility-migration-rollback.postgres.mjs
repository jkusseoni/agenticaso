/**
 * Migration 23 rollback record.
 * Not part of npm test. Do not replay the applied migration against schema 23.
 *
 * Phase 4E.2B proved rollback on the isolated cluster before application:
 * - Prisma $executeRawUnsafe rejected the multi-statement script with 42601
 *   before any DDL, because it uses a prepared statement.
 * - One psql simple query containing the approved SQL followed by SELECT 1/0
 *   ended with division by zero. The five new columns were absent and
 *   _prisma_migrations stayed at 22 finished rows.
 * - A separate psql simple query, BEGIN plus the approved SQL plus
 *   RAISE EXCEPTION 'visibility_migration_rollback_probe' and no COMMIT,
 *   raised that probe and left the same 22-migration schema.
 * - A bounded probe of CREATE TABLE, ALTER TABLE, SELECT 1/0, and a later
 *   CREATE TABLE also left no probe tables.
 *
 * This harness now checks the applied result. It does not execute migration 23.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { approvedMigrationCount, assertApprovedDatabase, openApprovedPostgresClient } from "../../testing/rc1-postgres-entry.mjs";

const MIGRATION = "prisma/migrations/20261130153000_visibility_durable_settlement/migration.sql";
const APPROVED_SHA = "87c99739219335e8b01ef6c6e8a71d53e377989ba5022de1ddf86a4d08215c70";

test("applied migration 23 is intact and is not replayed", { skip: process.env.RC1_RUN_MIGRATION_ROLLBACK !== "1" }, async () => {
  const db = openApprovedPostgresClient();
  try {
    await assertApprovedDatabase(db, { expectedMigrations: approvedMigrationCount() });
    const script = readFileSync(MIGRATION);
    assert.equal(createHash("sha256").update(script).digest("hex"), APPROVED_SHA);
    const text = script.toString("utf8");
    assert.doesNotMatch(text, /^\s*BEGIN\s*;/im);
    assert.doesNotMatch(text, /^\s*COMMIT\s*;/im);
    const [applied] = await db.$queryRaw`
      SELECT checksum, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back
      FROM "_prisma_migrations"
      WHERE migration_name = '20261130153000_visibility_durable_settlement'
    `;
    assert.equal(applied.checksum, APPROVED_SHA);
    assert.equal(applied.finished, true);
    assert.equal(applied.rolled_back, false);
    const columns = await db.$queryRaw`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'VisibilityUsageOperation'
        AND column_name IN ('requestFingerprint', 'providerStartedAt', 'auditId', 'websiteId', 'billableAiTests')
    `;
    assert.equal(columns.length, 5);
    const [failed] = await db.$queryRaw`
      SELECT count(*)::int AS failed
      FROM "_prisma_migrations"
      WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL
    `;
    assert.equal(failed.failed, 0);
  } finally {
    await db.$disconnect();
  }
});
