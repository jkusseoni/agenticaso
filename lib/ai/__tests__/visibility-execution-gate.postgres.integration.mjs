/**
 * Real PostgreSQL P0 regression for disabled-provider visibility capacity.
 * Not part of npm test. Run only with RC1_RUN_AUTH_REHEARSAL_POSTGRES=1
 * against 127.0.0.1:55434 / rc1_d32_auth as rc1_d32_owner.
 *
 * Providers are mocked. No Neon. No 5432/5433/55432/55433.
 */
import assert from "node:assert/strict";
import { after } from "node:test";
import { runVisibilityAuditV2 } from "../visibility-v2.js";
import {
  visibilityOperationId,
  visibilityRequestFingerprint,
} from "../../billing/visibility-durable.js";
import { validateStoreUrl } from "../audit.js";
import {
  assertAuthRehearsalDatabase,
  authRehearsalDatabase,
  authRehearsalOwner,
  authRehearsalPort,
  openAuthRehearsalClient,
} from "../../testing/rc1-auth-rehearsal-target.mjs";
import { createP0FixtureCleanup } from "../../testing/rc1-p0-fixture-cleanup.mjs";
import { serial } from "../../testing/rc1-postgres-target.mjs";
import { APPROVED_MIGRATION_CHECKSUMS } from "../../db/migration-checksum.js";
import { PLAN_IDS } from "../../billing/plans.js";

const enabled = process.env.RC1_RUN_AUTH_REHEARSAL_POSTGRES === "1";
const prefix = `rc1d34vis_${Date.now().toString(36)}`;

async function deleteOwnedWorkspace(connection, id) {
  if (!connection) throw new Error(`p0_cleanup_missing_connection:${id}`);
  const errors = [];
  const steps = [
    () => connection.$executeRaw`DELETE FROM "WebsiteCapacityReservation" WHERE "workspaceId" = ${id}`,
    () => connection.$executeRaw`DELETE FROM "VisibilityUsageOperation" WHERE "workspaceId" = ${id}`,
    () => connection.$executeRaw`DELETE FROM "Audit" WHERE "websiteId" IN (SELECT "id" FROM "Website" WHERE "workspaceId" = ${id})`,
    () => connection.$executeRaw`DELETE FROM "Website" WHERE "workspaceId" = ${id}`,
    () => connection.$executeRaw`DELETE FROM "UsagePeriod" WHERE "workspaceId" = ${id}`,
    () => connection.$executeRaw`DELETE FROM "Workspace" WHERE "id" = ${id}`,
  ];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    const error = new Error(`p0_fixture_delete_failed:${id}`);
    error.errors = errors;
    throw error;
  }
}

const fixtures = createP0FixtureCleanup({
  deleteOwned: deleteOwnedWorkspace,
  disconnectClient: async (client) => client.$disconnect(),
});
after(async () => fixtures.run());

function skip() {
  return !enabled;
}

function client() {
  return fixtures.trackClient(openAuthRehearsalClient());
}

function db() {
  return fixtures.clients[0] || client();
}

function fingerprint() {
  const validated = validateStoreUrl("https://example.com");
  return visibilityRequestFingerprint({
    url: validated.href,
    brand: "Example",
    questions: ["best example tool"],
  });
}

function entitlements() {
  return {
    planId: PLAN_IDS.PRO,
    isPaid: true,
    entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 5 },
  };
}

function blockingDeps() {
  return {
    siteSignals: async () => {
      throw new Error("siteSignals must not run");
    },
    runAllProviders: async () => {
      throw new Error("providers must not run");
    },
    openProviderScanBudget: async () => {
      throw new Error("provider budget must not open");
    },
  };
}

async function makeWorkspace(connection, label) {
  const workspace = await connection.workspace.create({
    data: { clerkUserId: `${prefix}_${label}`, email: `${label}@example.com` },
  });
  fixtures.trackOwned(workspace.id);
  return workspace;
}

async function snapshot(connection, workspaceId) {
  const [usage] = await connection.$queryRaw`
    SELECT count(*)::int AS rows,
           COALESCE(SUM("aiTests"), 0)::int AS "aiTests",
           COALESCE(SUM("aiTestsReserved"), 0)::int AS "aiTestsReserved",
           COALESCE(SUM("audits"), 0)::int AS audits
    FROM "UsagePeriod" WHERE "workspaceId" = ${workspaceId}
  `;
  const ops = await connection.$queryRaw`
    SELECT "id", "status", "providerStartedAt", "auditId"
    FROM "VisibilityUsageOperation" WHERE "workspaceId" = ${workspaceId}
    ORDER BY "id"
  `;
  const reservations = await connection.$queryRaw`
    SELECT "id", "status", "visibilityOperationId"
    FROM "WebsiteCapacityReservation" WHERE "workspaceId" = ${workspaceId}
    ORDER BY "id"
  `;
  return {
    usage: {
      rows: Number(usage.rows),
      aiTests: Number(usage.aiTests),
      aiTestsReserved: Number(usage.aiTestsReserved),
      audits: Number(usage.audits),
    },
    operations: ops.map((row) => ({
      id: row.id,
      status: row.status,
      providerStartedAt: row.providerStartedAt ? new Date(row.providerStartedAt).toISOString() : null,
      auditId: row.auditId,
    })),
    reservations: reservations.map((row) => ({
      id: row.id,
      status: row.status,
      visibilityOperationId: row.visibilityOperationId,
    })),
  };
}

