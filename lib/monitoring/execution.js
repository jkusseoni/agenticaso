import { randomBytes } from "node:crypto";
import { reserveLinkedOperation } from "../billing/visibility-reservation.js";
import { releaseMonitoringOperation } from "../billing/monitoring-settlement.js";

export const MONITORING_STALE_MS = 15 * 60 * 1000;

export const MONITORING_PHASES = Object.freeze([
  "claimed",
  "provider_started",
  "audit_persisted",
  "settled",
  "completed",
  "failed",
  "reconciliation_required",
]);

export const UNRESOLVED_PHASES = Object.freeze([
  "claimed",
  "provider_started",
  "audit_persisted",
  "settled",
  "reconciliation_required",
]);

export const RECOVERABLE_PHASES = Object.freeze(["claimed", "audit_persisted", "settled"]);

export const MONITORING_OPERATOR_RECOVERY = [
  "Quiesce workers still running the previous monitoring code before enabling this path.",
  "A claimed operation whose provider marker was never written may be released with releaseUnstartedMonitoringExecution, or resumed by stale recovery as the first provider start.",
  "provider_started without an audit, and reconciliation_required, must not be released or sent to a provider. Compare provider evidence outside this process before any manual billing decision.",
  "audit_persisted recovery settles the linked operation once. settled recovery only finalizes the monitor row.",
  "A legacy running monitor without an execution becomes reconciliation_required. Its old aggregate reservation is not released.",
  "While an execution is unresolved, that monitor cannot start a later scheduled or manual window, so reserved credits cannot stack.",
].join(" ");

const ATTEMPT_KEY = /^[A-Za-z0-9_-]{16,80}$/;

export function validateAttemptKey(value) {
  return typeof value === "string" && ATTEMPT_KEY.test(value) ? value : null;
}

export function scheduledExecutionId(monitoringId, scheduleKey) {
  return `sched:${monitoringId}:${scheduleKey}`;
}

export function manualExecutionId(monitoringId, attemptKey) {
  return `manual:${monitoringId}:${attemptKey}`;
}

export function usageOperationIdForExecution(executionId) {
  return `usage:${executionId}`;
}

function fenceToken() {
  return randomBytes(16).toString("hex");
}

function leaseEnd(now) {
  return new Date(now.getTime() + MONITORING_STALE_MS);
}

async function ownedMonitor(tx, monitoringId, workspaceId) {
  const monitor = await tx.monitoring.findUnique({
    where: { id: monitoringId },
    include: { website: { select: { id: true, workspaceId: true } } },
  });
  if (!monitor?.website || monitor.website.workspaceId !== workspaceId) return null;
  return monitor;
}

export async function claimMonitoringAttempt(db, {
  executionId, monitoringId, workspaceId, scheduleKey, manual = false, aiTests, limit = null, now = new Date(),
}) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Monitoring" WHERE "id" = ${monitoringId} FOR UPDATE`;
    const monitor = await ownedMonitor(tx, monitoringId, workspaceId);
    if (!monitor) return { ok: false, status: "workspace_mismatch" };
    if (monitor.lastStatus === "reconciliation_required") {
      return { ok: false, status: "reconciliation_required" };
    }
    const any = await tx.monitoringExecution.findFirst({ where: { monitoringId } });
    if (monitor.lastStatus === "running" && !any) {
      await tx.monitoring.update({
        where: { id: monitoringId },
        data: { lastStatus: "reconciliation_required", lastError: "legacy_running_unreconciled" },
      });
      return { ok: false, status: "reconciliation_required", legacy: true };
    }
    const same = await tx.monitoringExecution.findUnique({
      where: { monitoringId_scheduleKey: { monitoringId, scheduleKey } },
    });
    if (same) return { ok: true, execution: same, resumed: true };
    const blocking = await tx.monitoringExecution.findFirst({
      where: { monitoringId, phase: { in: [...UNRESOLVED_PHASES] } },
    });
    if (blocking) {
      return {
        ok: false,
        status: blocking.phase === "reconciliation_required" ? "reconciliation_required" : "already_running",
        execution: blocking,
      };
    }
    if (!monitor.websiteId) return { ok: false, status: "workspace_mismatch" };
    const fence = fenceToken();
    const execution = await tx.monitoringExecution.create({
      data: {
        id: executionId,
        monitoringId,
        websiteId: monitor.websiteId,
        workspaceId,
        scheduleKey,
        manual,
        fence,
        phase: "claimed",
        leaseExpiresAt: leaseEnd(now),
      },
    });
    const reserved = await reserveLinkedOperation(tx, {
      operationId: usageOperationIdForExecution(executionId),
      workspaceId,
      aiTests,
      limit,
      now,
      purpose: "monitoring",
    });
    if (reserved.status !== "reserved") {
      const error = new Error(reserved.status || "reservation_failed");
      error.code = reserved.status || "reservation_failed";
      throw error;
    }
    await tx.monitoringExecution.update({
      where: { id: executionId },
      data: { usageOperationId: reserved.operationId },
    });
    await tx.monitoring.update({
      where: { id: monitoringId },
      data: {
        currentExecutionId: executionId,
        lastStatus: "running",
        lastScheduleKey: scheduleKey,
        lastError: null,
        lastRunAt: now,
      },
    });
    return {
      ok: true,
      resumed: false,
      execution: { ...execution, usageOperationId: reserved.operationId },
      reserved: reserved.reserved,
    };
  });
}

