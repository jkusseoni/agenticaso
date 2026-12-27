/**
 * Pending Visibility V2 identity for one browser tab.
 *
 * The key is stored before the request and reused after a network failure,
 * timeout, ambiguous response, or reload of the same tab. It is scoped to the
 * signed-in account and the material scan inputs the client sends.
 *
 * Limitations:
 * - sessionStorage is per tab. Another tab does not see this key and can mint
 *   its own. The server still allows only one unresolved visibility operation
 *   per workspace, so the other tab cannot start a second provider wave.
 * - Another device does not see this key. A completed scan can be started
 *   again there as a new request. An unresolved scan returns the in-progress
 *   status instead of a second provider wave.
 * - If the browser rejects storage, the key stays in memory for this page
 *   load only. A reload can then mint a new key. That is the only path that
 *   can separate a retry from the original request.
 * - This record is not a server lookup. The next re-audit replays the same
 *   request. It does not reveal operation ids, provider evidence, or errors.
 */

const STORAGE_PREFIX = "agenticaso.visibility.pending-attempt.v1";
const KEY_PATTERN = /^[A-Za-z0-9_-]{16,80}$/;

export function validateVisibilityAttemptKey(value) {
  const key = String(value || "").trim();
  return KEY_PATTERN.test(key) ? key : null;
}

export function visibilityAttemptScope(inputs = {}) {
  const url = String(inputs.url || "").trim();
  const brand = String(inputs.brand || "").trim().slice(0, 80);
  const single = String(inputs.question || "").trim().slice(0, 300);
  const questions = Array.isArray(inputs.questions)
    ? inputs.questions.map((item) => String(item || "").trim().slice(0, 300)).filter(Boolean)
    : single ? [single] : [];
  return JSON.stringify({ url, brand, questions });
}

export function pendingVisibilityStorageKey(accountId, inputs) {
  return `${STORAGE_PREFIX}:${accountId}:${visibilityAttemptScope(inputs)}`;
}

export function loadPendingVisibilityAttempt(storage, accountId, inputs) {
  try {
    if (!accountId || !storage?.getItem) return null;
    const raw = storage.getItem(pendingVisibilityStorageKey(accountId, inputs));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const attemptKey = validateVisibilityAttemptKey(parsed?.attemptKey);
    if (!attemptKey || Object.keys(parsed).some((key) => key !== "attemptKey" && key !== "ambiguous")) return null;
    return { attemptKey, ambiguous: parsed.ambiguous === true };
  } catch {
    return null;
  }
}

export function savePendingVisibilityAttempt(storage, accountId, inputs, record) {
  try {
    const attemptKey = validateVisibilityAttemptKey(record?.attemptKey);
    if (!accountId || !attemptKey || !storage?.setItem) return false;
    storage.setItem(pendingVisibilityStorageKey(accountId, inputs), JSON.stringify({
      attemptKey,
      ambiguous: record.ambiguous === true,
    }));
    return true;
  } catch {
    return false;
  }
}

export function clearPendingVisibilityAttempt(storage, accountId, inputs) {
  try {
    storage?.removeItem?.(pendingVisibilityStorageKey(accountId, inputs));
    return true;
  } catch {
    return false;
  }
}

export function classifyVisibilityResponse({ status, ambiguousBefore = false, body = null }) {
  if (typeof status !== "number") return { clear: false, ambiguous: true };
  const billingStatus = body?.usage?.billingStatus || body?.billingStatus || null;
  if (status >= 200 && status < 300) {
    const saved = body?.persistence?.saved === true;
    if (saved && billingStatus !== "confirmed") return { clear: false, ambiguous: true };
    if (billingStatus === "confirmed" && (saved || body?.persistence == null)) {
      return { clear: true, ambiguous: false };
    }
    if (billingStatus === "released" && !saved) return { clear: true, ambiguous: false };
    return { clear: false, ambiguous: true };
  }
  if (ambiguousBefore) return { clear: false, ambiguous: true };
  if (status === 401 || status === 402 || status === 403 || status === 422) {
    return { clear: true, ambiguous: false };
  }
  if (status === 409 && body?.code === "idempotency_conflict") {
    return { clear: true, ambiguous: false };
  }
  return { clear: false, ambiguous: true };
}

