import { buildIntelligence } from "../ai/intelligence/index.js";
import { runMultiAiAudit } from "../ai/audit.js";
import { persistCompletedAudit, getPreviousCompletedAudit } from "../db/persist.js";
import { buildMonitoringAlerts } from "./alerts.js";
import { ALERT_TYPES } from "./thresholds.js";
import { utcTimestamp } from "../db/utc-timestamp.js";
import { scheduleKeyFor, computeNextRunAt } from "./schedule.js";
import { prepareMonitoringUsage } from "../billing/monitoring-prepare.js";
import { countBillableAiTests } from "../billing/index.js";
import { openProviderScanBudget, providerBudgetStorage, readProviderBudgetConfig } from "../ai/provider-budget.js";
import {
  MONITORING_STALE_MS,
  acquireRecoveryLease,
  claimMonitoringAttempt,
  manualExecutionId,
  markReconciliation,
  scheduledExecutionId,
  transitionOwnedPhase,
  usageOperationIdForExecution,
  validateAttemptKey,
} from "./execution.js";
import { releaseMonitoringOperation, settleMonitoringOperation } from "../billing/monitoring-settlement.js";

export { MONITORING_STALE_MS };

/**
 * True if every provider result across all questions has an error (or no results).
 * @param {Array<{ providers?: Array<{ error?: string|null }> }>} byQuestion
 */
export function allProvidersFailed(byQuestion) {
  const results = [];
  for (const row of byQuestion || []) {
    for (const p of row.providers || []) results.push(p);
  }
  if (!results.length) return true;
  return results.every((p) => Boolean(p?.error));
}

/**
 * Build weekly report payload (email-ready later).
 */
export function buildWeeklyReportData({ website, currentAudit, previousAudit, alerts = [], issues = [] }) {
  const period = {
    from: previousAudit?.completedAt || null,
    to: currentAudit?.completedAt || null,
  };

  const highlights = (alerts || [])
    .filter((a) => a.severity === "info" || a.type === "visibility_rise" || a.type === "gap_shrinking")
    .map((a) => a.title);

  const risks = (alerts || [])
    .filter((a) => a.severity === "high" || a.severity === "critical" || a.severity === "medium")
    .map((a) => a.title);

  const providerMovement = {};
  for (const id of ["openai", "perplexity", "gemini"]) {
    const c = currentAudit?.providerMetrics?.[id];
    const p = previousAudit?.providerMetrics?.[id];
    providerMovement[id] = {
      previous: p?.recommendationShare ?? null,
      current: c?.recommendationShare ?? null,
      delta:
        c?.recommendationShare != null && p?.recommendationShare != null
          ? Math.round((c.recommendationShare - p.recommendationShare) * 10) / 10
          : null,
    };
  }

  const competitorMovement = (alerts || [])
    .filter((a) =>
      ["competitor_overtake", "gap_widening", "gap_shrinking", "new_competitor"].includes(a.type)
    )
    .map((a) => ({ title: a.title, type: a.type, data: a.data }));

  return {
    website: website
      ? { id: website.id, domain: website.domain, brandName: website.brandName, url: website.url }
      : null,
    period,
    currentAudit: currentAudit
      ? {
          id: currentAudit.id,
          mentionShare: currentAudit.mentionShare,
          recommendationShare: currentAudit.recommendationShare,
          top3Share: currentAudit.top3Share,
          overallScore: currentAudit.overallScore,
          completedAt: currentAudit.completedAt,
        }
      : null,
    previousAudit: previousAudit
      ? {
          id: previousAudit.id,
          mentionShare: previousAudit.mentionShare,
          recommendationShare: previousAudit.recommendationShare,
          top3Share: previousAudit.top3Share,
          overallScore: previousAudit.overallScore,
          completedAt: previousAudit.completedAt,
        }
      : null,
    highlights,
    risks,
    providerMovement,
    competitorMovement,
    recommendedActions: (issues || []).slice(0, 5).map((i) => ({
      id: i.id,
      priority: i.priority,
      title: i.title,
    })),
  };
}

