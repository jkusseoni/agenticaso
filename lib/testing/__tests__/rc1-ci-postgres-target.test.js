import assert from "node:assert/strict";
import test from "node:test";
import { assertRc1Url, rc1DatabaseUrl } from "../rc1-postgres-target.mjs";
import { MIGRATION_26, MIGRATION_26_SHA, isApprovedStoredChecksum } from "../../db/migration-checksum.js";
import {
  CI_DATABASE,
  CI_PORT,
  CI_ROLE,
  MIGRATION_23,
  MIGRATION_23_SHA,
  assertCiConfiguration,
  assertCiDatabase,
  openCiClient,
  readMigrationChecksums,
} from "../rc1-ci-postgres-target.mjs";
import { approvedDatabaseName, approvedDatabaseUrl, approvedPort, approvedUser, assertApprovedTargetUrl, postgresTargetMode } from "../rc1-postgres-entry.mjs";

const localEnv = { CI: undefined, GITHUB_ACTIONS: undefined, RC1_CI_DATABASE_URL: undefined };
const ciUrl = `postgresql://${CI_ROLE}:ci_app_only@127.0.0.1:${CI_PORT}/${CI_DATABASE}`;
const ciEnv = { CI: "true", GITHUB_ACTIONS: "true", RC1_CI_DATABASE_URL: ciUrl, DATABASE_URL: "postgresql://prod:secret@ep-example.neon.tech/neondb", DIRECT_URL: "postgresql://prod:secret@ep-example.neon.tech/neondb" };

function checksums() {
  return new Map([[MIGRATION_23, MIGRATION_23_SHA], [MIGRATION_26, MIGRATION_26_SHA], ["other", "abc"]]);
}

function dbFor(overrides = {}) {
  const state = {
    database: CI_DATABASE,
    user_name: CI_ROLE,
    addr: "127.0.0.1",
    port: CI_PORT,
    rolsuper: false,
    rolcreatedb: false,
    rolcreaterole: false,
    rolreplication: false,
    rolbypassrls: false,
    rolcanlogin: true,
    memberships: 0,
    owner: "ci_bootstrap",
    finished: 26,
    owned: 0,
    triggerAllowed: false,
    rows: [...checksums()].map(([migration_name, checksum]) => ({ migration_name, checksum })),
    ...overrides,
  };
  return {
    async $queryRaw(strings) {
      const sql = strings.join(" ");
      if (sql.includes("has_table_privilege")) return [{ allowed: state.triggerAllowed }];
      if (sql.includes("pg_class")) return [{ owned: state.owned }];
      if (sql.includes("pg_get_userbyid")) return [{ owner: state.owner }];
      if (sql.includes("pg_roles")) return [state];
      if (sql.includes("current_database")) return [{ database: state.database, user_name: state.user_name, addr: state.addr, port: state.port }];
      if (sql.includes("AS finished")) return [{ finished: state.finished }];
      if (sql.includes("migration_name")) return state.rows;
      throw new Error("unexpected query");
    },
  };
}

test("migration files keep the approved migration 23 and 26 checksums in a 26-file inventory", () => {
  const files = readMigrationChecksums();
  assert.equal(files.size, 26);
  assert.equal(isApprovedStoredChecksum(MIGRATION_23, files.get(MIGRATION_23)), true);
  assert.equal(isApprovedStoredChecksum(MIGRATION_26, files.get(MIGRATION_26)), true);
  assert.equal(isApprovedStoredChecksum(MIGRATION_26, MIGRATION_26_SHA), true);
});

test("the local target accepts only the isolated verification database", () => {
  assert.doesNotThrow(() => assertRc1Url(rc1DatabaseUrl().toString()));
  assert.throws(() => assertRc1Url(ciUrl), /Rejected database/);
  assert.equal(postgresTargetMode(localEnv), "local");
  assert.equal(approvedDatabaseName(localEnv), "agenticaso_rc1_verification");
  assert.equal(approvedPort(localEnv), 55432);
  assert.equal(approvedUser(localEnv), "agenticaso_test_admin");
});

test("approved URL and user follow the environment-specific target contract", () => {
  assert.equal(approvedUser(ciEnv), CI_ROLE);
  assert.equal(approvedDatabaseUrl(localEnv).port, "55432");
  assert.equal(approvedDatabaseUrl(ciEnv).port, String(CI_PORT));
  assert.equal(approvedDatabaseUrl(ciEnv).hostname, "127.0.0.1");
  assert.doesNotThrow(() => assertApprovedTargetUrl(rc1DatabaseUrl().toString(), localEnv));
  assert.doesNotThrow(() => assertApprovedTargetUrl(ciUrl, ciEnv));
  assert.throws(() => assertApprovedTargetUrl(ciUrl, localEnv), /Rejected database/);
  assert.throws(() => assertApprovedTargetUrl(rc1DatabaseUrl().toString(), ciEnv), /Rejected CI database/);
  assert.throws(() => assertApprovedTargetUrl("", ciEnv), /Rejected approved database URL/);
  assert.throws(() => assertApprovedTargetUrl("postgresql://prod:secret@ep-example.neon.tech/neondb", localEnv), /Rejected database/);
  assert.throws(() => assertApprovedTargetUrl("postgresql://prod:secret@ep-example.neon.tech/neondb", ciEnv), /Rejected CI database/);
});

