import { isRecoveryAdminAuthorized } from "../billing/visibility-recovery-rbac.js";

/**
 * Authorized read-only inspection for a monitoring execution.
 * There is no customer route. Reading requires monitoring.recovery.read.
 * A visibility permission is not accepted. Inspection cannot settle, release,
 * or replay a provider call.
 */
export async function inspectMonitoringExecution(db, input, { actor, policy } = {}) {
  const executionId = input?.executionId;
  if (typeof executionId !== "string" || !executionId) return { status: "invalid" };
  if (input.workspaceId != null && typeof input.workspaceId !== "string") return { status: "invalid" };
  const execution = await db.monitoringExecution.findUnique({
    where: { id: executionId },
    include: {
      usageOperation: true,
      audit: { select: { id: true, status: true, websiteId: true, completedAt: true } },
      monitoring: { select: { id: true, websiteId: true, lastStatus: true, lastError: true, currentExecutionId: true } },
    },
  });
  if (!execution) return { status: "not_found" };
  if (typeof input.workspaceId === "string" && input.workspaceId !== execution.workspaceId) {
    return { status: "denied" };
  }
  const allowed = isRecoveryAdminAuthorized(policy, {
    actorId: actor?.id,
    workspaceId: execution.workspaceId,
    permission: "monitoring.recovery.read",
  });
  if (!allowed) return { status: "denied" };
  return {
    status: "ok",
    inspection: {
      executionId: execution.id,
      workspaceId: execution.workspaceId,
      monitoringId: execution.monitoringId,
      websiteId: execution.websiteId,
      phase: execution.phase,
      manual: execution.manual === true,
      scheduleKey: execution.scheduleKey,
      usageOperation: execution.usageOperation ? {
        id: execution.usageOperation.id,
        purpose: execution.usageOperation.purpose,
        status: execution.usageOperation.status,
        reservedAiTests: execution.usageOperation.reservedAiTests,
        actualAiTests: execution.usageOperation.actualAiTests,
      } : null,
      audit: execution.audit ? {
        id: execution.audit.id,
        status: execution.audit.status,
        websiteId: execution.audit.websiteId,
        completedAt: execution.audit.completedAt,
      } : null,
      monitor: execution.monitoring ? {
        id: execution.monitoring.id,
        lastStatus: execution.monitoring.lastStatus,
        lastError: execution.monitoring.lastError,
        currentExecutionId: execution.monitoring.currentExecutionId,
      } : null,
      reconciliationReason: execution.phase === "reconciliation_required"
        ? (execution.monitoring?.lastError || "reconciliation_required")
        : null,
    },
  };
}
