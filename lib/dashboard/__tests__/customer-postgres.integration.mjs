import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { getEntitlements } from "../../billing/entitlements.js";
import {
  compareCustomerAudits,
  createCustomerFixes,
  diagnoseCustomerAudit,
  exportCustomerAudit,
  listCustomerAlerts,
  listCustomerAudits,
  markCustomerAlertsRead,
  readCustomerAudit,
} from "../customer-http.js";
import { approvedMigrationCount, assertApprovedDatabase, approvedDatabaseName, approvedPort, openApprovedPostgresClient, postgresTargetMode } from "../../testing/rc1-postgres-entry.mjs";

const PREFIX = "rc1dashboard_";
const pro = getEntitlements({
  plan: "pro",
  status: "active",
  provider: "paddle",
  providerSubscriptionId: "sub_rc1dashboard",
  currentPeriodEnd: new Date("2099-01-01T00:00:00.000Z"),
});
const free = getEntitlements(null);
const stamp = new Date("2096-06-01T00:00:00.000Z");
const metrics = {
  openai: { mentionShare: 0, recommendationShare: 0, top3Share: 0, tests: 1 },
  perplexity: { mentionShare: 0, recommendationShare: 0, top3Share: 0, tests: 1 },
  gemini: { mentionShare: 0, recommendationShare: 0, top3Share: 0, tests: 1 },
};

