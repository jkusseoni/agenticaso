import { PrismaClient } from "@prisma/client";

const HOST = "127.0.0.1";
const PORT = 5432;
const DATABASE = "agenticaso_ci";
const BOOTSTRAP = "ci_bootstrap";
const APP = "ci";

function fail(message) {
  console.error(message);
  process.exit(1);
}

function bootstrapUrl() {
  if (process.env.CI !== "true" || process.env.GITHUB_ACTIONS !== "true") {
    fail("Missing CI identity markers.");
  }
  const raw = process.env.RC1_CI_BOOTSTRAP_URL;
  if (!raw) fail("Missing CI bootstrap URL.");
  const url = new URL(raw);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  const username = decodeURIComponent(url.username);
  if (url.hostname !== HOST || Number(url.port) !== PORT || database !== DATABASE || username !== BOOTSTRAP) {
    fail("Rejected CI bootstrap target.");
  }
  if (username === APP) fail("Rejected CI bootstrap role.");
  return url.toString();
}

function appPassword() {
  const password = process.env.RC1_CI_APP_PASSWORD || "";
  if (!/^[A-Za-z0-9_]+$/.test(password)) fail("Rejected CI application password.");
  return password;
}

function privateAddress(value) {
  return value === "127.0.0.1" || value === "::1"
    || /^10(?:\.\d{1,3}){3}$/.test(value)
    || /^192\.168(?:\.\d{1,3}){2}$/.test(value)
    || /^172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2}$/.test(value);
}

const db = new PrismaClient({ datasources: { db: { url: bootstrapUrl() } } });

try {
  if (process.argv.includes("--print-server-addr")) {
    const [identity] = await db.$queryRaw`SELECT host(inet_server_addr()) AS addr`;
    if (!privateAddress(identity?.addr)) fail("Rejected CI server address.");
    process.stdout.write(`${identity.addr}\n`);
  }
  const password = process.argv.includes("--init-role") || process.argv.includes("--grant-app") ? appPassword() : "";
  if (process.argv.includes("--init-role")) {
    await db.$executeRawUnsafe(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP}') THEN
          CREATE ROLE ${APP} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}';
        END IF;
      END
      $$;
    `);
  }
  if (process.argv.includes("--grant-app")) {
    await db.$executeRawUnsafe(`GRANT CONNECT ON DATABASE ${DATABASE} TO ${APP}`);
    await db.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${APP}`);
    await db.$executeRawUnsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP}`);
    await db.$executeRawUnsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP}`);
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION rc1c_pause_insert() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW.action LIKE 'rc1c_pause_%' THEN
          PERFORM pg_sleep(0.4);
        END IF;
        RETURN NEW;
      END
      $fn$
    `);
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS rc1c_pause_insert ON "RequestRateBucket"`);
    await db.$executeRawUnsafe(`
      CREATE TRIGGER rc1c_pause_insert
      BEFORE INSERT ON "RequestRateBucket"
      FOR EACH ROW EXECUTE FUNCTION rc1c_pause_insert()
    `);
  }
} finally {
  await db.$disconnect();
}
