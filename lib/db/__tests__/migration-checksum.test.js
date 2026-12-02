import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  APPROVED_MIGRATION_CHECKSUMS,
  APPROVED_MIGRATION_COUNT,
  APPROVED_MIGRATION_NAMES,
  MIGRATION_23,
  MIGRATION_23_SHA_CRLF,
  MIGRATION_23_SHA_LF,
  MIGRATION_24,
  MIGRATION_24_SHA_CRLF,
  MIGRATION_24_SHA_LF,
  assertApprovedMigrationBytes,
  assertApprovedStoredChecksum,
  hashMigrationBytes,
  isApprovedStoredChecksum,
  readApprovedMigrationInventory,
} from "../migration-checksum.js";
import { reviewMigrationSql } from "../migration-safety-gate.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));

function gitMigrationBytes(name) {
  return execFileSync("git", ["show", `HEAD:prisma/migrations/${name}/migration.sql`], { cwd: repoRoot });
}

function crlfFromLf(bytes) {
  const text = bytes.toString("utf8");
  assert.equal(text.includes("\r"), false);
  return Buffer.from(text.replaceAll("\n", "\r\n"), "utf8");
}

function withTempInventory(mutate, fn) {
  const root = mkdtempSync(path.join(os.tmpdir(), "rc1-migration-checksum-"));
  try {
    for (const name of APPROVED_MIGRATION_NAMES) {
      mkdirSync(path.join(root, name));
      writeFileSync(path.join(root, name, "migration.sql"), gitMigrationBytes(name));
    }
    mutate(root);
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("approved LF and CRLF representations of migrations 23 and 24 pass", () => {
  const lf23 = gitMigrationBytes(MIGRATION_23);
  const crlf23 = crlfFromLf(lf23);
  const lf24 = gitMigrationBytes(MIGRATION_24);
  const crlf24 = crlfFromLf(lf24);
  assert.equal(hashMigrationBytes(lf23), MIGRATION_23_SHA_LF);
  assert.equal(hashMigrationBytes(crlf23), MIGRATION_23_SHA_CRLF);
  assert.equal(hashMigrationBytes(lf24), MIGRATION_24_SHA_LF);
  assert.equal(hashMigrationBytes(crlf24), MIGRATION_24_SHA_CRLF);
  assert.equal(assertApprovedMigrationBytes(MIGRATION_23, lf23).lineEnding, "lf");
  assert.equal(assertApprovedMigrationBytes(MIGRATION_23, crlf23).lineEnding, "crlf");
  assert.equal(assertApprovedMigrationBytes(MIGRATION_24, lf24).lineEnding, "lf");
  assert.equal(assertApprovedMigrationBytes(MIGRATION_24, crlf24).lineEnding, "crlf");
});

test("the working-tree inventory is an approved 24-file CRLF checkout of HEAD", () => {
  const files = readApprovedMigrationInventory(path.join(repoRoot, "prisma/migrations"));
  assert.equal(files.size, APPROVED_MIGRATION_COUNT);
  assert.equal(files.get(MIGRATION_23), MIGRATION_23_SHA_CRLF);
  assert.equal(files.get(MIGRATION_24), MIGRATION_24_SHA_CRLF);
  for (const [name, digest] of files) {
    assert.equal(digest, APPROVED_MIGRATION_CHECKSUMS[name].crlf);
  }
});

test("Linux-style LF checkout bytes pass from a temporary inventory outside the repository", () => {
  withTempInventory(() => {}, (root) => {
    const files = readApprovedMigrationInventory(root);
    assert.equal(files.size, 24);
    assert.equal(files.get(MIGRATION_23), MIGRATION_23_SHA_LF);
    assert.equal(files.get(MIGRATION_24), MIGRATION_24_SHA_LF);
    for (const [name, digest] of files) {
      assert.equal(digest, APPROVED_MIGRATION_CHECKSUMS[name].lf);
    }
  });
});

test("equivalent approved stored checksums are accepted and unknown checksums fail", () => {
  assert.equal(isApprovedStoredChecksum(MIGRATION_23, MIGRATION_23_SHA_LF), true);
  assert.equal(isApprovedStoredChecksum(MIGRATION_23, MIGRATION_23_SHA_CRLF), true);
  assert.equal(isApprovedStoredChecksum(MIGRATION_24, MIGRATION_24_SHA_LF), true);
  assert.equal(isApprovedStoredChecksum(MIGRATION_24, MIGRATION_24_SHA_CRLF), true);
  assert.doesNotThrow(() => assertApprovedStoredChecksum(MIGRATION_23, MIGRATION_23_SHA_LF));
  assert.doesNotThrow(() => assertApprovedStoredChecksum(MIGRATION_23, MIGRATION_23_SHA_CRLF));
  assert.equal(isApprovedStoredChecksum(MIGRATION_23, "0".repeat(64)), false);
  assert.equal(isApprovedStoredChecksum("unknown_migration", MIGRATION_23_SHA_CRLF), false);
  assert.throws(() => assertApprovedStoredChecksum(MIGRATION_23, "0".repeat(64)), /stored migration checksum/);
  assert.throws(() => assertApprovedStoredChecksum("unknown_migration", MIGRATION_23_SHA_CRLF), /Unknown migration|stored migration checksum/);
});

test("changed SQL, extra whitespace, and mixed line endings fail closed", () => {
  const lf = gitMigrationBytes(MIGRATION_23);
  const altered = Buffer.from(`${lf.toString("utf8")}\nSELECT 1;\n`, "utf8");
  const spaced = Buffer.from(lf.toString("utf8").replace("LOCK TABLE", "LOCK  TABLE"), "utf8");
  const mixed = Buffer.from(lf.toString("utf8").replace("\n", "\r\n"), "utf8");
  assert.throws(() => assertApprovedMigrationBytes(MIGRATION_23, altered), /Rejected migration checksum/);
  assert.throws(() => assertApprovedMigrationBytes(MIGRATION_23, spaced), /Rejected migration checksum/);
  assert.throws(() => assertApprovedMigrationBytes(MIGRATION_23, mixed), /Rejected migration checksum/);
  assert.notEqual(hashMigrationBytes(altered), MIGRATION_23_SHA_LF);
  assert.notEqual(hashMigrationBytes(altered), MIGRATION_23_SHA_CRLF);
});

test("a file cannot approve itself by hashing its own modified bytes", () => {
  const forged = Buffer.from("DROP CONSTRAINT \"MonitoringRecoveryReview_execution_owner_fkey\";\n", "utf8");
  const selfHash = hashMigrationBytes(forged);
  assert.equal(isApprovedStoredChecksum(MIGRATION_23, selfHash), false);
  assert.throws(() => assertApprovedMigrationBytes(MIGRATION_23, forged), /Rejected migration checksum/);
});

test("missing or unexpected migration files fail closed", () => {
  withTempInventory((root) => {
    rmSync(path.join(root, MIGRATION_24), { recursive: true, force: true });
  }, (root) => {
    assert.throws(() => readApprovedMigrationInventory(root), /inventory/);
  });
  withTempInventory((root) => {
    mkdirSync(path.join(root, "20261202120000_unexpected"));
    writeFileSync(path.join(root, "20261202120000_unexpected", "migration.sql"), "SELECT 1;\n");
  }, (root) => {
    assert.throws(() => readApprovedMigrationInventory(root), /inventory|unexpected/);
  });
});

test("existing migration safety protections remain enforced", () => {
  const lf = gitMigrationBytes(MIGRATION_23).toString("utf8");
  assert.deepEqual(reviewMigrationSql(lf), []);
  assert.notEqual(reviewMigrationSql('DROP CONSTRAINT "MonitoringRecoveryReview_execution_owner_fkey";').length, 0);
  assert.notEqual(reviewMigrationSql('DROP INDEX "VisibilityUsageOperation_one_unresolved_workspace";').length, 0);
  assert.notEqual(reviewMigrationSql('ALTER TABLE "Monitoring" RENAME CONSTRAINT "Monitoring_currentExecution_same_monitor_fkey" TO "x";').length, 0);
});
