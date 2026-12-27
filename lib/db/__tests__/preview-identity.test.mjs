import test from "node:test";
import assert from "node:assert/strict";
import { previewTarget, verifyPreview } from "../preview-identity.mjs";

const host = "ep-example.us-east-2.aws.neon.tech";
const role = "agenticaso_staging_app";
const env = {
  VERCEL_ENV: "preview",
  EXPECTED_STAGING_DB_HOST: host,
  EXPECTED_STAGING_MIGRATION_ROLE: "migration",
  DATABASE_URL: "postgresql://" + role + ":dummy@" + host.replace(".", "-pooler.") + "/agenticaso_staging?sslmode=require",
  DIRECT_URL: "postgresql://migration:dummy@" + host + "/agenticaso_staging?sslmode=require",
};

test("preview validates both targets before opening a connection", () => {
  assert.equal(previewTarget(env).migrationRole, "migration");
  for (const diff of [
    { VERCEL_ENV: "production" }, { VERCEL_ENV: undefined },
    { EXPECTED_STAGING_DB_HOST: "ep-other.us-east-2.aws.neon.tech" },
    { EXPECTED_STAGING_MIGRATION_ROLE: undefined },
    { DIRECT_URL: env.DATABASE_URL },
    { DATABASE_URL: env.DATABASE_URL.replace(role, "neondb_owner") },
    { DIRECT_URL: env.DIRECT_URL.replace("agenticaso_staging", "neondb") },
    { DATABASE_URL: env.DATABASE_URL.replace("require", "disable") },
    { DATABASE_URL: env.DATABASE_URL + "&host=other" },
    { DIRECT_URL: env.DIRECT_URL + "&sslmode=disable" },
    { DATABASE_URL: env.DATABASE_URL + "&options=other" },
  ]) assert.throws(() => previewTarget({ ...env, ...diff }), error => !error.message.includes("dummy"));
});

const row = { db: "agenticaso_staging", login: role, effective: role, read_only: "on",
  restricted: true, no_memberships: true, no_create: true, no_owned_relations: true, scan_rate_access: true, migration_login: true };

function verify(rows) {
  let readOnly = false;
  return verifyPreview({ $transaction: fn => fn({
    $executeRaw: ([sql]) => { assert.equal(sql, "SET TRANSACTION READ ONLY"); readOnly = true; },
    $queryRaw: (sql, param) => {
      assert.ok(readOnly);
      assert.match(sql[0], /pg_auth_members/);
      assert.match(sql[0], /has_column_privilege.*RequestRateBucket/);
      assert.equal(param, "migration");
      return rows;
    },
  }) }, "migration");
}

test("role check requires exactly one matching read-only runtime identity", async () => {
  await verify([row]);
  for (const rows of [[], [row, row], ...["login", "effective", "db", "read_only"].map(k => [{ ...row, [k]: "other" }])])
    await assert.rejects(verify(rows), /identity/);
});

test("false and missing privilege evidence both block verification", async () => {
  for (const key of Object.keys(row).filter(k => row[k] === true)) {
    for (const value of [false, null, undefined]) await assert.rejects(verify([{ ...row, [key]: value }]), /role check/);
  }
});

test("a restricted login with no rate-limit grants cannot pass the preview check", async () => {
  await assert.rejects(verify([{ ...row, scan_rate_access: false }]), /scan_rate_access/);
});
