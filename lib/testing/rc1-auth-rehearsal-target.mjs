import { PrismaClient } from "@prisma/client";
import { APPROVED_MIGRATION_COUNT, APPROVED_SCHEMA_VERSIONS } from "../db/migration-checksum.js";

const HOST = "127.0.0.1";
const PORT = 55434;
const DATABASE = "rc1_d32_auth";
const OWNER = "rc1_d32_owner";
const RUNTIME = "rc1_d32_app";
const BOOTSTRAP = "rc1_d32_bootstrap";
const FORBIDDEN_PORTS = new Set([5432, 5433, 55432, 55433]);
const FORBIDDEN_DATABASES = new Set([
  "agenticaso_rc1_verification",
  "agenticaso_staging",
  "agenticaso_integration_test",
  "agenticaso_budget_migration_test",
  "neondb",
]);

export function authRehearsalHost() {
  return HOST;
}

export function authRehearsalPort() {
  return PORT;
}

export function authRehearsalDatabase() {
  return DATABASE;
}

export function authRehearsalOwner() {
  return OWNER;
}

export function authRehearsalRuntime() {
  return RUNTIME;
}

export function authRehearsalBootstrap() {
  return BOOTSTRAP;
}

export function authRehearsalDatabaseUrl({ user = OWNER } = {}) {
  if (user !== OWNER && user !== RUNTIME) {
    throw new Error("Rejected auth-rehearsal database user.");
  }
  const url = new URL(`postgresql://${HOST}:${PORT}/${DATABASE}`);
  url.username = user;
  url.searchParams.set("connection_limit", "1");
  return url;
}

export function assertAuthRehearsalUrl(value, { user = OWNER } = {}) {
  const url = new URL(value);
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error("Rejected database protocol.");
  }
  const host = url.hostname.toLowerCase();
  if (host !== HOST || host.includes("neon") || host.endsWith(".neon.tech")) {
    throw new Error("Rejected database host.");
  }
  const port = Number(url.port);
  if (port !== PORT || FORBIDDEN_PORTS.has(port)) {
    throw new Error("Rejected database host or port.");
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (FORBIDDEN_DATABASES.has(database) || database !== DATABASE) {
    throw new Error("Rejected database name.");
  }
  const username = decodeURIComponent(url.username);
  if (username !== user || username === BOOTSTRAP) {
    throw new Error("Rejected database user.");
  }
  if (url.password) throw new Error("Rejected database credential.");
  return url;
}

export function installAuthRehearsalEnv({ user = OWNER } = {}) {
  if (process.env.AI_PROVIDER_EXECUTION === "enabled" && process.env.RC1_FAKE_PROVIDER_ONLY !== "1") {
    throw new Error("AI provider execution is enabled outside a guarded fake-provider test.");
  }
  const url = authRehearsalDatabaseUrl({ user });
  const raw = url.toString();
  process.env.DATABASE_URL = raw;
  process.env.DIRECT_URL = raw;
  assertAuthRehearsalUrl(raw, { user });
  return url;
}

export function openAuthRehearsalClient({ user = OWNER } = {}) {
  const url = installAuthRehearsalEnv({ user });
  return new PrismaClient({ datasources: { db: { url: url.toString() } } });
}

export async function assertAuthRehearsalDatabase(db, { expectedMigrations = APPROVED_MIGRATION_COUNT, user = OWNER } = {}) {
  if (!APPROVED_SCHEMA_VERSIONS.includes(expectedMigrations)) {
    throw new Error("Rejected migration expectation.");
  }
  const [identity] = await db.$queryRaw`
    SELECT current_database() AS database,
           current_user AS user_name,
           host(inet_server_addr()) AS addr,
           inet_server_port() AS port
  `;
  if (identity.database !== DATABASE || identity.user_name !== user) {
    throw new Error("Connected database identity does not match the auth-rehearsal target.");
  }
  if (identity.addr !== HOST || Number(identity.port) !== PORT) {
    throw new Error("Connected server address does not match the auth-rehearsal target.");
  }
  const [role] = await db.$queryRaw`
    SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin
    FROM pg_roles
    WHERE rolname = current_user
  `;
  if (!role?.rolcanlogin || role.rolsuper || role.rolcreatedb || role.rolcreaterole || role.rolreplication || role.rolbypassrls) {
    throw new Error("Auth-rehearsal role privileges do not match the approved role.");
  }
  const [migrations] = await db.$queryRaw`
    SELECT count(*)::int AS finished
    FROM "_prisma_migrations"
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL AND applied_steps_count = 1
  `;
  if (Number(migrations.finished) !== expectedMigrations) {
    throw new Error(`Auth-rehearsal database does not have the expected ${expectedMigrations} applied migrations.`);
  }
  return {
    database: identity.database,
    user: identity.user_name,
    host: identity.addr,
    port: Number(identity.port),
    migrations: Number(migrations.finished),
  };
}