/**
 * Atomic claim for cron or Run Now. Prevents concurrent execution on the same monitor.
 * Uses DB as source of truth (safe across Vercel instances).
 * A null lastScheduleKey has never been used; SQL inequality does not match NULL.
 * claimToken is the updated row's transaction id. It changes on every later update,
 * so a stale worker cannot finalize a claim it no longer owns.
 *
 * @returns {Promise<{ claimed: true, claimToken: string|null } | { claimed: false, reason: string }>}
 */
export async function claimMonitoringExecution(db, monitoring, { scheduleKey, manual = false, staleMs = MONITORING_STALE_MS } = {}) {
  const staleBefore = new Date(Date.now() - staleMs);

  // A running row with no timestamp cannot prove the lock is fresh.
  const staleRunning = {
    lastStatus: "running",
    OR: [
      { lastRunAt: { lt: staleBefore } },
      { lastRunAt: null },
    ],
  };
  const notRunning = {
    OR: [
      { lastStatus: { not: "running" } },
      { lastStatus: null },
    ],
  };
  const unusedSchedule = {
    AND: [
      notRunning,
      {
        OR: [
          { lastScheduleKey: null },
          { NOT: { lastScheduleKey: scheduleKey } },
        ],
      },
    ],
  };

  const where = {
    id: monitoring.id,
    active: true,
    OR: manual ? [notRunning, staleRunning] : [unusedSchedule, staleRunning],
  };
  const claimedAt = new Date();
  const data = {
    lastScheduleKey: scheduleKey,
    lastStatus: "running",
    lastError: null,
    lastRunAt: claimedAt,
  };

  if (typeof db.$transaction === "function") {
    try {
      const claimToken = await db.$transaction(async (tx) => {
        const result = await tx.monitoring.updateMany({ where, data });
        if (result.count !== 1) return null;
        const rows = await tx.$queryRaw`
          SELECT xmin::text AS token FROM "Monitoring" WHERE "id" = ${monitoring.id}
        `;
        const token = rows?.[0]?.token;
        if (!token) throw new Error("claim_token_missing");
        return String(token);
      }, { timeout: 20000, maxWait: 5000 });
      if (claimToken) return { claimed: true, claimToken };
    } catch {
      console.error("monitoring claim failed");
      return { claimed: false, reason: "claim_unconfirmed" };
    }
  } else {
    const result = await db.monitoring.updateMany({ where, data });
    if (result.count === 1) return { claimed: true, claimToken: null };
  }

  let current = null;
  try {
    current = await db.monitoring.findUnique({ where: { id: monitoring.id } });
  } catch {
    current = null;
  }
  if (!manual && current?.lastScheduleKey === scheduleKey && current?.lastStatus !== "running") {
    return { claimed: false, reason: "skipped_idempotent" };
  }
  if (current?.lastStatus === "running") {
    return { claimed: false, reason: "already_running" };
  }
  return { claimed: false, reason: manual ? "already_running" : "skipped_idempotent" };
}

/** @deprecated use claimMonitoringExecution */
export async function claimMonitoringRun(db, monitoring, scheduleKey) {
  const r = await claimMonitoringExecution(db, monitoring, { scheduleKey, manual: false });
  return r.claimed;
}

async function markSkipped(db, monitoring, frequency, status, message, { advanceSchedule = true } = {}) {
  await db.monitoring.update({
    where: { id: monitoring.id },
    data: {
      lastStatus: status,
      lastError: String(message || "").slice(0, 500),
      lastRunAt: new Date(),
      ...(advanceSchedule ? { nextRunAt: computeNextRunAt(frequency) } : {}),
    },
  });
}