export function classifyVisibilityTransportFailure(error) {
  const name = error?.name;
  const ambiguous = error instanceof TypeError
    || name === "AbortError"
    || name === "TimeoutError"
    || error?.keepAttempt === true;
  return { clear: false, ambiguous: ambiguous || true };
}

export function startVisibilityAttempt({ storage, accountId, inputs, inFlight, memory, mint }) {
  if (inFlight?.current) return { accepted: false, reason: "in_flight" };
  const scope = visibilityAttemptScope(inputs);
  if (!accountId || !JSON.parse(scope).url) return { accepted: false, reason: "missing_scope" };
  const stored = loadPendingVisibilityAttempt(storage, accountId, inputs);
  const remembered = memory?.accountId === accountId && memory?.scope === scope
    && validateVisibilityAttemptKey(memory.attemptKey)
    ? memory
    : null;
  const existing = stored || remembered;
  const attemptKey = existing?.attemptKey || mint();
  if (!validateVisibilityAttemptKey(attemptKey)) return { accepted: false, reason: "invalid_key" };
  const record = {
    attemptKey,
    ambiguous: existing?.ambiguous === true,
    accountId,
    scope,
    inputs,
  };
  const persisted = savePendingVisibilityAttempt(storage, accountId, inputs, record);
  inFlight.current = true;
  return { accepted: true, attemptKey, ambiguous: record.ambiguous, persisted, record };
}

export function finishVisibilityAttempt({ storage, accountId, inputs, record, outcome }) {
  const scope = visibilityAttemptScope(inputs);
  if (!record || record.accountId !== accountId || record.scope !== scope) return record || null;
  if (outcome?.clear === true) {
    clearPendingVisibilityAttempt(storage, accountId, inputs);
    return null;
  }
  const next = { ...record, ambiguous: true };
  savePendingVisibilityAttempt(storage, accountId, inputs, next);
  return next;
}

export function visibilityCustomerStatus(body) {
  const billingStatus = body?.usage?.billingStatus || body?.billingStatus || null;
  const serverNotice = body?.usage?.notice || body?.notice;
  if (typeof serverNotice === "string" && serverNotice.length > 0 && serverNotice.length <= 240) {
    return { billingStatus, notice: serverNotice };
  }
  const notices = {
    confirmed: "Re-audit saved.",
    released: "This re-audit was released before the check ran.",
    under_review: "This re-audit is under review. The next re-audit continues the same request.",
    unconfirmed: "This re-audit is not confirmed. The next re-audit continues the same request.",
    running: "Another visibility check is already open. The next re-audit continues the same request.",
  };
  return {
    billingStatus,
    notice: notices[billingStatus] || "This re-audit is not confirmed. The next re-audit continues the same request.",
  };
}

// Never resend the execution POST automatically. A status lookup deliberately
// omits "url" so older servers reject it instead of starting a new audit.
export async function resolveVisibilityResponse(submit, { url, idempotencyKey }, {
  lookup = fetch, wait = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  let original;
  let transportError;
  try {
    const res = await submit();
    const body = await res.json().catch(() => null);
    original = { res, body: body || {} };
    const state = body?.usage?.billingStatus || body?.billingStatus;
    if (state && state !== "unconfirmed") return original;
    if (res.status < 500 && (body || !res.ok) && state !== "unconfirmed") return original;
  } catch (error) {
    transportError = error;
  }
  for (const delay of [1500, 4000, 8000]) {
    await wait(delay);
    try {
      const res = await lookup("/api/visibility/v2", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ statusUrl: url, idempotencyKey }),
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 202) continue;
      if (!res.ok) break;
      const body = await res.json();
      if (body?.persistence?.saved === true && body.persistence.auditId &&
          body.usage?.billingStatus === "confirmed") return { res, body };
      break;
    } catch {
      break;
    }
  }
  if (original) return original;
  throw transportError;
}
