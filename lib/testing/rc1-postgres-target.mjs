import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { APPROVED_SCHEMA_VERSIONS } from "../db/migration-checksum.js";

const HOST = "127.0.0.1";
const PORT = 55432;
const DATABASE = "agenticaso_rc1_verification";
const USER = "agenticaso_test_admin";
const REJECTED_DATABASES = new Set([
  "agenticaso_integration_test",
  "agenticaso_budget_migration_test",
]);

export function rc1DatabaseUrl() {
  const url = new URL(`postgresql://${HOST}:${PORT}/${DATABASE}`);
  url.username = USER;
  url.searchParams.set("connection_limit", "1");
  return url;
}

export function installRc1Env() {
  if (process.env.AI_PROVIDER_EXECUTION === "enabled" && process.env.RC1_FAKE_PROVIDER_ONLY !== "1") {
    throw new Error("AI provider execution is enabled outside a guarded fake-provider test.");
  }
  const url = rc1DatabaseUrl();
  const raw = url.toString();
  process.env.DATABASE_URL = raw;
  process.env.DIRECT_URL = raw;
  assertRc1Url(raw);
  return url;
}

export function assertRc1Url(value) {
  const url = new URL(value);
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error("Rejected database protocol.");
  }
  if (url.hostname !== HOST || Number(url.port) !== PORT) {
    throw new Error("Rejected database host or port.");
  }
  if (Number(url.port) === 5432 || Number(url.port) === 5433) {
    throw new Error("Rejected production or default PostgreSQL port.");
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (REJECTED_DATABASES.has(database) || database !== DATABASE) {
    throw new Error("Rejected database name.");
  }
  if (decodeURIComponent(url.username) !== USER) {
    throw new Error("Rejected database user.");
  }
  if (url.password) throw new Error("Rejected database credential.");
}

export function openRc1Client() {
  const url = installRc1Env();
  return new PrismaClient({ datasources: { db: { url: url.toString() } } });
}

export function assertMigrationExpectation(expectedMigrations = 23) {
  if (!APPROVED_SCHEMA_VERSIONS.includes(expectedMigrations)) {
    throw new Error("Rejected migration expectation.");
  }
}

export async function assertRc1Database(db, { expectedMigrations = 23 } = {}) {
  assertMigrationExpectation(expectedMigrations);
  const [identity] = await db.$queryRaw`
    SELECT current_database() AS database,
           current_user AS user_name,
           host(inet_server_addr()) AS addr,
           inet_server_port() AS port
  `;
  if (identity.database !== DATABASE || identity.user_name !== USER) {
    throw new Error("Connected database identity does not match the verification target.");
  }
  if (identity.addr !== HOST || Number(identity.port) !== PORT) {
    throw new Error("Connected server address does not match the verification target.");
  }
  const [role] = await db.$queryRaw`
    SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin
    FROM pg_roles
    WHERE rolname = current_user
  `;
  if (!role?.rolcanlogin || role.rolsuper || role.rolcreatedb || role.rolcreaterole || role.rolreplication || role.rolbypassrls) {
    throw new Error("Verification role privileges do not match the approved role.");
  }
  const [membership] = await db.$queryRaw`
    SELECT count(*)::int AS memberships
    FROM pg_auth_members
    WHERE member = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  `;
  if (Number(membership.memberships) !== 0) {
    throw new Error("Verification role has privileged memberships.");
  }
  const [owner] = await db.$queryRaw`
    SELECT pg_catalog.pg_get_userbyid(datdba) AS owner
    FROM pg_database
    WHERE datname = current_database()
  `;
  if (owner.owner !== USER) throw new Error("Verification database owner does not match.");
  const [migrations] = await db.$queryRaw`
    SELECT count(*)::int AS finished
    FROM "_prisma_migrations"
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL AND applied_steps_count = 1
  `;
  if (Number(migrations.finished) !== expectedMigrations) {
    throw new Error(`Verification database does not have the expected ${expectedMigrations} applied migrations.`);
  }
  return {
    database: identity.database,
    user: identity.user_name,
    host: identity.addr,
    port: Number(identity.port),
    migrations: Number(migrations.finished),
  };
}

export async function backendPid(db) {
  const [row] = await db.$queryRaw`SELECT pg_backend_pid()::int AS pid`;
  return Number(row.pid);
}

export async function waitForBlocked(watch, pids, minimum = 2) {
  if (!Array.isArray(pids) || pids.length === 0) {
    throw new Error("waitForBlocked requires competing backend pids.");
  }
  const unique = [...new Set(pids.map(Number))];
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const rows = await watch.$queryRaw`
      SELECT l.pid::int AS pid,
             l.granted,
             a.wait_event_type,
             a.wait_event,
             a.application_name
      FROM pg_locks l
      JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted
        AND l.pid = ANY(${unique}::int[])
    `;
    const waiting = new Set(rows.map((row) => Number(row.pid)));
    if (unique.filter((pid) => waiting.has(pid)).length >= minimum) return rows;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("The competing PostgreSQL operations did not overlap.");
}

export async function disconnectAll(clients) {
  await Promise.all(clients.map((client) => client.$disconnect().catch(() => {})));
}

let serialGate = Promise.resolve();

export function serial(name, options, fn) {
  if (typeof options === "function") {
    fn = options;
    options = undefined;
  }
  test(name, options, async () => {
    const previous = serialGate;
    let release;
    serialGate = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await fn();
    } finally {
      release();
    }
  });
}