async function runDurableMonitoring(db, monitoring, opts) {
  const website = monitoring.website;
  const workspaceId = website.workspace?.id;
  if (!workspaceId) return { ok: false, status: "error", reason: "Workspace ownership missing." };
  const frequency = monitoring.frequency || "weekly";
  const manual = Boolean(opts.manual);
  const attemptKey = manual ? validateAttemptKey(opts.attemptKey) : null;
  if (manual && !attemptKey) return { ok: false, status: "error", reason: "invalid_attempt_key" };
  const scheduleKey = manual ? `manual:${attemptKey}` : (opts.scheduleKey || scheduleKeyFor(frequency));
  const executionId = manual
    ? manualExecutionId(monitoring.id, attemptKey)
    : scheduledExecutionId(monitoring.id, scheduleKey);
  const prep = await prepareMonitoringUsage(db, monitoring);
  if (!prep.ok) {
    const advance = prep.status !== "error";
    if (prep.status === "skipped_entitlement" || prep.status === "skipped_usage" || prep.status === "skipped") {
      await markSkipped(db, monitoring, frequency, prep.status, prep.reason, { advanceSchedule: !manual && advance });
      return { ok: false, status: prep.status, reason: prep.reason, upgrade: prep.upgrade || null, expectedAiTests: prep.expectedAiTests };
    }
    await markSkipped(db, monitoring, frequency, "error", prep.reason, { advanceSchedule: !manual });
    return { ok: false, status: "error", reason: prep.reason };
  }
  let claim;
  try {
    claim = await claimMonitoringAttempt(db, {
      executionId, monitoringId: monitoring.id, workspaceId, scheduleKey, manual,
      aiTests: prep.expectedAiTests, limit: prep.limit,
    });
  } catch (error) {
    if (error?.code === "insufficient_allowance") {
      await markSkipped(db, monitoring, frequency, "skipped_usage", "Insufficient AI test allowance.", { advanceSchedule: !manual });
      return { ok: false, status: "skipped_usage", reason: "Insufficient AI test allowance.", billingStatus: "untouched" };
    }
    console.error("monitoring claim failed");
    return { ok: false, status: "error", reason: "claim_unconfirmed", billingStatus: "untouched" };
  }
  if (!claim.ok) {
    return {
      ok: false,
      status: claim.status,
      reason: claim.legacy ? "legacy_running_unreconciled" : claim.status,
      billingStatus: "untouched",
    };
  }
  let execution = { ...claim.execution, questions: prep.questions, expectedAiTests: prep.expectedAiTests };
  if (claim.resumed) {
    const resumed = await resumeDurableExecution(db, execution, workspaceId);
    if (resumed.action === "done") {
      return { ok: execution.phase === "completed", status: "skipped_idempotent", billingStatus: "untouched" };
    }
    if (resumed.action === "stop") {
      return { ok: false, status: resumed.status, billingStatus: "untouched" };
    }
    execution = { ...resumed.execution, questions: prep.questions, expectedAiTests: prep.expectedAiTests };
  }
  if (execution.phase === "claimed") {
    const budget = await beginProvider(db, monitoring, execution, workspaceId, frequency, manual);
    if (!budget.ok) return budget;
    execution = { ...execution, phase: "provider_started" };
    const provider = await collectProviderResult(db, monitoring, execution, workspaceId, website);
    if (!provider.ok) return provider;
    execution = { ...execution, byQuestion: provider.byQuestion, startedAt: provider.startedAt };
  }
  if (execution.phase === "provider_started" || execution.phase === "audit_persisted") {
    const settled = await settleDurableAudit(db, monitoring, execution, workspaceId, website, prep.expectedAiTests);
    if (!settled.ok) return settled;
    execution = { ...execution, phase: "settled", audit: settled.audit, billable: settled.billable, previous: settled.previous };
  }
  if (execution.phase === "settled") {
    return finalizeDurable(db, monitoring, execution, workspaceId, frequency, manual, website);
  }
  return { ok: false, status: execution.phase, billingStatus: "untouched" };
}

async function resumeDurableExecution(db, execution, workspaceId) {
  if (execution.phase === "completed" || execution.phase === "failed") return { action: "done" };
  if (execution.phase === "reconciliation_required") return { action: "stop", status: "reconciliation_required" };
  const now = new Date();
  const expired = new Date(execution.leaseExpiresAt).getTime() <= now.getTime();
  if (execution.phase === "provider_started") {
    if (!expired) return { action: "stop", status: "already_running" };
    await markReconciliation(db, { executionId: execution.id, workspaceId, now });
    return { action: "stop", status: "reconciliation_required" };
  }
  if (!expired) return { action: "stop", status: "already_running" };
  const fence = await acquireRecoveryLease(db, { executionId: execution.id, workspaceId, phase: execution.phase, now });
  if (!fence) return { action: "stop", status: "already_running" };
  return { action: "continue", execution: { ...execution, fence } };
}