test("a valid CI target configuration is separate from the local target", async () => {
  assert.doesNotThrow(() => assertCiConfiguration(ciEnv));
  const identity = await assertCiDatabase(dbFor(), {
    env: ciEnv,
    checksums: checksums(),
    verifyCatalog: async () => ({ ok: true }),
  });
  assert.equal(identity.database, CI_DATABASE);
  assert.equal(identity.user, CI_ROLE);
  assert.equal(identity.migrations, 26);
  assert.equal(postgresTargetMode(ciEnv), "ci");
  assert.notEqual(approvedPort(ciEnv), approvedPort(localEnv));
});

test("CI target markers and the dedicated URL are mandatory", () => {
  assert.throws(() => assertCiConfiguration({ ...ciEnv, RC1_CI_DATABASE_URL: "" }), /Missing dedicated CI database URL/);
  assert.throws(() => assertCiConfiguration({ ...ciEnv, CI: undefined }), /Missing CI identity markers/);
  assert.throws(() => assertCiConfiguration({ ...ciEnv, GITHUB_ACTIONS: undefined }), /Missing CI identity markers/);
  assert.throws(() => openCiClient({ CI: "true", GITHUB_ACTIONS: "true", DATABASE_URL: ciEnv.DATABASE_URL }), /Missing dedicated CI database URL/);
});

test("CI target rejects the wrong database, host, port, and role", () => {
  assert.throws(() => assertCiConfiguration({ ...ciEnv, RC1_CI_DATABASE_URL: ciUrl.replace(CI_DATABASE, "postgres") }), /Rejected CI database name/);
  assert.throws(() => assertCiConfiguration({ ...ciEnv, RC1_CI_DATABASE_URL: "postgresql://ci:ci_app_only@ep-example.neon.tech:5432/agenticaso_ci" }), /Rejected CI database host/);
  assert.throws(() => assertCiConfiguration({ ...ciEnv, RC1_CI_DATABASE_URL: ciUrl.replace(`:${CI_PORT}`, ":55432") }), /Rejected CI database port/);
  assert.throws(() => assertCiConfiguration({ ...ciEnv, RC1_CI_DATABASE_URL: ciUrl.replace(`${CI_ROLE}:`, "ci_bootstrap:") }), /Rejected CI database role/);
  assert.throws(() => assertCiConfiguration({ ...ciEnv, RC1_CI_DATABASE_URL: `${ciUrl}?schema=public` }), /parameter/);
  assert.throws(() => assertCiConfiguration({ ...ciEnv, RC1_CI_DATABASE_URL: `${ciUrl}?options=-csearch_path%3Dpublic` }), /parameter/);
});

test("CI target rejects a privileged role, bad inventory, checksums, catalog, and public addresses", async () => {
  const options = { env: ciEnv, checksums: checksums(), verifyCatalog: async () => ({ ok: true }) };
  await assert.rejects(assertCiDatabase(dbFor({ rolsuper: true }), options), /privileges/);
  await assert.rejects(assertCiDatabase(dbFor({ finished: 22 }), options), /26 applied migrations/);
  await assert.rejects(assertCiDatabase(dbFor({ rows: [{ migration_name: MIGRATION_23, checksum: "0".repeat(64) }, { migration_name: "other", checksum: "abc" }] }), options), /checksum/);
  await assert.rejects(assertCiDatabase(dbFor(), { ...options, verifyCatalog: async () => { throw new Error("catalog trigger missing"); } }), /catalog trigger/);
  await assert.rejects(assertCiDatabase(dbFor({ addr: "8.8.8.8" }), options), /server address/);
  await assert.rejects(assertCiDatabase(dbFor({ addr: "8.8.8.8" }), { ...options, env: { ...ciEnv, RC1_CI_SERVICE_ADDR: "8.8.8.8" } }), /server address/);
  await assert.rejects(assertCiDatabase(dbFor({ addr: "10.1.2.3" }), options), /server address/);
  const pinned = await assertCiDatabase(dbFor({ addr: "10.1.2.3" }), {
    ...options,
    env: { ...ciEnv, RC1_CI_SERVICE_ADDR: "10.1.2.3" },
  });
  assert.equal(pinned.host, "10.1.2.3");
  await assert.rejects(assertCiDatabase(dbFor({ owned: 1 }), options), /protected table/);
  await assert.rejects(assertCiDatabase(dbFor({ triggerAllowed: true }), options), /disable triggers/);
  const baseline = await assertCiDatabase(dbFor({ finished: 23, rows: [...checksums()].map(([migration_name, checksum]) => ({ migration_name, checksum })) }), {
    ...options,
    expectedMigrations: 23,
  });
  assert.equal(baseline.migrations, 23);
  const schema25 = await assertCiDatabase(dbFor({ finished: 25 }), { ...options, expectedMigrations: 25 });
  assert.equal(schema25.migrations, 25);
  await assert.rejects(assertCiDatabase(dbFor({ finished: 24 }), { ...options, expectedMigrations: 25 }), /25 applied migrations/);
  await assert.rejects(assertCiDatabase(dbFor(), { ...options, expectedMigrations: 26 }), /Rejected CI migration expectation/);
});