function input(workspace, prisma, key) {
  return {
    url: "https://example.com",
    brand: "Example",
    question: "best example tool",
    idempotencyKey: key,
    clerkUserId: workspace.clerkUserId,
    workspace,
    entitlements: entitlements(),
    usage: { aiTests: 0, audits: 0, monitoringRuns: 0 },
    prisma,
  };
}

function restoreEnv(name, previous) {
  if (previous === undefined) delete process.env[name];
  else process.env[name] = previous;
}

async function withFlags(flags, run) {
  const names = Object.keys(flags);
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const [name, value] of Object.entries(flags)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    return await run();
  } finally {
    for (const name of names) restoreEnv(name, previous[name]);
  }
}

serial("auth-rehearsal identity is 55434 / rc1_d32_auth / rc1_d32_owner", { skip: skip() }, async () => {
  const identity = await assertAuthRehearsalDatabase(db(), { expectedMigrations: 25, user: authRehearsalOwner() });
  assert.equal(identity.database, authRehearsalDatabase());
  assert.equal(identity.port, authRehearsalPort());
  assert.equal(identity.user, authRehearsalOwner());
  assert.equal(identity.host, "127.0.0.1");
  assert.equal(identity.migrations, 25);
  const stored = await db().$queryRaw`SELECT migration_name, checksum FROM "_prisma_migrations"`;
  assert.equal(stored.length, 25);
  for (const row of stored) {
    const expected = APPROVED_MIGRATION_CHECKSUMS[row.migration_name];
    assert.ok(expected, row.migration_name);
    assert.ok(row.checksum === expected.lf || row.checksum === expected.crlf, row.migration_name);
  }
});

serial("disabled execution rejects a new request with an unchanged database snapshot", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "disabled");
  const before = await snapshot(connection, workspace.id);
  let calls = 0;
  const result = await withFlags({ AI_PROVIDER_EXECUTION: undefined, AI_PROVIDER_KILL_SWITCH: undefined }, async () => (
    runVisibilityAuditV2(input(workspace, connection, `${prefix}_disabled_key01`), {
      ...blockingDeps(),
      runAllProviders: async () => { calls += 1; throw new Error("providers must not run"); },
    })
  ));
  const after = await snapshot(connection, workspace.id);
  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.equal(result.body.code, "ai_execution_disabled");
  assert.equal(result.body.billingStatus, "not_reserved");
  assert.equal(calls, 0);
  assert.deepEqual(after, before);
  assert.equal(after.usage.rows, 0);
  assert.equal(after.operations.length, 0);
  assert.equal(after.reservations.length, 0);
});

serial("kill switch rejects a new request with an unchanged database snapshot", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "killed");
  const before = await snapshot(connection, workspace.id);
  let calls = 0;
  const result = await withFlags({
    AI_PROVIDER_EXECUTION: "enabled",
    AI_PROVIDER_KILL_SWITCH: "on",
    RC1_FAKE_PROVIDER_ONLY: "1",
  }, async () => (
    runVisibilityAuditV2(input(workspace, connection, `${prefix}_killed_key01`), {
      ...blockingDeps(),
      runAllProviders: async () => { calls += 1; throw new Error("providers must not run"); },
    })
  ));
  const after = await snapshot(connection, workspace.id);
  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.equal(result.body.code, "ai_provider_kill_switch");
  assert.equal(result.body.billingStatus, "not_reserved");
  assert.equal(calls, 0);
  assert.deepEqual(after, before);
});

serial("completed replay remains confirmed while execution is disabled", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "replay");
  const key = `${prefix}_replay_key01`.slice(0, 80);
  const operationId = visibilityOperationId(workspace.id, key);
  const website = await connection.website.create({
    data: { workspaceId: workspace.id, domain: "example.com", url: "https://example.com", brandName: "Example" },
  });
  const audit = await connection.audit.create({
    data: { websiteId: website.id, status: "completed", completedAt: new Date("2026-12-01T00:00:00.000Z") },
  });
  const period = await connection.usagePeriod.create({
    data: {
      workspaceId: workspace.id,
      periodStart: new Date(Date.UTC(2026, 11, 1)),
      periodEnd: new Date(Date.UTC(2027, 0, 1)),
      aiTests: 3,
      aiTestsReserved: 0,
      audits: 1,
      monitoringRuns: 0,
    },
  });
  await connection.visibilityUsageOperation.create({
    data: {
      id: operationId,
      workspaceId: workspace.id,
      usagePeriodId: period.id,
      purpose: "visibility",
      status: "committed",
      reservedAiTests: 3,
      actualAiTests: 3,
      billableAiTests: 3,
      requestFingerprint: fingerprint(),
      providerStartedAt: new Date("2026-12-01T00:00:00.000Z"),
      auditId: audit.id,
      websiteId: website.id,
    },
  });
  const before = await snapshot(connection, workspace.id);
  const result = await withFlags({ AI_PROVIDER_EXECUTION: undefined, AI_PROVIDER_KILL_SWITCH: undefined }, async () => (
    runVisibilityAuditV2(input(workspace, connection, key), blockingDeps())
  ));
  const after = await snapshot(connection, workspace.id);
  assert.equal(result.ok, true);
  assert.equal(result.payload.usage.billingStatus, "confirmed");
  assert.equal(result.payload.usage.aiTestsCharged, 3);
  assert.deepEqual(after, before);
});