async function beginProvider(db, monitoring, execution, workspaceId, frequency, manual) {
  const budgetConfig = readProviderBudgetConfig();
  const reason = !budgetConfig.ok
    ? "provider_budget_unverified"
    : (!budgetConfig.enabled ? (budgetConfig.killed ? "ai_provider_kill_switch" : "ai_execution_disabled") : null);
  if (reason) return failClaimed(db, monitoring, execution, workspaceId, frequency, manual, reason);
  const opened = await openProviderScanBudget(db, budgetConfig);
  if (!opened.ok) return failClaimed(db, monitoring, execution, workspaceId, frequency, manual, opened.reason || "provider_budget_unverified");
  const started = await transitionOwnedPhase(db, {
    executionId: execution.id, workspaceId, fence: execution.fence, from: "claimed", to: "provider_started",
  });
  if (!started) return { ok: false, status: "already_running", billingStatus: "untouched" };
  execution.opened = opened;
  return { ok: true };
}

async function failClaimed(db, monitoring, execution, workspaceId, frequency, manual, reason) {
  try {
    const released = await db.$transaction(async (tx) => {
      const result = await releaseMonitoringOperation(tx, {
        operationId: execution.usageOperationId,
        executionId: execution.id,
        workspaceId,
        monitoringId: monitoring.id,
        fence: execution.fence,
      });
      if (result.status !== "released") return result;
      const failed = await tx.monitoringExecution.updateMany({
        where: { id: execution.id, workspaceId, fence: execution.fence, phase: "claimed" },
        data: { phase: "failed" },
      });
      if (failed.count !== 1) throw new Error("lost_claim");
      await tx.monitoring.updateMany({
        where: { id: monitoring.id, currentExecutionId: execution.id },
        data: {
          lastStatus: "failed",
          lastError: reason,
          lastRunAt: new Date(),
          ...(manual ? {} : { nextRunAt: computeNextRunAt(frequency) }),
        },
      });
      return { status: "released" };
    });
    return {
      ok: false,
      status: "failed",
      reason,
      billingStatus: released.status === "released" ? "released" : "untouched",
      monitoringStatus: released.status === "released" ? "failed" : "lost_claim",
    };
  } catch {
    console.error("monitoring finalization failed");
    return { ok: false, status: "failed", reason, billingStatus: "untouched", monitoringStatus: "unconfirmed" };
  }
}

async function collectProviderResult(db, monitoring, execution, workspaceId, website) {
  const startedAt = new Date();
  let byQuestion;
  try {
    const auditRun = await providerBudgetStorage.run(execution.opened.state, () => runMultiAiAudit({
      brandName: website.brandName || website.domain.split(".")[0],
      websiteUrl: website.url,
      domain: website.domain,
      questions: (execution.questions || []).map((q) => q.question || q),
      category: website.category || "",
    }));
    byQuestion = auditRun.byQuestion;
  } catch {
    console.error("monitoring provider execution failed");
    await abandonProviderStart(db, execution, workspaceId, monitoring.id);
    return { ok: false, status: "reconciliation_required", reason: "provider_execution_failed", billingStatus: "untouched" };
  }
  if (allProvidersFailed(byQuestion)) {
    await observeProviderFailure(db, monitoring, execution, workspaceId);
    return { ok: false, status: "failed", reason: "all_providers_failed", billingStatus: "released", aiTestsCharged: 0 };
  }
  return { ok: true, byQuestion, startedAt };
}