export async function transitionOwnedPhase(db, {
  executionId, workspaceId, fence, from, to, now = new Date(), extra = {},
}) {
  const where = { id: executionId, workspaceId, fence, phase: from };
  if (from === "claimed" && to === "provider_started") where.leaseExpiresAt = { gt: now };
  const updated = await db.monitoringExecution.updateMany({
    where,
    data: { phase: to, ...extra },
  });
  return updated.count === 1;
}

export async function acquireRecoveryLease(db, {
  executionId, workspaceId, phase, now = new Date(),
}) {
  if (!RECOVERABLE_PHASES.includes(phase)) return null;
  const fence = fenceToken();
  const updated = await db.monitoringExecution.updateMany({
    where: {
      id: executionId,
      workspaceId,
      phase,
      leaseExpiresAt: { lte: now },
    },
    data: { fence, leaseExpiresAt: leaseEnd(now) },
  });
  return updated.count === 1 ? fence : null;
}

export async function markReconciliation(db, { executionId, workspaceId, now = new Date() }) {
  const updated = await db.monitoringExecution.updateMany({
    where: {
      id: executionId,
      workspaceId,
      phase: "provider_started",
      auditId: null,
      leaseExpiresAt: { lte: now },
    },
    data: { phase: "reconciliation_required" },
  });
  if (updated.count !== 1) return false;
  const execution = await db.monitoringExecution.findUnique({ where: { id: executionId } });
  if (!execution) return false;
  await db.monitoring.updateMany({
    where: { id: execution.monitoringId, currentExecutionId: executionId },
    data: { lastStatus: "reconciliation_required", lastError: "provider_result_unconfirmed" },
  });
  return true;
}

export async function releaseUnstartedMonitoringExecution(db, {
  executionId, workspaceId, fence, confirm,
}) {
  if (confirm !== "release_unstarted") return { status: "confirmation_required" };
  return db.$transaction(async (tx) => {
    const execution = await tx.monitoringExecution.findUnique({ where: { id: executionId } });
    if (!execution || execution.workspaceId !== workspaceId || execution.fence !== fence) {
      return { status: "lost_claim" };
    }
    const released = await releaseMonitoringOperation(tx, {
      operationId: execution.usageOperationId,
      executionId,
      workspaceId,
      monitoringId: execution.monitoringId,
      fence,
    });
    if (released.status !== "released") return released;
    const failed = await tx.monitoringExecution.updateMany({
      where: { id: executionId, workspaceId, fence, phase: "claimed" },
      data: { phase: "failed" },
    });
    if (failed.count !== 1) throw new Error("Monitoring release lost ownership");
    await tx.monitoring.updateMany({
      where: { id: execution.monitoringId, currentExecutionId: executionId },
      data: { lastStatus: "failed", lastError: "reservation_released" },
    });
    return { status: "released" };
  });
}
