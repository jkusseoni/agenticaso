import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  classifyVisibilityResponse,
  classifyVisibilityTransportFailure,
  finishVisibilityAttempt,
  loadPendingVisibilityAttempt,
  pendingVisibilityStorageKey,
  startVisibilityAttempt,
  visibilityCustomerStatus,
} from "../visibility-attempt.js";

const account = "user_123456789";
const site = { url: "https://example.com" };
const key = "visibility-attempt-key01";

function memoryStorage(initial = new Map()) {
  return {
    getItem(name) { return initial.has(name) ? initial.get(name) : null; },
    setItem(name, value) { initial.set(name, String(value)); },
    removeItem(name) { initial.delete(name); },
  };
}

function failingStorage() {
  return {
    getItem() { throw new Error("storage blocked"); },
    setItem() { throw new Error("storage blocked"); },
    removeItem() { throw new Error("storage blocked"); },
  };
}

test("the dashboard sends one stored key and replays it for the same site", () => {
  const source = readFileSync("app/dashboard/page.js", "utf8");
  assert.match(source, /idempotencyKey: started\.attemptKey/);
  assert.match(source, /startVisibilityAttempt/);
  const home = readFileSync("app/page.js", "utf8");
  assert.match(home, /fetch\("\/api\/visibility\/v2"/);
  assert.equal(home.includes('fetch("/api/visibility",'), false);
  assert.equal(home.includes('fetch("/api/visibility")'), false);
  assert.match(home, /idempotencyKey: started\.attemptKey/);
  assert.match(home, /startVisibilityAttempt/);
  const storage = memoryStorage();
  const first = startVisibilityAttempt({
    storage, accountId: account, inputs: site, inFlight: { current: false }, memory: null,
    mint: () => key,
  });
  const retry = startVisibilityAttempt({
    storage, accountId: account, inputs: site, inFlight: { current: false }, memory: null,
    mint: () => { throw new Error("must reuse"); },
  });
  assert.equal(retry.attemptKey, first.attemptKey);
  assert.equal(loadPendingVisibilityAttempt(storage, account, site).attemptKey, key);
});

test("a different site keeps the unresolved key and a later rejection does not erase it", () => {
  const storage = memoryStorage();
  const first = startVisibilityAttempt({
    storage, accountId: account, inputs: site, inFlight: { current: false }, memory: null, mint: () => key,
  });
  const other = { url: "https://other.example" };
  const second = startVisibilityAttempt({
    storage, accountId: account, inputs: other, inFlight: { current: false }, memory: null,
    mint: () => "visibility-attempt-key02",
  });
  assert.equal(second.attemptKey, "visibility-attempt-key02");
  assert.equal(loadPendingVisibilityAttempt(storage, account, site).attemptKey, key);
  const ambiguous = finishVisibilityAttempt({
    storage, accountId: account, inputs: site, record: first.record,
    outcome: classifyVisibilityTransportFailure(new TypeError("network")),
  });
  const kept = finishVisibilityAttempt({
    storage, accountId: account, inputs: site, record: ambiguous,
    outcome: classifyVisibilityResponse({ status: 402, ambiguousBefore: true, body: { code: "ENTITLEMENT_REQUIRED" } }),
  });
  assert.equal(kept.attemptKey, key);
  assert.equal(loadPendingVisibilityAttempt(storage, account, other).attemptKey, "visibility-attempt-key02");
});

test("clears only a definitive terminal result or a first pre-reservation rejection", () => {
  const storage = memoryStorage();
  const record = { attemptKey: key, ambiguous: false, accountId: account, scope: JSON.stringify({ url: "https://example.com", brand: "", questions: [] }), inputs: site };
  assert.equal(finishVisibilityAttempt({
    storage, accountId: account, inputs: site, record,
    outcome: classifyVisibilityResponse({ status: 200, body: { usage: { billingStatus: "confirmed" } } }),
  }), null);
  const fresh = { ...record };
  assert.equal(finishVisibilityAttempt({
    storage, accountId: account, inputs: site, record: fresh,
    outcome: classifyVisibilityResponse({ status: 402, ambiguousBefore: false, body: { code: "ENTITLEMENT_REQUIRED" } }),
  }), null);
  const savedUnconfirmed = finishVisibilityAttempt({
    storage, accountId: account, inputs: site, record: { ...record },
    outcome: classifyVisibilityResponse({
      status: 200,
      body: { persistence: { saved: true, auditId: "audit-1" }, usage: { billingStatus: "unconfirmed" } },
    }),
  });
  assert.equal(savedUnconfirmed.attemptKey, key);
  assert.equal(classifyVisibilityResponse({
    status: 200,
    body: { persistence: { saved: false }, usage: { billingStatus: "confirmed" } },
  }).clear, false);
  const held = finishVisibilityAttempt({
    storage, accountId: account, inputs: site, record: { ...record },
    outcome: classifyVisibilityResponse({ status: 200, body: { usage: { billingStatus: "under_review" } } }),
  });
  assert.equal(held.attemptKey, key);
  assert.equal(held.ambiguous, true);
  for (const error of [
    Object.assign(new Error("timed out"), { name: "TimeoutError" }),
    Object.assign(new Error("aborted"), { name: "AbortError" }),
    new TypeError("network"),
  ]) {
    assert.equal(classifyVisibilityTransportFailure(error).clear, false);
  }
  for (const status of [500, 503, 504, 429]) {
    const outcome = classifyVisibilityResponse({ status, ambiguousBefore: false, body: { billingStatus: "unconfirmed" } });
    assert.equal(outcome.clear, false);
  }
});

test("storage failure, account scope, and a second click stay safe", () => {
  const blocked = failingStorage();
  const started = startVisibilityAttempt({
    storage: blocked, accountId: account, inputs: site, inFlight: { current: false }, memory: null, mint: () => key,
  });
  assert.equal(started.persisted, false);
  const remembered = startVisibilityAttempt({
    storage: blocked, accountId: account, inputs: site, inFlight: { current: false }, memory: started.record,
    mint: () => "visibility-attempt-key02",
  });
  assert.equal(remembered.attemptKey, key);
  const storage = memoryStorage();
  const inFlight = { current: false };
  const first = startVisibilityAttempt({
    storage, accountId: account, inputs: site, inFlight, memory: null, mint: () => key,
  });
  const second = startVisibilityAttempt({
    storage, accountId: account, inputs: site, inFlight, memory: first.record, mint: () => "visibility-attempt-key02",
  });
  assert.equal(second.reason, "in_flight");
  assert.equal(loadPendingVisibilityAttempt(storage, "user_other_account", site), null);
  assert.notEqual(pendingVisibilityStorageKey(account, site), pendingVisibilityStorageKey(account, { url: "https://other.example" }));
  const raw = storage.getItem(pendingVisibilityStorageKey(account, site));
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["ambiguous", "attemptKey"]);
  const status = visibilityCustomerStatus({ usage: { billingStatus: "under_review", notice: "This request is under review. Do not start another check for this result." } });
  assert.equal(status.notice.includes("vis_"), false);
});