async function abandonProviderStart(db, execution, workspaceId, monitoringId) {
  const updated = await db.monitoringExecution.updateMany({
    where: { id: execution.id, workspaceId, fence: execution.fence, phase: "provider_started", auditId: null },
    data: { phase: "reconciliation_required" },
  });
  if (updated.count !== 1) return;
  await db.monitoring.updateMany({
    where: { id: monitoringId, currentExecutionId: execution.id },
    data: { lastStatus: "reconciliation_required", lastError: "provider_result_unconfirmed" },
  });
}

async function observeProviderFailure(db, monitoring, execution, workspaceId) {
  let outcome = "untouched";
  try {
    outcome = await db.$transaction(async (tx) => {
      const released = await releaseMonitoringOperation(tx, {
        operationId: execution.usageOperationId,
        executionId: execution.id,
        workspaceId,
        monitoringId: monitoring.id,
        fence: execution.fence,
        allowedPhase: "provider_started",
      });
      if (released.status !== "released") return released.status;
      const failed = await tx.monitoringExecution.updateMany({
        where: { id: execution.id, workspaceId, fence: execution.fence, phase: "provider_started", auditId: null },
        data: { phase: "failed" },
      });
      if (failed.count !== 1) throw new Error("lost_claim");
      await tx.monitoring.updateMany({
        where: { id: monitoring.id, currentExecutionId: execution.id },
        data: { lastStatus: "failed", lastError: "all_providers_failed" },
      });
      return "released";
    });
  } catch {
    return;
  }
  if (outcome !== "released" || !monitoring.website?.id || typeof db.alert?.create !== "function") return;
  try {
    await db.alert.create({
      data: {
        websiteId: monitoring.website.id,
        monitoringId: monitoring.id,
        type: ALERT_TYPES.RUN_FAILED,
        severity: "high",
        title: "Monitoring run failed — all AI providers errored",
        description: "OpenAI, Perplexity, and Gemini all failed. Monitoring stays active for the next schedule.",
        data: { scheduleKey: execution.scheduleKey || null },
      },
    });
  } catch {
    console.error("monitoring failure alert was not created");
  }
}

async function settleDurableAudit(db, monitoring, execution, workspaceId, website, expectedAiTests) {
  const questions = execution.questions || [];
  let savedAudit = execution.audit || null;
  if (execution.phase === "provider_started") {
    if (!execution.byQuestion) {
      return { ok: false, status: "reconciliation_required", billingStatus: "untouched", reason: "provider_result_not_in_memory" };
    }
    const saved = await db.$transaction((tx) => persistCompletedAudit(tx, {
      clerkUserId: website.workspace.clerkUserId,
      email: website.workspace.email || null,
      v2Payload: auditPayload(website, questions, execution.byQuestion),
      startedAt: execution.startedAt || new Date(),
      allocatedWebsite: { id: website.id },
      executionLink: {
        executionId: execution.id,
        fence: execution.fence,
        workspaceId,
        monitoringId: monitoring.id,
      },
    }));
    savedAudit = saved.audit;
    execution = { ...execution, phase: "audit_persisted", audit: savedAudit, auditId: savedAudit.id };
  }
  const billable = execution.byQuestion
    ? countBillableAiTests({ byQuestion: execution.byQuestion })
    : await storedBillableCount(db, execution.auditId);
  try {
    const settled = await settleMonitoringOperation(db, {
      operationId: execution.usageOperationId,
      executionId: execution.id,
      workspaceId,
      monitoringId: monitoring.id,
      fence: execution.fence,
      actualAiTests: billable,
    });
    if (settled.status !== "committed" && settled.status !== "already_committed") {
      return { ok: false, status: "failed", reason: settled.status, billingStatus: "untouched", auditId: savedAudit?.id || null };
    }
  } catch (error) {
    if (error?.settlement === "ambiguous") {
      const current = await db.monitoringExecution.findUnique({ where: { id: execution.id } }).catch(() => null);
      if (current?.phase === "settled" || current?.phase === "completed") {
        return { ok: true, audit: savedAudit, billable, previous: null };
      }
      return { ok: false, status: "failed", reason: "usage_settlement_ambiguous", billingStatus: "ambiguous", monitoringStatus: "unconfirmed", auditId: savedAudit?.id || null };
    }
    return { ok: false, status: "failed", reason: "usage_settlement_failed", billingStatus: "untouched", auditId: savedAudit?.id || null };
  }
  const previous = savedAudit
    ? await getPreviousCompletedAudit(db, website.id, { excludeAuditId: savedAudit.id })
    : null;
  return { ok: true, audit: savedAudit, billable, previous, expectedAiTests };
}

