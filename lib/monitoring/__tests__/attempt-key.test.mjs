import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyRunResponse,
  classifyTransportFailure,
  clearPendingAttempt,
  finishRunAttempt,
  loadPendingAttempt,
  pendingAttemptStorageKey,
  startRunAttempt,
} from "../attempt-key.js";

function memoryStorage(initial = new Map()) {
  return {
    store: initial,
    getItem(key) { return initial.has(key) ? initial.get(key) : null; },
    setItem(key, value) { initial.set(key, String(value)); },
    removeItem(key) { initial.delete(key); },
  };
}

function failingStorage() {
  return {
    getItem() { throw new Error("storage blocked"); },
    setItem() { throw new Error("storage blocked"); },
    removeItem() { throw new Error("storage blocked"); },
  };
}

const account = "user_123456789";
const monitor = "mon_123456789";
const key = "attempt-key-000001";

describe("manual attempt key persistence", () => {
  it("reloads the same pending key for the same account and monitor", () => {
    const storage = memoryStorage();
    const first = startRunAttempt({
      storage, accountId: account, monitoringId: monitor, inFlight: { current: false }, memory: null,
      mint: () => key,
    });
    const reloaded = loadPendingAttempt(storage, account, monitor);
    assert.equal(reloaded.attemptKey, first.attemptKey);
    assert.equal(reloaded.ambiguous, false);
    const retry = startRunAttempt({
      storage, accountId: account, monitoringId: monitor, inFlight: { current: false }, memory: null,
      mint: () => { throw new Error("must reuse"); },
    });
    assert.equal(retry.attemptKey, key);
  });

  it("keeps the key for timeout, abort, network, and ambiguous 5xx responses", () => {
    const storage = memoryStorage();
    const record = { attemptKey: key, ambiguous: false, accountId: account, monitoringId: monitor };
    save(storage, record);
    for (const error of [
      Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      Object.assign(new Error("aborted"), { name: "AbortError" }),
      new TypeError("network"),
    ]) {
      const outcome = classifyTransportFailure(error);
      const kept = finishRunAttempt({ storage, accountId: account, monitoringId: monitor, record, outcome });
      assert.equal(kept.attemptKey, key);
      assert.equal(kept.ambiguous, true);
    }
    for (const status of [500, 502, 503, 504]) {
      const outcome = classifyRunResponse({ status, ambiguousBefore: false, body: { error: "unavailable" } });
      const kept = finishRunAttempt({ storage, accountId: account, monitoringId: monitor, record, outcome });
      assert.equal(outcome.clear, false);
      assert.equal(kept.attemptKey, key);
    }
  });

  it("does not mint a second attempt when a successful response body is lost", () => {
    const storage = memoryStorage();
    const record = { attemptKey: key, ambiguous: true, accountId: account, monitoringId: monitor };
    const outcome = classifyRunResponse({ status: 200, ambiguousBefore: true, body: {} });
    const kept = finishRunAttempt({ storage, accountId: account, monitoringId: monitor, record, outcome });
    assert.equal(kept.attemptKey, key);
    const retry = startRunAttempt({
      storage, accountId: account, monitoringId: monitor, inFlight: { current: false }, memory: kept,
      mint: () => "attempt-key-000002",
    });
    assert.equal(retry.attemptKey, key);
  });

  it("clears the key only for a definitive run outcome", () => {
    const storage = memoryStorage();
    const record = { attemptKey: key, ambiguous: false, accountId: account, monitoringId: monitor };
    const cleared = finishRunAttempt({
      storage, accountId: account, monitoringId: monitor, record,
      outcome: classifyRunResponse({ status: 200, body: { run: { status: "completed" } } }),
    });
    assert.equal(cleared, null);
    assert.equal(loadPendingAttempt(storage, account, monitor), null);
    const next = startRunAttempt({
      storage, accountId: account, monitoringId: monitor, inFlight: { current: false }, memory: null,
      mint: () => "attempt-key-000002",
    });
    assert.equal(next.attemptKey, "attempt-key-000002");
  });

  it("does not treat a later 4xx as proof that an ambiguous request never ran", () => {
    const storage = memoryStorage();
    const record = { attemptKey: key, ambiguous: true, accountId: account, monitoringId: monitor };
    const outcome = classifyRunResponse({ status: 422, ambiguousBefore: true, body: { error: "Invalid request." } });
    const kept = finishRunAttempt({ storage, accountId: account, monitoringId: monitor, record, outcome });
    assert.equal(outcome.clear, false);
    assert.equal(kept.attemptKey, key);
  });

  it("can clear a first definitive rejection that never became ambiguous", () => {
    const storage = memoryStorage();
    const record = { attemptKey: key, ambiguous: false, accountId: account, monitoringId: monitor };
    const outcome = classifyRunResponse({ status: 422, ambiguousBefore: false, body: { error: "Invalid request." } });
    assert.equal(finishRunAttempt({
      storage, accountId: account, monitoringId: monitor, record, outcome,
    }), null);
  });

  it("keeps an in-memory key when browser storage fails", () => {
    const storage = failingStorage();
    const started = startRunAttempt({
      storage, accountId: account, monitoringId: monitor, inFlight: { current: false }, memory: null,
      mint: () => key,
    });
    assert.equal(started.persisted, false);
    assert.equal(started.attemptKey, key);
    const retry = startRunAttempt({
      storage, accountId: account, monitoringId: monitor, inFlight: { current: false }, memory: started.record,
      mint: () => "attempt-key-000002",
    });
    assert.equal(retry.attemptKey, key);
  });

  it("does not reuse a key across accounts or monitors", () => {
    const storage = memoryStorage();
    startRunAttempt({
      storage, accountId: account, monitoringId: monitor, inFlight: { current: false }, memory: null,
      mint: () => key,
    });
    assert.equal(loadPendingAttempt(storage, "user_other_account", monitor), null);
    assert.equal(loadPendingAttempt(storage, account, "mon_other_monitor"), null);
    assert.notEqual(pendingAttemptStorageKey(account, monitor), pendingAttemptStorageKey("user_other_account", monitor));
  });

  it("blocks a second click from starting another request", () => {
    const storage = memoryStorage();
    const inFlight = { current: false };
    let minted = 0;
    const first = startRunAttempt({
      storage, accountId: account, monitoringId: monitor, inFlight, memory: null,
      mint: () => { minted += 1; return key; },
    });
    const second = startRunAttempt({
      storage, accountId: account, monitoringId: monitor, inFlight, memory: first.record,
      mint: () => { minted += 1; return "attempt-key-000002"; },
    });
    assert.equal(first.accepted, true);
    assert.equal(second.reason, "in_flight");
    assert.equal(minted, 1);
  });

  it("stores no credentials or report data", () => {
    const storage = memoryStorage();
    startRunAttempt({
      storage, accountId: account, monitoringId: monitor, inFlight: { current: false }, memory: null,
      mint: () => key,
    });
    const raw = storage.getItem(pendingAttemptStorageKey(account, monitor));
    assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["ambiguous", "attemptKey"]);
    clearPendingAttempt(storage, account, monitor);
  });
});

function save(storage, record) {
  storage.setItem(pendingAttemptStorageKey(record.accountId, record.monitoringId), JSON.stringify({
    attemptKey: record.attemptKey,
    ambiguous: record.ambiguous,
  }));
}
