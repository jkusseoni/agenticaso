import { validateAttemptKey } from "./attempt-identity.js";

/**
 * Pending Run Now identity for one browser tab.
 * sessionStorage is scoped by account and monitor, and stores only the attempt
 * key plus whether an earlier response was ambiguous.
 *
 * A reload of the same tab keeps the pending key. A separate tab, another
 * device, or cleared browser storage does not. The server still refuses a
 * second unresolved execution. After a completed run, a new tab can start a
 * new intentional attempt because it never saw the original key.
 * Storage failure keeps the key in memory for this page load only.
 */

const STORAGE_PREFIX = "agenticaso.monitoring.pending-attempt.v1";

export function pendingAttemptStorageKey(accountId, monitoringId) {
  return `${STORAGE_PREFIX}:${accountId}:${monitoringId}`;
}

export function loadPendingAttempt(storage, accountId, monitoringId) {
  try {
    if (!accountId || !monitoringId || !storage?.getItem) return null;
    const raw = storage.getItem(pendingAttemptStorageKey(accountId, monitoringId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const attemptKey = validateAttemptKey(parsed?.attemptKey);
    if (!attemptKey || Object.keys(parsed).some((key) => key !== "attemptKey" && key !== "ambiguous")) {
      return null;
    }
    return { attemptKey, ambiguous: parsed.ambiguous === true };
  } catch {
    return null;
  }
}

export function savePendingAttempt(storage, accountId, monitoringId, record) {
  try {
    const attemptKey = validateAttemptKey(record?.attemptKey);
    if (!accountId || !monitoringId || !attemptKey || !storage?.setItem) return false;
    storage.setItem(pendingAttemptStorageKey(accountId, monitoringId), JSON.stringify({
      attemptKey,
      ambiguous: record.ambiguous === true,
    }));
    return true;
  } catch {
    return false;
  }
}

export function clearPendingAttempt(storage, accountId, monitoringId) {
  try {
    storage?.removeItem?.(pendingAttemptStorageKey(accountId, monitoringId));
    return true;
  } catch {
    return false;
  }
}

const DEFINITIVE_REJECTION = new Set([400, 401, 402, 403, 404, 409, 422]);

export function classifyRunResponse({ status, ambiguousBefore = false, body = null }) {
  if (typeof status !== "number") return { clear: false, ambiguous: true };
  if (status >= 200 && status < 300) {
    if (typeof body?.run?.status === "string" && body.run.status.length > 0) {
      return { clear: true, ambiguous: false };
    }
    return { clear: false, ambiguous: true };
  }
  if (status >= 500 || ambiguousBefore || !DEFINITIVE_REJECTION.has(status)) {
    return { clear: false, ambiguous: true };
  }
  return { clear: true, ambiguous: false };
}

export function classifyTransportFailure(error) {
  const name = error?.name;
  const ambiguous = error instanceof TypeError
    || name === "AbortError"
    || name === "TimeoutError"
    || error?.keepAttempt === true
    || error?.outcome?.ambiguous === true;
  return { clear: false, ambiguous: ambiguous || true };
}

export function startRunAttempt({ storage, accountId, monitoringId, inFlight, memory, mint }) {
  if (inFlight?.current) return { accepted: false, reason: "in_flight" };
  if (!accountId || !monitoringId) return { accepted: false, reason: "missing_scope" };
  const stored = loadPendingAttempt(storage, accountId, monitoringId);
  const remembered = memory?.accountId === accountId && memory?.monitoringId === monitoringId
    && validateAttemptKey(memory.attemptKey)
    ? memory
    : null;
  const existing = stored || remembered;
  const attemptKey = existing?.attemptKey || mint();
  if (!validateAttemptKey(attemptKey)) return { accepted: false, reason: "invalid_key" };
  const record = {
    attemptKey,
    ambiguous: existing?.ambiguous === true,
    accountId,
    monitoringId,
  };
  const persisted = savePendingAttempt(storage, accountId, monitoringId, record);
  inFlight.current = true;
  return { accepted: true, attemptKey, ambiguous: record.ambiguous, persisted, record };
}

export function finishRunAttempt({ storage, accountId, monitoringId, record, outcome }) {
  if (!record || record.accountId !== accountId || record.monitoringId !== monitoringId) return record || null;
  if (outcome?.clear === true) {
    clearPendingAttempt(storage, accountId, monitoringId);
    return null;
  }
  const next = { ...record, ambiguous: true };
  savePendingAttempt(storage, accountId, monitoringId, next);
  return next;
}