async function storedBillableCount(db, auditId) {
  if (!auditId || !db.aiTest?.count) return 0;
  return db.aiTest.count({ where: { auditId, error: null } });
}

function auditPayload(website, questions, byQuestion) {
  const intelligence = buildIntelligence({
    brandName: website.brandName || website.domain.split(".")[0],
    byQuestion,
    category: website.category || "",
    whatTheySell: "",
    siteContext: { reachable: true },
    buyerQuestions: questions.map((q) => q.question || q),
  });
  return {
    version: 2,
    domain: website.domain,
    brand: website.brandName || website.domain.split(".")[0],
    category: website.category || "",
    websiteUrl: website.url,
    queriesRun: questions.length,
    byQuestion,
    intelligence,
  };
}

async function finalizeDurable(db, monitoring, execution, workspaceId, frequency, manual, website) {
  const nextRunAt = manual ? null : computeNextRunAt(frequency);
  let written = false;
  try {
    written = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Monitoring" WHERE "id" = ${monitoring.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "MonitoringExecution" WHERE "id" = ${execution.id} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
      const owned = await tx.monitoringExecution.findUnique({ where: { id: execution.id } });
      if (!owned || owned.fence !== execution.fence || owned.workspaceId !== workspaceId || owned.phase !== "settled") {
        return false;
      }
      const pointer = await tx.monitoring.findUnique({ where: { id: monitoring.id } });
      if (pointer?.currentExecutionId === execution.id) {
        const updated = await tx.monitoring.updateMany({
          where: { id: monitoring.id, currentExecutionId: execution.id },
          data: {
            lastStatus: "completed",
            lastError: null,
            lastRunAt: new Date(),
            ...(nextRunAt ? { nextRunAt } : {}),
          },
        });
        if (updated.count !== 1) throw new Error("pointer_update_failed");
      }
      const moved = await tx.monitoringExecution.updateMany({
        where: { id: execution.id, workspaceId, fence: execution.fence, phase: "settled" },
        data: { phase: "completed" },
      });
      if (moved.count !== 1) throw new Error("execution_completion_failed");
      return true;
    });
  } catch {
    const current = await db.monitoringExecution.findUnique({ where: { id: execution.id } }).catch(() => null);
    if (current?.phase !== "completed") {
      return { ok: false, status: "error", reason: "finalization_unconfirmed", billingStatus: "committed", monitoringStatus: "unconfirmed", auditId: execution.audit?.id || null };
    }
    written = true;
  }
  if (!written) {
    const current = await db.monitoringExecution.findUnique({ where: { id: execution.id } }).catch(() => null);
    if (current?.phase === "completed") written = true;
    else return { ok: false, status: "error", reason: "lost_claim", billingStatus: "committed", monitoringStatus: "lost_claim" };
  }
  let alertStatus = "not_attempted";
  if (execution.audit) {
    try {
      const previous = execution.previous || null;
      const alertRows = buildMonitoringAlerts({
        current: execution.audit,
        previous,
        websiteId: website.id,
        auditId: execution.audit.id,
        monitoringId: monitoring.id,
      });
      if (alertRows.length) await db.alert.createMany({ data: alertRows });
      alertStatus = "delivered";
    } catch {
      console.error("monitoring alert delivery failed");
      alertStatus = "failed";
    }
  }
  return {
    ok: true,
    status: "completed",
    auditId: execution.audit?.id || null,
    billingStatus: "committed",
    monitoringStatus: "completed",
    alertStatus,
    aiTestsCharged: execution.billable ?? null,
    expectedAiTests: execution.expectedAiTests,
  };
}

function durableMonitoringReady(db) {
  return Boolean(
    db &&
    typeof db.$transaction === "function" &&
    db.monitoringExecution &&
    typeof db.monitoringExecution.create === "function" &&
    typeof db.monitoringExecution.updateMany === "function"
  );
}

