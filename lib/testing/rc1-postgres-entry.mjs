import { APPROVED_MIGRATION_COUNT, SCHEMA_25_MIGRATION_COUNT } from "../db/migration-checksum.js";
import { assertRc1Database, installRc1Env, openRc1Client, rc1DatabaseUrl } from "./rc1-postgres-target.mjs";

export { backendPid, disconnectAll, serial, waitForBlocked } from "./rc1-postgres-target.mjs";
import {
  CI_DATABASE,
  CI_PORT,
  assertCiConfiguration,
  assertCiDatabase,
  ciIdentityRequested,
  openCiClient,
} from "./rc1-ci-postgres-target.mjs";

export function postgresTargetMode(env = process.env) {
  return ciIdentityRequested(env) ? "ci" : "local";
}

export function approvedDatabaseName(env = process.env) {
  return postgresTargetMode(env) === "ci" ? CI_DATABASE : rc1DatabaseUrl().pathname.slice(1);
}

export function approvedPort(env = process.env) {
  return postgresTargetMode(env) === "ci" ? CI_PORT : Number(rc1DatabaseUrl().port);
}

export function approvedMigrationCount(env = process.env) {
  return postgresTargetMode(env) === "ci" ? APPROVED_MIGRATION_COUNT : SCHEMA_25_MIGRATION_COUNT;
}

export function installApprovedPostgresEnv(env = process.env) {
  if (postgresTargetMode(env) === "ci") {
    assertCiConfiguration(env);
    if (env.AI_PROVIDER_EXECUTION === "enabled" && env.RC1_FAKE_PROVIDER_ONLY !== "1") {
      throw new Error("AI provider execution is enabled outside a guarded fake-provider test.");
    }
    return;
  }
  return installRc1Env();
}

export function openApprovedPostgresClient(env = process.env) {
  if (postgresTargetMode(env) === "ci") return openCiClient(env);
  return openRc1Client();
}

export async function assertApprovedDatabase(db, options = {}) {
  if (postgresTargetMode(options.env || process.env) === "ci") return assertCiDatabase(db, options);
  return assertRc1Database(db, options);
}
