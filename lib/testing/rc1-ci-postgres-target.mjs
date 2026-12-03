import path from "node:path";
import { PrismaClient } from "@prisma/client";
import {
  APPROVED_MIGRATION_COUNT,
  APPROVED_SCHEMA_VERSIONS,
  MIGRATION_23 as APPROVED_MIGRATION_23,
  MIGRATION_23_SHA_CRLF,
  assertApprovedStoredChecksum,
  readApprovedMigrationInventory,
} from "../db/migration-checksum.js";
import { schemaCatalogOptions, verifyProtectionCatalog } from "../db/migration-safety-gate.js";

export const CI_HOST = "127.0.0.1";
export const CI_PORT = 5432;
export const CI_DATABASE = "agenticaso_ci";
export const CI_ROLE = "ci";
export const CI_BOOTSTRAP_ROLE = "ci_bootstrap";
export const MIGRATION_23 = APPROVED_MIGRATION_23;
export const MIGRATION_23_SHA = MIGRATION_23_SHA_CRLF;

function fail(message) {
  const error = new Error(message);
  error.code = "RC1_CI_TARGET_REJECTED";
  throw error;
}

export function ciIdentityRequested(env = process.env) {
  const hasMarker = env.CI === "true" || env.GITHUB_ACTIONS === "true";
  const hasUrl = typeof env.RC1_CI_DATABASE_URL === "string" && env.RC1_CI_DATABASE_URL.length > 0;
  return hasMarker || hasUrl;
}

export function assertCiConfiguration(env = process.env) {
  if (env.CI !== "true" || env.GITHUB_ACTIONS !== "true") {
    fail("Missing CI identity markers.");
  }
  if (typeof env.RC1_CI_DATABASE_URL !== "string" || env.RC1_CI_DATABASE_URL.length === 0) {
    fail("Missing dedicated CI database URL.");
  }
  let url;
  try {
    url = new URL(env.RC1_CI_DATABASE_URL);
  } catch {
    fail("Rejected CI database URL.");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") fail("Rejected CI database protocol.");
  const host = url.hostname.toLowerCase();
  if (host !== CI_HOST || host.includes("neon") || host.endsWith(".neon.tech")) {
    fail("Rejected CI database host.");
  }
  if (Number(url.port) !== CI_PORT) fail("Rejected CI database port.");
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (database !== CI_DATABASE) fail("Rejected CI database name.");
  const username = decodeURIComponent(url.username);
  if (username !== CI_ROLE || username === CI_BOOTSTRAP_ROLE) fail("Rejected CI database role.");
  if (!url.password) fail("Rejected CI database credential.");
  const allowedParameters = new Set(["connection_limit"]);
  for (const key of url.searchParams.keys()) {
    if (!allowedParameters.has(key) || url.searchParams.getAll(key).length !== 1) fail("Rejected CI database parameter.");
  }
  if (url.searchParams.has("connection_limit") && url.searchParams.get("connection_limit") !== "1") {
    fail("Rejected CI database parameter.");
  }
  return url;
}

function privateServerAddress(value) {
  const addr = String(value || "");
  if (/^10(?:\.\d{1,3}){3}$/.test(addr)) return true;
  if (/^192\.168(?:\.\d{1,3}){2}$/.test(addr)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2}$/.test(addr)) return true;
  return false;
}

function allowedServerAddress(addr, env) {
  if (addr === "127.0.0.1" || addr === "::1") return true;
  const expected = env.RC1_CI_SERVICE_ADDR;
  return typeof expected === "string" && expected.length > 0 && expected === addr && privateServerAddress(addr);
}

export function readMigrationChecksums(root = path.resolve("prisma/migrations")) {
  try {
    const checksums = readApprovedMigrationInventory(root);
    if (!checksums.has(MIGRATION_23)) fail("Rejected migration 23 checksum.");
    return checksums;
  } catch (error) {
    fail(error?.message || "Rejected CI migration inventory.");
  }
}