function gate(prisma, userId, entitlements = free) {
  return { prisma, userId, entitlements };
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function accounting(prisma) {
  const [usage] = await prisma.$queryRaw`
    SELECT coalesce(sum("aiTestsReserved"), 0)::int AS "aiTestsReserved",
           coalesce(sum("aiTests"), 0)::int AS "aiTests",
           coalesce(sum("audits"), 0)::int AS audits,
           coalesce(sum("monitoringRuns"), 0)::int AS "monitoringRuns"
    FROM "UsagePeriod"
  `;
  const spend = await prisma.aiProviderSpendDay.findMany({ orderBy: { day: "asc" } });
  const scans = await prisma.aiProviderScanBudget.findMany({ orderBy: [{ day: "asc" }, { id: "asc" }] });
  return {
    usage,
    operations: await prisma.visibilityUsageOperation.count(),
    spendDigest: digest(spend.map((row) => ({
      day: row.day,
      spentCalls: row.spentCalls,
      spentCents: row.spentCents,
      maxCents: row.maxCents,
      centsPerCall: row.centsPerCall,
    }))),
    scanDigest: digest(scans.map((row) => ({
      id: row.id,
      day: row.day,
      spentCalls: row.spentCalls,
      spentCents: row.spentCents,
      maxCalls: row.maxCalls,
      maxCents: row.maxCents,
      centsPerCall: row.centsPerCall,
    }))),
    spendCount: spend.length,
    scanCount: scans.length,
    retainedDay: spend.find((row) => row.day === "2026-11-30") || null,
    retainedScans: scans.filter((row) => row.day === "2026-11-30").length,
  };
}

async function retained(prisma) {
  return {
    workspaces: await prisma.workspace.count({ where: { clerkUserId: { not: { startsWith: PREFIX } } } }),
    websites: await prisma.website.count({ where: { domain: { not: { startsWith: PREFIX } } } }),
    monitors: await prisma.monitoring.count({ where: { website: { domain: { not: { startsWith: PREFIX } } } } }),
    executions: await prisma.monitoringExecution.count({ where: { id: { not: { startsWith: PREFIX } } } }),
    operations: await prisma.visibilityUsageOperation.count({ where: { id: { not: { startsWith: PREFIX } } } }),
    periods: await prisma.usagePeriod.count({ where: { workspace: { clerkUserId: { not: { startsWith: PREFIX } } } } }),
    monitoringReviews: await prisma.monitoringRecoveryReview.count(),
    visibilityReviews: await prisma.visibilityRecoveryReview.count(),
    grantAudits: await prisma.visibilityRecoveryGrantAudit.count(),
    mcpBuckets: await prisma.mcpRateBucket.count(),
    requestBuckets: await prisma.requestRateBucket.count(),
    audits: await prisma.audit.count({ where: { id: { not: { startsWith: PREFIX } } } }),
  };
}

describe("customer dashboard PostgreSQL integration", () => {
  const prisma = openApprovedPostgresClient();
  const token = randomUUID().replace(/-/g, "");
  const userA = `${PREFIX}user_a_${token}`;
  const userB = `${PREFIX}user_b_${token}`;
  const userEmpty = `${PREFIX}user_empty_${token}`;
  let workspaceA;
  let workspaceB;

  async function cleanup() {
    const workspaces = await prisma.workspace.findMany({
      where: { clerkUserId: { startsWith: PREFIX } },
      select: { id: true },
    });
    const ids = workspaces.map((row) => row.id);
    if (!ids.length) return;
    await prisma.websiteCapacityReservation.deleteMany({ where: { workspaceId: { in: ids } } });
    await prisma.technicalReport.deleteMany({ where: { workspaceId: { in: ids } } });
    await prisma.monitoringExecution.deleteMany({ where: { workspaceId: { in: ids } } });
    await prisma.visibilityUsageOperation.deleteMany({ where: { workspaceId: { in: ids } } });
    await prisma.monitoring.deleteMany({ where: { website: { workspaceId: { in: ids } } } });
    await prisma.workspace.deleteMany({ where: { id: { in: ids } } });
  }

  it("reads and mutates only the authenticated customer's saved records", async () => {
    await cleanup();
    const identity = await assertApprovedDatabase(prisma, { expectedMigrations: approvedMigrationCount() });
    assert.equal(identity.database, approvedDatabaseName());
    assert.equal(identity.port, approvedPort());
    const beforeRetained = await retained(prisma);
    const before = await accounting(prisma);
    if (postgresTargetMode() !== "ci") {
      assert.equal(beforeRetained.workspaces, 48);
      assert.equal(beforeRetained.websites, 48);
      assert.equal(beforeRetained.monitors, 48);
      assert.equal(beforeRetained.executions, 40);
      assert.equal(beforeRetained.operations, 44);
      assert.equal(beforeRetained.periods, 45);
      assert.equal(beforeRetained.monitoringReviews, 44);
      assert.ok(beforeRetained.visibilityReviews >= 3);
      assert.ok(beforeRetained.grantAudits >= 116);
      assert.equal(beforeRetained.mcpBuckets, 0);
      assert.equal(beforeRetained.requestBuckets, 0);
      assert.equal(beforeRetained.audits, 0);
      assert.equal(before.retainedDay.spentCalls, 100);
      assert.equal(before.retainedDay.spentCents, 500);
      assert.equal(before.retainedDay.maxCents, 500);
      assert.equal(before.retainedDay.centsPerCall, 5);
      assert.equal(before.retainedScans, 65);
    }

    try {
      workspaceA = await prisma.workspace.create({ data: { clerkUserId: userA, email: "a@example.test" } });
      workspaceB = await prisma.workspace.create({ data: { clerkUserId: userB, email: "b@example.test" } });
      await prisma.workspace.create({ data: { clerkUserId: userEmpty, email: "empty@example.test" } });
      const site = await prisma.website.create({
        data: {
          workspaceId: workspaceA.id,
          domain: `${PREFIX}${token}.example`,
          url: `https://${PREFIX}${token}.example`,
          brandName: "<script>alert(1)</script>",
          category: "snacks",
        },
      });
      const otherSite = await prisma.website.create({
        data: {
          workspaceId: workspaceA.id,
          domain: `${PREFIX}other-${token}.example`,
          url: `https://${PREFIX}other-${token}.example`,
          brandName: "Other",
        },
      });
      const foreignSite = await prisma.website.create({
        data: {
          workspaceId: workspaceB.id,
          domain: `${PREFIX}foreign-${token}.example`,
          url: `https://${PREFIX}foreign-${token}.example`,
          brandName: "Foreign",
        },
      });
      const question = await prisma.buyerQuestion.create({
        data: { websiteId: site.id, question: "where to buy rc1dashboard snacks", category: "purchase" },
      });
      const visibilityAudit = await prisma.audit.create({
        data: {
          id: `${PREFIX}z_${token}`,
          websiteId: site.id,
          status: "completed",
          createdAt: stamp,
          mentionShare: 0,
          recommendationShare: 5,
          top3Share: 0,
          foundScore: null,
          understoodScore: 20,
          recommendedScore: 10,
          boughtScore: null,
          overallScore: 15,
          providerMetrics: metrics,
          intelligenceSummary: { operatorNote: "operator-secret", answer: "raw-summary", category: "snacks" },
        },
      });
      const older = await prisma.audit.create({
        data: {
          id: `${PREFIX}a_${token}`,
          websiteId: site.id,
          status: "completed",
          createdAt: stamp,
          mentionShare: null,
          recommendationShare: null,
          top3Share: null,
          foundScore: null,
          understoodScore: null,
          recommendedScore: null,
          boughtScore: null,
          overallScore: null,
        },
      });
      const saved = await prisma.audit.create({
        data: { id: `${PREFIX}saved_${token}`, websiteId: site.id, status: "completed", createdAt: new Date("2096-05-01T00:00:00.000Z") },
      });
      const crossSite = await prisma.audit.create({
        data: { id: `${PREFIX}cross_${token}`, websiteId: otherSite.id, status: "completed" },
      });
      const foreign = await prisma.audit.create({
        data: { id: `${PREFIX}foreign_${token}`, websiteId: foreignSite.id, status: "completed", mentionShare: 99 },
      });
      await prisma.auditQuestion.create({ data: { auditId: visibilityAudit.id, questionId: question.id, sortOrder: 0 } });
      await prisma.aiTest.create({
        data: {
          auditId: visibilityAudit.id,
          provider: "openai",
          model: "test",
          question: "where to buy rc1dashboard snacks",
          answer: "SECRET_RAW_ANSWER",
          brandMentioned: false,
        },
      });
      for (const provider of ["perplexity", "gemini"]) {
        await prisma.aiTest.create({
          data: { auditId: visibilityAudit.id, provider, model: "test", question: "where to buy rc1dashboard snacks", brandMentioned: false },
        });
      }
      const period = await prisma.usagePeriod.create({
        data: {
          workspaceId: workspaceA.id,
          periodStart: new Date("2096-06-01T00:00:00.000Z"),
          periodEnd: new Date("2096-07-01T00:00:00.000Z"),
        },
      });
      await prisma.visibilityUsageOperation.create({
        data: {
          id: `${PREFIX}op_${token}`,
          workspaceId: workspaceA.id,
          usagePeriodId: period.id,
          reservedAiTests: 0,
          actualAiTests: 0,
          status: "committed",
          purpose: "visibility",
          requestFingerprint: "ab".repeat(32),
          providerStartedAt: stamp,
          billableAiTests: 0,
          auditId: visibilityAudit.id,
          websiteId: site.id,
        },
      });
      const monitorSite = await prisma.website.create({
        data: {
          workspaceId: workspaceA.id,
          domain: `${PREFIX}monitor-${token}.example`,
          url: `https://${PREFIX}monitor-${token}.example`,
          brandName: "Monitor",
        },
      });
      const monitorAudit = await prisma.audit.create({
        data: { id: `${PREFIX}monitor_${token}`, websiteId: monitorSite.id, status: "completed", createdAt: new Date("2096-04-01T00:00:00.000Z") },
      });
      const monitoring = await prisma.monitoring.create({
        data: { websiteId: monitorSite.id, frequency: "monthly", active: false, nextRunAt: new Date("2096-08-01T00:00:00.000Z") },
      });
      await prisma.monitoringExecution.create({
        data: {
          id: `${PREFIX}exec_${token}`,
          monitoringId: monitoring.id,
          websiteId: monitorSite.id,
          workspaceId: workspaceA.id,
          scheduleKey: `${PREFIX}schedule_${token}`,
          fence: token,
          phase: "completed",
          leaseExpiresAt: new Date("2096-08-01T00:00:00.000Z"),
          auditId: monitorAudit.id,
        },
      });
      const alertNew = await prisma.alert.create({
        data: {
          id: `${PREFIX}alert_z_${token}`,
          websiteId: site.id,
          type: "score_drop",
          severity: "medium",
          title: "Stored score change",
          description: "A stored audit changed.",
          createdAt: stamp,
          data: { operatorNote: "alert-operator-secret" },
        },
      });
      const alertOld = await prisma.alert.create({
        data: {
          id: `${PREFIX}alert_a_${token}`,
          websiteId: site.id,
          type: "score_drop",
          severity: "low",
          title: "Older stored alert",
          description: "Older stored row.",
          createdAt: stamp,
        },
      });
      await prisma.alert.create({
        data: {
          websiteId: foreignSite.id,
          type: "score_drop",
          severity: "high",
          title: "Foreign alert",
          description: "Another customer.",
          data: { operatorNote: "foreign-secret" },
        },
      });

      const fixtureAccounting = await accounting(prisma);
      const listed = await listCustomerAudits(gate(prisma, userA), new Request("https://agenticaso.test/api/audits?limit=500&offset=-3"));
      const listBody = await listed.json();
      assert.equal(listed.status, 200);
      assert.equal(listed.headers.get("cache-control"), "private, no-store");
      assert.equal(listBody.limit, 50);
      assert.equal(listBody.offset, 0);
      assert.equal(listBody.audits.some((row) => row.id === foreign.id), false);
      assert.deepEqual(listBody.audits.slice(0, 2).map((row) => row.id), [visibilityAudit.id, older.id]);
      assert.equal(listBody.audits.find((row) => row.id === visibilityAudit.id).kind, "visibility");
      assert.equal(listBody.audits.find((row) => row.id === saved.id).kind, "saved");
      assert.equal(listBody.audits.find((row) => row.id === monitorAudit.id).kind, "monitoring");
      assert.equal(listBody.audits.find((row) => row.id === saved.id).overallScore, null);
      assert.equal(JSON.stringify(listBody).includes("SECRET_RAW_ANSWER"), false);

      const paged = await listCustomerAudits(gate(prisma, userA), new Request("https://agenticaso.test/api/audits?limit=1&offset=1"));
      const pagedBody = await paged.json();
      assert.equal(pagedBody.audits.length, 1);
      assert.equal(pagedBody.audits[0].id, older.id);
      const far = await listCustomerAudits(gate(prisma, userA), new Request("https://agenticaso.test/api/audits?offset=9999"));
      const farBody = await far.json();
      assert.equal(farBody.offset, 200);
      assert.equal(farBody.audits.length, 0);
      const empty = await listCustomerAudits(gate(prisma, userEmpty), new Request("https://agenticaso.test/api/audits"));
      assert.deepEqual((await empty.json()).audits, []);

      const detail = await readCustomerAudit(gate(prisma, userA), visibilityAudit.id);
      const detailBody = await detail.json();
      assert.equal(detail.status, 200);
      assert.deepEqual(detailBody.audit.intelligenceSummary, { category: "snacks" });
      assert.equal(detailBody.audit.aiTests[0].answer, undefined);
      assert.equal(detailBody.audit.aiTests.find((row) => row.provider === "openai").hasAnswer, true);
      assert.equal(detailBody.audit.agenticScore.found.score, null);
      assert.equal(detailBody.audit.agenticScore.bought.score, null);
      assert.equal((await readCustomerAudit(gate(prisma, userB), visibilityAudit.id)).status, 404);
      assert.equal((await readCustomerAudit(gate(prisma, userA), `${PREFIX}missing`)).status, 404);

      const comparison = await compareCustomerAudits(gate(prisma, userA), visibilityAudit.id, older.id);
      const comparisonBody = await comparison.json();
      assert.equal(comparison.status, 200);
      assert.equal(comparisonBody.comparison.delta.agenticScore.bought.delta, null);
      assert.equal(comparisonBody.comparison.delta.share.mentionShare.previous, null);
      assert.equal((await compareCustomerAudits(gate(prisma, userB), visibilityAudit.id, older.id)).status, 404);
      assert.equal((await compareCustomerAudits(gate(prisma, userA), visibilityAudit.id, crossSite.id)).status, 404);
      assert.equal((await compareCustomerAudits(gate(prisma, userA), visibilityAudit.id, foreign.id)).status, 404);

      const freeDiagnosis = await diagnoseCustomerAudit(gate(prisma, userA, free), visibilityAudit.id);
      const freeBody = await freeDiagnosis.json();
      assert.equal(freeBody.limited, true);
      assert.ok(freeBody.issues.length <= 2);
      assert.ok(freeBody.issues.length > 0);
      const proDiagnosis = await diagnoseCustomerAudit(gate(prisma, userA, pro), visibilityAudit.id);
      const proBody = await proDiagnosis.json();
      assert.equal(proBody.limited, false);
      assert.ok(proBody.issues.length > 2);
      assert.equal((await diagnoseCustomerAudit(gate(prisma, userB, pro), visibilityAudit.id)).status, 404);

      const unknown = await createCustomerFixes(gate(prisma, userA, pro), visibilityAudit.id, { issueId: "not-a-real-issue" });
      assert.equal(unknown.status, 404);
      const deniedFix = await createCustomerFixes(gate(prisma, userA, free), visibilityAudit.id, {});
      assert.equal(deniedFix.status, 402);
      const [first, second] = await Promise.all([
        createCustomerFixes(gate(prisma, userA, pro), visibilityAudit.id, {}),
        createCustomerFixes(gate(prisma, userA, pro), visibilityAudit.id, {}),
      ]);
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      const storedFixes = await prisma.fix.findMany({ where: { auditId: visibilityAudit.id } });
      const categories = new Set(storedFixes.map((row) => row.category));
      assert.equal(storedFixes.length, categories.size);
      assert.ok(storedFixes.length > 0);
      assert.equal(storedFixes.every((row) => row.isApplied === false), true);
      assert.equal(storedFixes.every((row) => row.description.includes("review before publishing")), true);
      const siteAfter = await prisma.website.findUnique({ where: { id: site.id } });
      assert.equal(siteAfter.url, `https://${PREFIX}${token}.example`);
      const hiddenFixes = await (await import("../customer-http.js")).listCustomerFixes(gate(prisma, userB), visibilityAudit.id);
      assert.equal(hiddenFixes.status, 404);

      const exported = await exportCustomerAudit(gate(prisma, userA, pro), visibilityAudit.id);
      const exportText = await exported.text();
      const exportBody = JSON.parse(exportText);
      assert.equal(exported.status, 200);
      assert.match(exported.headers.get("content-type"), /application\/json/);
      assert.equal(exportBody.audit.website.brandName, "<script>alert(1)</script>");
      assert.equal(exportText.includes("operator-secret"), false);
      assert.equal(exportText.includes("SECRET_RAW_ANSWER"), false);
      assert.equal(exportText.includes("billableAiTests"), false);
      assert.equal((await exportCustomerAudit(gate(prisma, userA, free), visibilityAudit.id)).status, 402);
      assert.equal((await exportCustomerAudit(gate(prisma, userB, pro), visibilityAudit.id)).status, 404);

      const alerts = await listCustomerAlerts(gate(prisma, userA), new Request(`https://agenticaso.test/api/alerts?websiteId=${site.id}&limit=100`));
      const alertBody = await alerts.json();
      assert.equal(alerts.status, 200);
      assert.deepEqual(alertBody.alerts.map((row) => row.id), [alertNew.id, alertOld.id]);
      assert.equal(alertBody.alerts[0].deliveryStatus, "unknown");
      assert.equal(alertBody.alerts[0].delivered, undefined);
      assert.match(alertBody.delivery, /not proof/);
      assert.equal(JSON.stringify(alertBody).includes("alert-operator-secret"), false);
      assert.equal(JSON.stringify(alertBody).includes("foreign-secret"), false);
      const one = await markCustomerAlertsRead(gate(prisma, userA), { websiteId: site.id, alertId: alertNew.id });
      assert.equal((await one.json()).updated, 1);
      const reread = await prisma.alert.findMany({ where: { websiteId: site.id }, orderBy: { id: "asc" } });
      assert.equal(reread.find((row) => row.id === alertNew.id).read, true);
      assert.equal(reread.find((row) => row.id === alertOld.id).read, false);
      assert.equal((await markCustomerAlertsRead(gate(prisma, userB), { websiteId: site.id, all: true })).status, 404);
      const foreignStill = await prisma.alert.findFirst({ where: { websiteId: foreignSite.id } });
      assert.equal(foreignStill.read, false);

      const after = await accounting(prisma);
      assert.equal(after.usage.aiTestsReserved, fixtureAccounting.usage.aiTestsReserved);
      assert.equal(after.usage.aiTests, fixtureAccounting.usage.aiTests);
      assert.equal(after.usage.audits, fixtureAccounting.usage.audits);
      assert.equal(after.usage.monitoringRuns, fixtureAccounting.usage.monitoringRuns);
      assert.equal(after.operations, fixtureAccounting.operations);
      assert.equal(after.spendDigest, before.spendDigest);
      assert.equal(after.scanDigest, before.scanDigest);
      assert.equal(after.spendCount, before.spendCount);
      assert.equal(after.scanCount, before.scanCount);
      const afterRetained = await retained(prisma);
      assert.equal(afterRetained.monitoringReviews, beforeRetained.monitoringReviews);
      assert.equal(afterRetained.visibilityReviews, beforeRetained.visibilityReviews);
      assert.equal(afterRetained.grantAudits, beforeRetained.grantAudits);
      void crossSite;
    } finally {
      await cleanup();
      const afterRetained = await retained(prisma);
      assert.deepEqual(afterRetained, beforeRetained);
      const restored = await accounting(prisma);
      assert.equal(restored.usage.aiTestsReserved, before.usage.aiTestsReserved);
      assert.equal(restored.operations, before.operations);
      assert.equal(restored.spendDigest, before.spendDigest);
      assert.equal(restored.scanDigest, before.scanDigest);
    }
  });
});
