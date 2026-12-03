import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  manualExecutionId,
  scheduledExecutionId,
  usageOperationIdForExecution,
  validateAttemptKey,
} from "../attempt-identity.js";
import {
  classifyRunResponse,
  finishRunAttempt,
  startRunAttempt,
} from "../attempt-key.js";
import { shouldClearPendingAttempt } from "../customer-status.js";
import {
  manualExecutionId as fromExecution,
  scheduledExecutionId as scheduledFromExecution,
  usageOperationIdForExecution as usageFromExecution,
  validateAttemptKey as validateFromExecution,
} from "../execution.js";
import { extractImportSpecifiers } from "../../testing/client-import-graph.js";

function memoryStorage() {
  const store = new Map();
  return {
    getItem(key) { return store.has(key) ? store.get(key) : null; },
    setItem(key, value) { store.set(key, String(value)); },
    removeItem(key) { store.delete(key); },
  };
}

describe("client-safe attempt identity", () => {
  it("keeps attempt-key and execution-id semantics", () => {
    assert.equal(validateAttemptKey(`${Date.now()}`), null);
    assert.equal(validateAttemptKey("attempt-key-0001"), "attempt-key-0001");
    assert.equal(validateAttemptKey("short"), null);
    assert.equal(manualExecutionId("mon-1", "attempt-key-0001"), "manual:mon-1:attempt-key-0001");
    assert.equal(scheduledExecutionId("mon-1", "2025-W52"), "sched:mon-1:2025-W52");
    assert.equal(usageOperationIdForExecution("manual:mon-1:attempt-key-0001"), "usage:manual:mon-1:attempt-key-0001");
    assert.equal(validateAttemptKey, validateFromExecution);
    assert.equal(manualExecutionId, fromExecution);
    assert.equal(scheduledExecutionId, scheduledFromExecution);
    assert.equal(usageOperationIdForExecution, usageFromExecution);
  });

  it("keeps dashboard status and pending-key behavior", () => {
    const storage = memoryStorage();
    const started = startRunAttempt({
      storage,
      accountId: "user_123456789",
      monitoringId: "mon_123456789",
      inFlight: { current: false },
      memory: null,
      mint: () => "attempt-key-000001",
    });
    assert.equal(started.accepted, true);
    assert.equal(started.attemptKey, "attempt-key-000001");
    const outcome = classifyRunResponse({ status: 200, body: { run: { status: "running" } } });
    assert.equal(outcome.clear, true);
    const next = finishRunAttempt({
      storage,
      accountId: "user_123456789",
      monitoringId: "mon_123456789",
      record: started.record,
      outcome,
    });
    assert.equal(next, null);
    assert.equal(shouldClearPendingAttempt({
      pendingKey: "attempt-key-000001",
      lookedUpAttempt: {
        identified: true,
        attemptKey: "attempt-key-000001",
        summary: { state: "completed" },
      },
    }), true);
  });

  it("does not import execution, reservation, crypto, or Prisma", () => {
    const identity = readFileSync(new URL("../attempt-identity.js", import.meta.url), "utf8");
    assert.deepEqual(extractImportSpecifiers(identity), []);
    assert.equal(identity.includes("execution.js"), false);
    assert.equal(identity.includes("visibility-reservation"), false);
    assert.equal(identity.includes("node:crypto"), false);
    assert.equal(identity.includes("prisma"), false);
    const attemptKey = readFileSync(new URL("../attempt-key.js", import.meta.url), "utf8");
    assert.match(attemptKey, /from "\.\/attempt-identity\.js"/);
    assert.equal(attemptKey.includes("./execution.js"), false);
    const customerStatus = readFileSync(new URL("../customer-status.js", import.meta.url), "utf8");
    assert.match(customerStatus, /from "\.\/attempt-identity\.js"/);
    assert.equal(customerStatus.includes("./execution.js"), false);
  });
});