serial("an already held operation replays under_review and is not rewritten", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "held");
  const key = `${prefix}_held_key01`.slice(0, 80);
  const operationId = visibilityOperationId(workspace.id, key);
  const started = new Date("2026-12-01T00:00:00.000Z");
  const period = await connection.usagePeriod.create({
    data: {
      workspaceId: workspace.id,
      periodStart: new Date(Date.UTC(2026, 11, 1)),
      periodEnd: new Date(Date.UTC(2027, 0, 1)),
      aiTests: 0,
      aiTestsReserved: 3,
      audits: 0,
      monitoringRuns: 0,
    },
  });
  await connection.visibilityUsageOperation.create({
    data: {
      id: operationId,
      workspaceId: workspace.id,
      usagePeriodId: period.id,
      purpose: "visibility",
      status: "reserved",
      reservedAiTests: 3,
      requestFingerprint: fingerprint(),
      providerStartedAt: started,
    },
  });
  await connection.$executeRaw`
    INSERT INTO "WebsiteCapacityReservation" (
      "id", "workspaceId", "domain", "sourceUrl", "purpose", "status",
      "idempotencyKey", "requestFingerprint", "visibilityOperationId", "createdAt", "updatedAt"
    ) VALUES (
      ${`${prefix}_wcr_held`}, ${workspace.id}, ${"example.com"}, ${"https://example.com"},
      ${"visibility"}, ${"held"}, ${key}, ${fingerprint()}, ${operationId}, NOW(), NOW()
    )
  `;
  const before = await snapshot(connection, workspace.id);
  const result = await withFlags({ AI_PROVIDER_EXECUTION: undefined, AI_PROVIDER_KILL_SWITCH: undefined }, async () => (
    runVisibilityAuditV2(input(workspace, connection, key), blockingDeps())
  ));
  const after = await snapshot(connection, workspace.id);
  assert.equal(result.ok, true);
  assert.equal(result.payload.usage.billingStatus, "under_review");
  assert.deepEqual(after, before);
  assert.equal(after.reservations[0].status, "held");
  assert.equal(after.operations[0].status, "reserved");
  assert.ok(after.operations[0].providerStartedAt);
});

serial("an admitted unstarted reservation is not held or labeled not_reserved", { skip: skip() }, async () => {
  const connection = db();
  const workspace = await makeWorkspace(connection, "unstarted");
  const key = `${prefix}_open_key01`.slice(0, 80);
  const operationId = visibilityOperationId(workspace.id, key);
  const period = await connection.usagePeriod.create({
    data: {
      workspaceId: workspace.id,
      periodStart: new Date(Date.UTC(2026, 11, 1)),
      periodEnd: new Date(Date.UTC(2027, 0, 1)),
      aiTests: 0,
      aiTestsReserved: 3,
      audits: 0,
      monitoringRuns: 0,
    },
  });
  await connection.visibilityUsageOperation.create({
    data: {
      id: operationId,
      workspaceId: workspace.id,
      usagePeriodId: period.id,
      purpose: "visibility",
      status: "reserved",
      reservedAiTests: 3,
      requestFingerprint: fingerprint(),
      providerStartedAt: null,
    },
  });
  await connection.$executeRaw`
    INSERT INTO "WebsiteCapacityReservation" (
      "id", "workspaceId", "domain", "sourceUrl", "purpose", "status",
      "idempotencyKey", "requestFingerprint", "visibilityOperationId",
      "leaseExpiresAt", "createdAt", "updatedAt"
    ) VALUES (
      ${`${prefix}_wcr_open`}, ${workspace.id}, ${"example.com"}, ${"https://example.com"},
      ${"visibility"}, ${"reserved"}, ${key}, ${fingerprint()}, ${operationId},
      NOW() + INTERVAL '10 minutes', NOW(), NOW()
    )
  `;
  const before = await snapshot(connection, workspace.id);
  const result = await withFlags({ AI_PROVIDER_EXECUTION: undefined, AI_PROVIDER_KILL_SWITCH: undefined }, async () => (
    runVisibilityAuditV2(input(workspace, connection, key), blockingDeps())
  ));
  const after = await snapshot(connection, workspace.id);
  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.equal(result.body.code, "ai_execution_disabled");
  assert.equal(result.body.billingStatus, "unconfirmed");
  assert.deepEqual(after, before);
  assert.equal(after.reservations[0].status, "reserved");
  assert.equal(after.operations[0].providerStartedAt, null);
});
