import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  MIGRATION_25,
  MIGRATION_25_SHA_CRLF,
  MIGRATION_25_SHA_LF,
  assertApprovedMigrationBytes,
  assertApprovedStoredChecksum,
  hashMigrationBytes,
  isApprovedStoredChecksum,
  readApprovedMigrationInventory,
} from "../migration-checksum.js";
import { reviewMigrationSql } from "../migration-safety-gate.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));

function gitMigrationBytes(name) {
  try {
    return execFileSync("git", ["show", `HEAD:prisma/migrations/${name}/migration.sql`], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    const text = readFileSync(path.join(repoRoot, "prisma/migrations", name, "migration.sql"), "utf8");
    const lf = text.replaceAll("\r\n", "\n");
    assert.equal(lf.includes("\r"), false);
    return Buffer.from(lf, "utf8");
  }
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

test("approved LF and CRLF representations of migrations 23, 24, and 25 pass", () => {
  const lf23 = gitMigrationBytes(MIGRATION_23);
  const crlf23 = crlfFromLf(lf23);
  const lf24 = gitMigrationBytes(MIGRATION_24);
  const crlf24 = crlfFromLf(lf24);
  const lf25 = gitMigrationBytes(MIGRATION_25);
  const crlf25 = crlfFromLf(lf25);
  assert.equal(hashMigrationBytes(lf23), MIGRATION_23_SHA_LF);
  assert.equal(hashMigrationBytes(crlf23), MIGRATION_23_SHA_CRLF);
  assert.equal(hashMigrationBytes(lf24), MIGRATION_24_SHA_LF);
  assert.equal(hashMigrationBytes(crlf24), MIGRATION_24_SHA_CRLF);
  assert.equal(hashMigrationBytes(lf25), MIGRATION_25_SHA_LF);
  assert.equal(hashMigrationBytes(crlf25), MIGRATION_25_SHA_CRLF);
  assert.equal(assertApprovedMigrationBytes(MIGRATION_23, lf23).lineEnding, "lf");
  assert.equal(assertApprovedMigrationBytes(MIGRATION_23, crlf23).lineEnding, "crlf");
  assert.equal(assertApprovedMigrationBytes(MIGRATION_24, lf24).lineEnding, "lf");
  assert.equal(assertApprovedMigrationBytes(MIGRATION_24, crlf24).lineEnding, "crlf");
  assert.equal(assertApprovedMigrationBytes(MIGRATION_25, lf25).lineEnding, "lf");
  assert.equal(assertApprovedMigrationBytes(MIGRATION_25, crlf25).lineEnding, "crlf");
});

test("committed Git blobs match the approved LF catalog", () => {
  for (const name of APPROVED_MIGRATION_NAMES) {
    const blob = execFileSync("git", ["show", `HEAD:prisma/migrations/${name}/migration.sql`], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(blob.toString("utf8").includes("\r"), false);
    assert.equal(hashMigrationBytes(blob), APPROVED_MIGRATION_CHECKSUMS[name].lf);
  }
});

test("the working-tree inventory is an approved 25-file checkout", () => {
  const files = readApprovedMigrationInventory(path.join(repoRoot, "prisma/migrations"));
  assert.equal(files.size, APPROVED_MIGRATION_COUNT);
  const digest23 = files.get(MIGRATION_23);
  const digest24 = files.get(MIGRATION_24);
  const digest25 = files.get(MIGRATION_25);
  assert.ok(digest23 === MIGRATION_23_SHA_LF || digest23 === MIGRATION_23_SHA_CRLF);
  assert.ok(digest24 === MIGRATION_24_SHA_LF || digest24 === MIGRATION_24_SHA_CRLF);
  assert.ok(digest25 === MIGRATION_25_SHA_LF || digest25 === MIGRATION_25_SHA_CRLF);
  for (const [name, digest] of files) {
    const entry = APPROVED_MIGRATION_CHECKSUMS[name];
    assert.ok(digest === entry.lf || digest === entry.crlf);
  }
});

test("Linux-style LF checkout bytes pass from a temporary inventory outside the repository", () => {
  withTempInventory(() => {}, (root) => {
    const files = readApprovedMigrationInventory(root);
    assert.equal(files.size, APPROVED_MIGRATION_COUNT);
    assert.equal(files.get(MIGRATION_23), MIGRATION_23_SHA_LF);
    assert.equal(files.get(MIGRATION_24), MIGRATION_24_SHA_LF);
    assert.equal(files.get(MIGRATION_25), MIGRATION_25_SHA_LF);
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
  assert.equal(isApprovedStoredChecksum(MIGRATION_25, MIGRATION_25_SHA_LF), true);
  assert.equal(isApprovedStoredChecksum(MIGRATION_25, MIGRATION_25_SHA_CRLF), true);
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

test("unauthorized working-tree content is still rejected", () => {
  withTempInventory((root) => {
    const file = path.join(root, MIGRATION_23, "migration.sql");
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("\n-- unauthorized\n")]));
  }, (root) => {
    assert.throws(() => readApprovedMigrationInventory(root), /Rejected migration checksum/);
  });
  const forged = Buffer.from("SELECT 1;\n", "utf8");
  assert.notEqual(hashMigrationBytes(forged), MIGRATION_23_SHA_LF);
  assert.notEqual(hashMigrationBytes(forged), MIGRATION_23_SHA_CRLF);
  assert.throws(() => assertApprovedMigrationBytes(MIGRATION_23, forged), /Rejected migration checksum/);
  assert.equal(isApprovedStoredChecksum(MIGRATION_23, hashMigrationBytes(forged)), false);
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

const MIGRATION_26_NAME = "20261217120000_monitoring_recovery_review_workspace_key";
const MIGRATION_26_SHA_LF = "0a8b3e273f2c853ad0c9b6b48664bdae4071113a998471ef48c149b4ac9d5c1c";
const MIGRATION_26_SHA_CRLF = "697df883b5371ed93f462c436ab70505caf2da1a270d164c4a6df708591300c7";

test("G4: the 26th migration is in the approved inventory at its SHA256", () => {
  const files = readApprovedMigrationInventory(path.join(repoRoot, "prisma/migrations"));
  assert.equal(files.size, 26);
  const digest = files.get(MIGRATION_26_NAME);
  assert.ok(digest === MIGRATION_26_SHA_LF || digest === MIGRATION_26_SHA_CRLF);
  assert.equal(isApprovedStoredChecksum(MIGRATION_26_NAME, MIGRATION_26_SHA_LF), true);
  assert.equal(isApprovedStoredChecksum(MIGRATION_26_NAME, MIGRATION_26_SHA_CRLF), true);
  const lf = gitMigrationBytes(MIGRATION_26_NAME);
  assert.equal(hashMigrationBytes(lf), MIGRATION_26_SHA_LF);
  assert.equal(hashMigrationBytes(crlfFromLf(lf)), MIGRATION_26_SHA_CRLF);
  assert.equal(APPROVED_MIGRATION_COUNT, 26);
  assert.equal(APPROVED_MIGRATION_CHECKSUMS[MIGRATION_26_NAME].lf, MIGRATION_26_SHA_LF);
  assert.equal(APPROVED_MIGRATION_CHECKSUMS[MIGRATION_26_NAME].crlf, MIGRATION_26_SHA_CRLF);
});

test("existing migration safety protections remain enforced", () => {
  const lf = gitMigrationBytes(MIGRATION_23).toString("utf8");
  assert.deepEqual(reviewMigrationSql(lf), []);
  assert.deepEqual(reviewMigrationSql(gitMigrationBytes(MIGRATION_25).toString("utf8")), []);
  assert.notEqual(reviewMigrationSql('DROP CONSTRAINT "MonitoringRecoveryReview_execution_owner_fkey";').length, 0);
  assert.notEqual(reviewMigrationSql('DROP INDEX "VisibilityUsageOperation_one_unresolved_workspace";').length, 0);
  assert.notEqual(reviewMigrationSql('DROP INDEX "WebsiteCapacityReservation_report_key";').length, 0);
  assert.notEqual(reviewMigrationSql('ALTER TABLE "Monitoring" RENAME CONSTRAINT "Monitoring_currentExecution_same_monitor_fkey" TO "x";').length, 0);
});
