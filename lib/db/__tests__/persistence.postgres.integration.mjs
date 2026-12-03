/**
 * Real PostgreSQL persistence checks. Not part of npm test.
 * Fixture namespace: rc1visibilityfix_. Existing reconciliation evidence stays.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { assertApprovedMigrationBytes, assertApprovedStoredChecksum } from "../migration-checksum.js";
import { verifyProtectionCatalog } from "../migration-safety-gate.js";
import { claimMonitoringAttempt, transitionOwnedPhase } from "../../monitoring/execution.js";
import { getOrCreateWebsite, getOrCreateWorkspace } from "../ownership.js";
import { persistCompletedAudit, shouldStoreRawAnswers } from "../persist.js";
import { upsertBuyerQuestions } from "../questions.js";
import { approvedMigrationCount, assertApprovedDatabase, disconnectAll, openApprovedPostgresClient, postgresTargetMode, serial } from "../../testing/rc1-postgres-entry.mjs";

const clients = [];
const prefix = `rc1visibilityfix_${Date.now().toString(36)}`;
let retainedMonitors = null;
let retainedReviews = null;
const client = () => {
  const db = openApprovedPostgresClient();
  clients.push(db);
  return db;
};
const db = () => clients[0];

const LOCAL_RETAINED_FLOOR = {
  workspaces: 48,
  websites: 48,
  monitors: 48,
  executions: 40,
  operations: 44,
  periods: 45,
  reviews: 44,
  visibility_reviews: 3,
  grant_audits: 116,
  rate_buckets: 0,
  audits: 0,
};
let openingBaseline = null;

function expectedClosingBaseline() {
  assert.ok(openingBaseline, "Opening baseline was not captured.");
  return openingBaseline;
}

function meetsLocalFloor(actual) {
  const exact = new Set(["rate_buckets", "audits"]);
  return Object.entries(LOCAL_RETAINED_FLOOR).every(([key, value]) => (
    exact.has(key) ? Number(actual[key]) === value : Number(actual[key]) >= value
  ));
}

function assertOpeningBaseline(actual) {
  assert.equal(Number(actual.audits), 0);
  if (postgresTargetMode() === "local") {
    assert.equal(meetsLocalFloor(actual), true, JSON.stringify(actual));
  }
}

async function counts(connection = db()) {
  const [row] = await connection.$queryRaw`
    SELECT
      (SELECT count(*)::int FROM "Workspace") AS workspaces,
      (SELECT count(*)::int FROM "Website") AS websites,
      (SELECT count(*)::int FROM "Monitoring") AS monitors,
      (SELECT count(*)::int FROM "MonitoringExecution") AS executions,
      (SELECT count(*)::int FROM "VisibilityUsageOperation") AS operations,
      (SELECT count(*)::int FROM "UsagePeriod") AS periods,
      (SELECT count(*)::int FROM "MonitoringRecoveryReview") AS reviews,
      (SELECT count(*)::int FROM "VisibilityRecoveryReview") AS visibility_reviews,
      (SELECT count(*)::int FROM "VisibilityRecoveryGrantAudit") AS grant_audits,
      (SELECT count(*)::int FROM "RequestRateBucket") AS rate_buckets,
      (SELECT count(*)::int FROM "Audit") AS audits
  `;
  return row;
}

function sameCounts(actual, expected) {
  const appendOnly = new Set(["visibility_reviews", "grant_audits"]);
  return Object.entries(expected).every(([key, value]) => (
    appendOnly.has(key) ? Number(actual[key]) >= value : Number(actual[key]) === value
  ));
}

function payload(domain) {
  return {
    domain,
    websiteUrl: `https://${domain}/item`,
    brand: "Persist",
    category: "software",
    byQuestion: [{
      query: "best persist tool",
      providers: [
        { provider: "openai", model: "gpt", answer: "Persist is recommended", brandMentioned: true, recommended: true, brandPosition: 1 },
        { provider: "gemini", model: "gem", answer: "raw failure", error: "timeout" },
      ],
    }],
    intelligence: { shareOfVoice: { mentionShare: 1 }, providers: {}, agenticScore: { overall: { score: 10, status: "low" } }, competitors: { list: [] } },
  };
}

function barrier(tasks) {
  let ready = 0;
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  return Promise.all(tasks.map(async (task) => {
    ready += 1;
    if (ready === tasks.length) open();
    await gate;
    return task();
  }));
}

async function withRaw(value, fn) {
  const previous = process.env.STORE_RAW_ANSWERS;
  if (value === undefined) delete process.env.STORE_RAW_ANSWERS;
  else process.env.STORE_RAW_ANSWERS = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.STORE_RAW_ANSWERS;
    else process.env.STORE_RAW_ANSWERS = previous;
  }
}

serial("database identity and retained baseline are intact", async () => {
  const identity = await assertApprovedDatabase(client(), { expectedMigrations: approvedMigrationCount() });
  assert.equal(identity.migrations, approvedMigrationCount());
  const migrations = await db().$queryRaw`SELECT migration_name, checksum, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back FROM "_prisma_migrations"`;
  assert.equal(migrations.length, approvedMigrationCount());
  assert.equal(migrations.some((row) => !row.finished || row.rolled_back), false);
  const directories = readdirSync("prisma/migrations").filter((entry) => entry !== "migration_lock.toml");
  for (const row of migrations) {
    const bytes = readFileSync(path.join("prisma/migrations", row.migration_name, "migration.sql"));
    assertApprovedMigrationBytes(row.migration_name, bytes);
    assertApprovedStoredChecksum(row.migration_name, row.checksum);
    assert.equal(directories.includes(row.migration_name), true);
  }
  assert.equal(directories.includes("20261130153000_visibility_durable_settlement"), true);
  assertApprovedStoredChecksum("20261130153000_visibility_durable_settlement", migrations.find((row) => row.migration_name === "20261130153000_visibility_durable_settlement").checksum);
  assertApprovedStoredChecksum("20261129220000_monitoring_execution", migrations.find((row) => row.migration_name === "20261129220000_monitoring_execution").checksum);
  assertApprovedStoredChecksum("20261130093000_monitoring_recovery_review", migrations.find((row) => row.migration_name === "20261130093000_monitoring_recovery_review").checksum);
  const catalog = await verifyProtectionCatalog(db());
  assert.equal(catalog.foreignKeys.length, 8);
  assert.equal(catalog.triggers.every((trigger) => trigger.enabled === "O"), true);
  const before = await counts();
  openingBaseline = before;
  assertOpeningBaseline(before);
  retainedMonitors = await db().monitoring.findMany({
    select: { id: true, active: true, lastStatus: true, nextRunAt: true, currentExecutionId: true },
    orderBy: { id: "asc" },
  });
  retainedReviews = await db().monitoringRecoveryReview.findMany({
    select: { id: true, action: true, monitoringId: true, executionId: true },
    orderBy: { id: "asc" },
  });
  if (postgresTargetMode() === "local") {
    assert.ok(retainedMonitors.length >= LOCAL_RETAINED_FLOOR.monitors);
    assert.ok(retainedReviews.length >= LOCAL_RETAINED_FLOOR.reviews);
  }
  assert.equal(retainedMonitors.length, Number(before.monitors));
  assert.equal(retainedReviews.length, Number(before.reviews));
});

serial("workspace and website reuse stay inside the owning workspace", async () => {
  const before = await counts();
  const first = await persistCompletedAudit(db(), { clerkUserId: `${prefix}_a`, v2Payload: payload(`${prefix}.example.com`) });
  const again = await persistCompletedAudit(db(), { clerkUserId: `${prefix}_a`, v2Payload: payload(`${prefix}.example.com`) });
  const other = await persistCompletedAudit(db(), { clerkUserId: `${prefix}_b`, v2Payload: payload(`${prefix}.example.com`) });
  assert.equal(first.website.domain, `${prefix}.example.com`);
  assert.equal(again.website.id, first.website.id);
  assert.equal(again.workspace.id, first.workspace.id);
  assert.notEqual(other.workspace.id, first.workspace.id);
  assert.notEqual(other.website.id, first.website.id);
  const after = await counts();
  assert.equal(after.workspaces, before.workspaces + 2);
  assert.equal(after.websites, before.websites + 2);
  assert.equal(after.audits, before.audits + 3);
});

serial("buyer questions dedupe on the same website and concurrent workspace upserts agree", async () => {
  const workspace = await getOrCreateWorkspace(db(), { clerkUserId: `${prefix}_questions` });
  const website = await getOrCreateWebsite(db(), {
    workspaceId: workspace.id, domain: `${prefix}-questions.example.com`, url: `https://${prefix}-questions.example.com`,
  });
  const created = await upsertBuyerQuestions(db(), {
    websiteId: website.id, questions: ["Best persist tool", "best persist tool", "compare persist"],
  });
  assert.equal(created.length, 2);
  const left = client();
  const right = client();
  const [firstWorkspace, secondWorkspace] = await barrier([
    () => getOrCreateWorkspace(left, { clerkUserId: `${prefix}_parallel` }),
    () => getOrCreateWorkspace(right, { clerkUserId: `${prefix}_parallel` }),
  ]);
  assert.equal(firstWorkspace.id, secondWorkspace.id);
  assert.equal(await db().workspace.count({ where: { clerkUserId: `${prefix}_parallel` } }), 1);
  const [firstSite, secondSite] = await barrier([
    () => getOrCreateWebsite(left, {
      workspaceId: workspace.id, domain: `${prefix}-race.example.com`, url: `https://${prefix}-race.example.com`,
    }),
    () => getOrCreateWebsite(right, {
      workspaceId: workspace.id, domain: `${prefix}-race.example.com`, url: `https://${prefix}-race.example.com`,
    }),
  ]);
  assert.equal(firstSite.id, secondSite.id);
  assert.equal(await db().website.count({ where: { workspaceId: workspace.id, domain: `${prefix}-race.example.com` } }), 1);
  const [firstQuestions, secondQuestions] = await barrier([
    () => upsertBuyerQuestions(left, { websiteId: website.id, questions: ["best persist tool"] }),
    () => upsertBuyerQuestions(right, { websiteId: website.id, questions: ["best persist tool"] }),
  ]);
  assert.equal(firstQuestions[0].id, secondQuestions[0].id);
  assert.equal(await db().buyerQuestion.count({ where: { websiteId: website.id, question: "best persist tool" } }), 1);
});

serial("an injected failure rolls the audit, website, and workspace back together", async () => {
  const before = await counts();
  await assert.rejects(() => db().$transaction(async (tx) => {
    await persistCompletedAudit(tx, { clerkUserId: `${prefix}_rollback`, v2Payload: payload(`${prefix}-rollback.example.com`) });
    throw new Error("injected_write_failure");
  }));
  const after = await counts();
  assert.equal(sameCounts(after, before), true);
  assert.equal(await db().workspace.count({ where: { clerkUserId: `${prefix}_rollback` } }), 0);
});

serial("foreign keys and raw-answer privacy hold for partial provider results", async () => {
  await assert.rejects(() => db().audit.create({ data: { websiteId: `${prefix}_missing`, status: "completed" } }));
  const saved = await withRaw("false", () => persistCompletedAudit(db(), {
    clerkUserId: `${prefix}_private`, v2Payload: payload(`${prefix}-private.example.com`),
  }));
  assert.equal(shouldStoreRawAnswers(), true);
  const tests = await db().aiTest.findMany({ where: { auditId: saved.audit.id }, orderBy: { provider: "asc" } });
  assert.deepEqual(tests.map((row) => row.answer), [null, null]);
  assert.equal(tests.find((row) => row.provider === "gemini").error, "timeout");
  assert.equal(tests.find((row) => row.provider === "openai").brandMentioned, true);
  const enabled = await withRaw("true", () => persistCompletedAudit(db(), {
    clerkUserId: `${prefix}_private`, v2Payload: payload(`${prefix}-private.example.com`),
  }));
  const shown = await db().aiTest.findFirst({ where: { auditId: enabled.audit.id, provider: "openai" } });
  assert.equal(shown.answer, "Persist is recommended");
});

serial("durable execution persistence rejects a stale fence and a second audit", async () => {
  const workspace = await db().workspace.create({ data: { clerkUserId: `${prefix}_durable` } });
  const website = await db().website.create({
    data: { workspaceId: workspace.id, domain: `${prefix}-durable.example.com`, url: `https://${prefix}-durable.example.com` },
  });
  const monitoring = await db().monitoring.create({
    data: { websiteId: website.id, frequency: "weekly", active: true, nextRunAt: new Date("2020-01-01T00:00:00.000Z") },
  });
  const claimed = await claimMonitoringAttempt(db(), {
    executionId: `sched:${monitoring.id}:2026-W01`,
    monitoringId: monitoring.id,
    workspaceId: workspace.id,
    scheduleKey: "2026-W01",
    aiTests: 3,
    limit: 3000,
  });
  assert.equal(claimed.ok, true);
  assert.equal(await transitionOwnedPhase(db(), {
    executionId: claimed.execution.id, workspaceId: workspace.id, fence: claimed.execution.fence, from: "claimed", to: "provider_started",
  }), true);
  const before = await counts();
  await assert.rejects(() => persistCompletedAudit(db(), {
    clerkUserId: `${prefix}_durable`,
    v2Payload: payload(`${prefix}-durable.example.com`),
    executionLink: { executionId: claimed.execution.id, fence: "stale-fence", workspaceId: workspace.id, monitoringId: monitoring.id },
  }), { code: "execution_link_rejected" });
  assert.equal((await counts()).audits, before.audits);
  const saved = await db().$transaction((tx) => persistCompletedAudit(tx, {
    clerkUserId: `${prefix}_durable`,
    v2Payload: payload(`${prefix}-durable.example.com`),
    executionLink: { executionId: claimed.execution.id, fence: claimed.execution.fence, workspaceId: workspace.id, monitoringId: monitoring.id },
  }));
  const execution = await db().monitoringExecution.findUnique({ where: { id: claimed.execution.id } });
  assert.equal(execution.phase, "audit_persisted");
  assert.equal(execution.auditId, saved.audit.id);
  assert.equal((await counts()).audits, before.audits + 1);
  await assert.rejects(() => persistCompletedAudit(db(), {
    clerkUserId: `${prefix}_durable`,
    v2Payload: payload(`${prefix}-durable.example.com`),
    executionLink: { executionId: claimed.execution.id, fence: claimed.execution.fence, workspaceId: workspace.id, monitoringId: monitoring.id },
  }), { code: "execution_link_rejected" });
  assert.equal(await db().audit.count({ where: { websiteId: website.id } }), 1);
});

serial("nested monitoring creation leaves the primary key null and separate creates stay atomic", async () => {
  const before = await counts();
  await assert.rejects(() => db().workspace.create({
    data: {
      clerkUserId: `${prefix}_nested`,
      websites: {
        create: {
          domain: `${prefix}-nested.example.com`,
          url: `https://${prefix}-nested.example.com`,
          monitorings: { create: { frequency: "weekly", active: true, nextRunAt: new Date("2098-01-01T00:00:00.000Z") } },
        },
      },
    },
  }), (error) => error.code === "P2011" && /`id`/.test(error.message));
  const marker = new Error("rollback-separate");
  let owned = null;
  try {
    await db().$transaction(async (tx) => {
      const workspace = await tx.workspace.create({
        data: {
          clerkUserId: `${prefix}_separate`,
          websites: { create: { domain: `${prefix}-separate.example.com`, url: `https://${prefix}-separate.example.com` } },
        },
        include: { websites: true },
      });
      const monitoring = await tx.monitoring.create({
        data: { websiteId: workspace.websites[0].id, frequency: "weekly", active: true, nextRunAt: new Date("2098-01-01T00:00:00.000Z") },
      });
      owned = { workspaceId: workspace.id, websiteWorkspaceId: workspace.websites[0].workspaceId, monitoringId: monitoring.id };
      throw marker;
    });
  } catch (error) {
    if (error !== marker) throw error;
  }
  assert.equal(owned.websiteWorkspaceId, owned.workspaceId);
  assert.equal(owned.monitoringId != null, true);
  assert.equal(sameCounts(await counts(), before), true);
});

serial("cleanup removes only this persistence namespace", async () => {
  const workspaces = await db().workspace.findMany({ where: { clerkUserId: { startsWith: prefix } }, select: { id: true } });
  const ids = workspaces.map((row) => row.id);
  if (ids.length) {
    await db().websiteCapacityReservation.deleteMany({ where: { workspaceId: { in: ids } } });
    await db().technicalReport.deleteMany({ where: { workspaceId: { in: ids } } });
    await db().monitoring.updateMany({ where: { website: { workspaceId: { in: ids } } }, data: { currentExecutionId: null } });
    await db().monitoringExecution.deleteMany({ where: { workspaceId: { in: ids } } });
    await db().visibilityUsageOperation.deleteMany({ where: { workspaceId: { in: ids } } });
    await db().workspace.deleteMany({ where: { id: { in: ids } } });
  }
  const after = await counts();
  assert.equal(sameCounts(after, expectedClosingBaseline()), true, JSON.stringify(after));
  const monitors = await db().monitoring.findMany({
    select: { id: true, active: true, lastStatus: true, nextRunAt: true, currentExecutionId: true },
    orderBy: { id: "asc" },
  });
  const reviews = await db().monitoringRecoveryReview.findMany({
    select: { id: true, action: true, monitoringId: true, executionId: true },
    orderBy: { id: "asc" },
  });
  assert.deepEqual(monitors, retainedMonitors);
  assert.deepEqual(reviews, retainedReviews);
  await disconnectAll(clients);
});