export async function assertCiDatabase(db, {
  env = process.env,
  verifyCatalog = verifyProtectionCatalog,
  checksums = null,
  expectedMigrations = APPROVED_MIGRATION_COUNT,
} = {}) {
  assertCiConfiguration(env);
  const [identity] = await db.$queryRaw`
    SELECT current_database() AS database,
           current_user AS user_name,
           host(inet_server_addr()) AS addr,
           inet_server_port() AS port
  `;
  if (identity?.database !== CI_DATABASE || identity?.user_name !== CI_ROLE) {
    fail("Connected CI database identity does not match.");
  }
  if (!allowedServerAddress(identity.addr, env) || Number(identity.port) !== CI_PORT) {
    fail("Connected CI server address does not match.");
  }
  const [role] = await db.$queryRaw`
    SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin,
           (SELECT count(*)::int FROM pg_auth_members WHERE member = pg_roles.oid) AS memberships
    FROM pg_roles
    WHERE rolname = current_user
  `;
  if (!role?.rolcanlogin || role.rolsuper || role.rolcreatedb || role.rolcreaterole || role.rolreplication || role.rolbypassrls) {
    fail("CI application role privileges do not match the approved role.");
  }
  if (Number(role.memberships) !== 0) fail("CI application role has privileged memberships.");
  const [owner] = await db.$queryRaw`
    SELECT pg_catalog.pg_get_userbyid(datdba) AS owner
    FROM pg_database
    WHERE datname = current_database()
  `;
  if (!owner?.owner || owner.owner === CI_ROLE) fail("CI application role must not own the database.");
  const [tables] = await db.$queryRaw`
    SELECT count(*)::int AS owned
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND pg_catalog.pg_get_userbyid(c.relowner) = current_user
      AND c.relname IN (
        'MonitoringRecoveryReview', 'VisibilityUsageOperation', 'VisibilityRecoveryGrantAudit',
        'Monitoring', 'MonitoringExecution', 'TechnicalReport', 'WebsiteCapacityReservation'
      )
  `;
  if (Number(tables?.owned) !== 0) fail("CI application role owns a protected table.");
  const [triggerPrivilege] = await db.$queryRaw`
    SELECT has_table_privilege(current_user, 'public."MonitoringRecoveryReview"', 'TRIGGER') AS allowed
  `;
  if (triggerPrivilege?.allowed === true) fail("CI application role can disable triggers.");
  const [migrations] = await db.$queryRaw`
    SELECT count(*)::int AS finished
    FROM "_prisma_migrations"
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL AND applied_steps_count = 1
  `;
  if (!APPROVED_SCHEMA_VERSIONS.includes(expectedMigrations)) fail("Rejected CI migration expectation.");
  if (Number(migrations?.finished) !== expectedMigrations) fail(`CI database does not have the expected ${expectedMigrations} applied migrations.`);
  const expected = checksums || readMigrationChecksums();
  const rows = await db.$queryRaw`
    SELECT migration_name, checksum
    FROM "_prisma_migrations"
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL AND applied_steps_count = 1
  `;
  if (checksums) {
    if (rows.length !== expected.size) fail("CI migration checksum inventory does not match.");
  } else if (rows.length !== expectedMigrations) {
    fail("CI migration checksum inventory does not match.");
  }
  for (const row of rows) {
    if (checksums) {
      if (expected.get(row.migration_name) !== row.checksum) fail("CI migration checksum mismatch.");
      continue;
    }
    try {
      assertApprovedStoredChecksum(row.migration_name, row.checksum);
    } catch {
      fail("CI migration checksum mismatch.");
    }
  }
  await verifyCatalog(db, schemaCatalogOptions(expectedMigrations));
  return {
    database: identity.database,
    user: identity.user_name,
    host: identity.addr,
    port: Number(identity.port),
    migrations: Number(migrations.finished),
  };
}

export function openCiClient(env = process.env) {
  const url = assertCiConfiguration(env);
  return new PrismaClient({ datasources: { db: { url: url.toString() } } });
}
