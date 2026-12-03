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