/**
 * Execute one monitoring run using existing multi-AI + persistence stack.
 * Shared path for cron and Run Now — entitlement + usage reservation before AI calls.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {object} monitoring — includes website.workspace (+ subscription preferred)
 * @param {{ manual?: boolean, scheduleKey?: string }} [opts]
 */
export async function executeMonitoringRun(db, monitoring, opts = {}) {
  const website = monitoring.website;
  if (!website) {
    return { ok: false, status: "error", reason: "Website missing on monitoring record." };
  }

  const clerkUserId = website.workspace?.clerkUserId;
  if (!clerkUserId) {
    return { ok: false, status: "error", reason: "Workspace ownership missing." };
  }
  if (!durableMonitoringReady(db)) {
    return { ok: false, status: "error", reason: "durable_execution_unavailable", billingStatus: "untouched" };
  }

  // Load subscription for entitlement (cron path may not include it)
  if (website.workspace?.id && !website.workspace.subscription) {
    const fullWs = await db.workspace.findUnique({
      where: { id: website.workspace.id },
      include: { subscription: true },
    });
    if (fullWs) website.workspace = fullWs;
  }

  return runDurableMonitoring(db, monitoring, opts);
}

export async function finalizeOwnedMonitoring(db, monitoring, { claimToken, lastStatus, lastError, nextRunAt = null } = {}) {
  const lastRunAt = new Date();
  const errorText = lastError == null ? null : String(lastError).slice(0, 500);
  if (claimToken && typeof db.$queryRaw === "function") {
    try {
      const rows = nextRunAt
        ? await db.$queryRaw`
            UPDATE "Monitoring"
            SET "lastStatus" = ${lastStatus},
                "lastError" = ${errorText},
                "lastRunAt" = ${utcTimestamp(lastRunAt)}::timestamp(3),
                "nextRunAt" = ${utcTimestamp(nextRunAt)}::timestamp(3),
                "updatedAt" = NOW()
            WHERE "id" = ${monitoring.id}
              AND "lastStatus" = 'running'
              AND xmin::text = ${claimToken}
            RETURNING "id"`
        : await db.$queryRaw`
            UPDATE "Monitoring"
            SET "lastStatus" = ${lastStatus},
                "lastError" = ${errorText},
                "lastRunAt" = ${utcTimestamp(lastRunAt)}::timestamp(3),
                "updatedAt" = NOW()
            WHERE "id" = ${monitoring.id}
              AND "lastStatus" = 'running'
              AND xmin::text = ${claimToken}
            RETURNING "id"`;
      return { written: Array.isArray(rows) && rows.length === 1, confirmed: true };
    } catch {
      console.error("monitoring finalization failed");
      return { written: false, confirmed: false };
    }
  }
  try {
    await db.monitoring.update({
      where: { id: monitoring.id },
      data: {
        lastStatus,
        lastError: errorText,
        lastRunAt,
        ...(nextRunAt ? { nextRunAt } : {}),
      },
    });
    return { written: true, confirmed: true };
  } catch {
    console.error("monitoring finish failed");
    return { written: false, confirmed: false };
  }
}


export async function processDueMonitoring(db, { limit = 10, now = new Date() } = {}) {
  const due = await db.monitoring.findMany({
    where: {
      active: true,
      nextRunAt: { lte: now },
    },
    take: limit,
    orderBy: { nextRunAt: "asc" },
    include: {
      website: { include: { workspace: { include: { subscription: true } } } },
    },
  });

  const results = [];
  for (const m of due) {
    try {
      const r = await executeMonitoringRun(db, m, { manual: false });
      results.push({ monitoringId: m.id, websiteId: m.websiteId, ...r });
    } catch (e) {
      console.error("processDueMonitoring item error:", e?.message || e);
      results.push({
        monitoringId: m.id,
        websiteId: m.websiteId,
        ok: false,
        status: "error",
        reason: "Monitoring run failed.",
      });
    }
  }
  return { processed: results.length, results };
}
