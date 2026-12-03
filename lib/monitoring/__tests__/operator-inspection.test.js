import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inspectMonitoringExecution } from "../operator-inspection.js";

const execution = {
  id: "sched:mon-1:2026-W48",
  workspaceId: "ws-1",
  monitoringId: "mon-1",
  websiteId: "site-1",
  phase: "reconciliation_required",
  manual: false,
  scheduleKey: "2026-W48",
  fence: "secret-fence",
  usageOperation: {
    id: "usage:sched:mon-1:2026-W48",
    purpose: "monitoring",
    status: "reserved",
    reservedAiTests: 3,
    actualAiTests: null,
  },
  audit: null,
  monitoring: {
    id: "mon-1",
    websiteId: "site-1",
    lastStatus: "reconciliation_required",
    lastError: "provider_result_unconfirmed",
    currentExecutionId: "sched:mon-1:2026-W48",
  },
};

function db() {
  return {
    monitoringExecution: {
      findUnique: async () => execution,
    },
  };
}

const policy = {
  actorId: "operator-1",
  enabled: true,
  permissions: ["monitoring.recovery.read"],
  workspaceIds: ["ws-1"],
};

describe("monitoring operator inspection", () => {
  it("rejects a visibility-only reader", async () => {
    const denied = await inspectMonitoringExecution(db(), { executionId: execution.id }, {
      actor: { id: "operator-1" },
      policy: { ...policy, permissions: ["visibility.recovery.read", "visibility.recovery.hold"] },
    });
    assert.equal(denied.status, "denied");
  });

  it("returns evidence only to a workspace-scoped monitoring reader", async () => {
    const result = await inspectMonitoringExecution(db(), { executionId: execution.id }, {
      actor: { id: "operator-1" },
      policy,
    });
    assert.equal(result.status, "ok");
    assert.equal(result.inspection.phase, "reconciliation_required");
    assert.equal(result.inspection.usageOperation.reservedAiTests, 3);
    assert.equal(result.inspection.usageOperation.status, "reserved");
    assert.equal(result.inspection.audit, null);
    assert.equal(result.inspection.reconciliationReason, "provider_result_unconfirmed");
    assert.equal(JSON.stringify(result).includes("secret-fence"), false);
  });

  it("denies a visibility reader for another workspace and ignores a client workspace", async () => {
    const denied = await inspectMonitoringExecution(db(), { executionId: execution.id, workspaceId: "ws-1" }, {
      actor: { id: "operator-1" },
      policy: { ...policy, workspaceIds: ["ws-other"] },
    });
    assert.equal(denied.status, "denied");
    const mismatch = await inspectMonitoringExecution(db(), { executionId: execution.id, workspaceId: "ws-other" }, {
      actor: { id: "operator-1" },
      policy,
    });
    assert.equal(mismatch.status, "denied");
  });

  it("does not expose a mutation method", async () => {
    assert.equal(typeof inspectMonitoringExecution, "function");
    const result = await inspectMonitoringExecution(db(), { executionId: execution.id }, {
      actor: { id: "operator-1" },
      policy,
    });
    assert.equal(result.inspection.usageOperation.status, "reserved");
    assert.equal(execution.usageOperation.status, "reserved");
  });
});
