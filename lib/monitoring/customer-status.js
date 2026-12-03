import { manualExecutionId, validateAttemptKey } from "./attempt-identity.js";

/**
 * Customer copy for a monitor the signed-in user owns.
 * A missing attempt key is not treated as identification of some other run.
 * Completing the monitor's current execution does not clear a different pending key.
 */

export function customerMonitoringSummary({ lastStatus = null, execution = null, operation = null, reviewCount = 0 } = {}) {
  const phase = execution?.phase || null;
  let state = "running";
  if (phase === "completed" || (!phase && lastStatus === "completed")) state = "completed";
  else if (phase === "failed" || (!phase && lastStatus === "failed")) state = "failed";
  else if (phase === "reconciliation_required" || (!phase && lastStatus === "reconciliation_required")) state = "under_review";
  else state = "running";

  const billing = operation?.status === "reserved" || operation?.status === "committed" || operation?.status === "released"
    ? operation.status
    : "unknown";
  const blocked = state === "under_review";
  const reviewStarted = reviewCount > 0;
  return {
    state,
    billing,
    blocked,
    reviewStarted,
    message: blocked
      ? (reviewStarted
        ? "Monitoring is temporarily blocked while this run is under review. Another run will not start automatically. Usage may require verification."
        : "Monitoring is temporarily blocked. Another run will not start automatically. Usage may require verification.")
      : null,
  };
}

export function shouldClearPendingAttempt({ pendingKey, lookedUpAttempt }) {
  if (!pendingKey || lookedUpAttempt?.identified !== true || lookedUpAttempt.attemptKey !== pendingKey) return false;
  return lookedUpAttempt.summary?.state === "completed" || lookedUpAttempt.summary?.state === "failed";
}

export async function customerAttemptStatus(db, { monitoring, attemptKey }) {
  if (!validateAttemptKey(attemptKey)) return { identified: false, reason: "invalid_attempt" };
  const executionId = manualExecutionId(monitoring.id, attemptKey);
  const execution = await db.monitoringExecution.findUnique({
    where: { id: executionId },
    include: { usageOperation: { select: { status: true, purpose: true } } },
  });
  const workspaceId = monitoring.workspaceId || monitoring.website?.workspaceId || null;
  if (!execution || execution.monitoringId !== monitoring.id || (workspaceId && execution.workspaceId !== workspaceId)) {
    return { identified: false, reason: "attempt_not_found" };
  }
  const reviewCount = db.monitoringRecoveryReview?.count
    ? await db.monitoringRecoveryReview.count({ where: { executionId: execution.id, workspaceId: execution.workspaceId } })
    : 0;
  return {
    identified: true,
    attemptKey,
    isCurrent: monitoring.currentExecutionId === execution.id,
    summary: customerMonitoringSummary({
      execution,
      operation: execution.usageOperation,
      reviewCount,
    }),
  };
}
