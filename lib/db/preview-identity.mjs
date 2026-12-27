// This diagnostic targets the dedicated Agenticaso staging database only.
const DB = "agenticaso_staging";
const APP = "agenticaso_staging_app";

function requireCheck(ok, reason) {
  if (!ok) throw new Error(reason);
}

function parse(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error("invalid connection configuration"); }
  const allowed = new Set(["sslmode", "channel_binding", "connection_limit", "pool_timeout", "connect_timeout", "pgbouncer", "schema"]);
  const params = url.searchParams;
  requireCheck(["postgresql:", "postgres:"].includes(url.protocol) &&
    (!url.port || url.port === "5432") && !url.hash && url.pathname === "/" + DB &&
    url.password && /^[a-z_][a-z0-9_]{0,62}$/.test(url.username) &&
    [...params.keys()].every(k => allowed.has(k) && params.getAll(k).length === 1) &&
    (!params.has("schema") || params.get("schema") === "public") &&
    params.get("sslmode") === "require", "invalid staging URL policy");
  return url;
}

export function previewTarget(env) {
  requireCheck(env.VERCEL_ENV === "preview", "preview only");
  const host = env.EXPECTED_STAGING_DB_HOST?.trim().toLowerCase();
  requireCheck(/^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/.test(host) &&
    !host.includes("-pooler."), "expected direct staging endpoint required");
  const runtime = parse(env.DATABASE_URL);
  const direct = parse(env.DIRECT_URL);
  requireCheck(direct.hostname === host &&
    [host, host.replace(".", "-pooler.")].includes(runtime.hostname), "staging endpoint mismatch");
  requireCheck(runtime.username === APP && direct.username !== APP &&
    direct.username === env.EXPECTED_STAGING_MIGRATION_ROLE, "role mismatch");
  return { runtimeUrl: runtime.href, migrationRole: direct.username };
}

export async function verifyPreview(prisma, migrationRole) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const rows = await tx.$queryRaw`
      SELECT current_database() AS db, current_user AS effective, session_user AS login,
        current_setting('transaction_read_only') AS read_only,
        r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR
          r.rolreplication OR r.rolbypassrls) AS restricted,
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid) AS no_memberships,
        NOT has_database_privilege(current_database(), 'CREATE') AND
        NOT has_schema_privilege('public', 'CREATE') AS no_create,
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
          WHERE c.relnamespace = 'public'::regnamespace AND c.relowner = r.oid) AS no_owned_relations,
        has_schema_privilege('public', 'USAGE') AND
        NOT EXISTS (
          SELECT 1 FROM (VALUES
            ('id','INSERT'), ('keyHash','INSERT'), ('action','INSERT'), ('windowStart','INSERT'),
            ('count','INSERT'), ('updatedAt','INSERT'), ('count','UPDATE'), ('updatedAt','UPDATE'),
            ('keyHash','SELECT'), ('action','SELECT'), ('windowStart','SELECT'), ('count','SELECT')
          ) AS needed(col, privilege)
          WHERE has_column_privilege(to_regclass('public."RequestRateBucket"'),
            needed.col::name, needed.privilege) IS NOT TRUE
        ) AS scan_rate_access,
        EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = ${migrationRole}::text AND rolcanlogin) AS migration_login
      FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`;
    const [r] = rows;
    requireCheck(rows.length === 1 && r?.db === DB && r.effective === APP && r.login === APP &&
      r.read_only === "on" && migrationRole !== APP, "unexpected runtime identity");
    for (const key of ["restricted", "no_memberships", "no_create", "no_owned_relations", "migration_login", "scan_rate_access"]) {
      requireCheck(r[key] === true, "role check failed: " + key);
    }
  }, { maxWait: 3000, timeout: 10000 });
}
