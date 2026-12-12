/**
 * Phase 7.1 monitoring concurrency tests.
 * Requires lib/monitoring/run.js, which is absent on PR9 and compared main.
 * Not included in npm test until that module exists. Do not treat as skipped coverage.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { claimMonitoringExecution } from "../../monitoring/run.js";

describe("monitoring concurrency", () => {
  it("claimMonitoringExecution prevents concurrent runs", async () => {
    let status = "completed";
    let lastScheduleKey = null;
    let updateCount = 0;
    const db = {
      monitoring: {
        updateMany: async ({ where, data }) => {
          if (status === "running") {
            return { count: 0 };
          }
          status = data.lastStatus;
          lastScheduleKey = data.lastScheduleKey;
          updateCount += 1;
          return { count: 1 };
        },
        findUnique: async () => ({
          id: "m1",
          lastStatus: status,
          lastScheduleKey,
          lastRunAt: new Date(),
        }),
      },
    };

    const first = await claimMonitoringExecution(db, { id: "m1" }, {
      scheduleKey: "manual:m1:1",
      manual: true,
    });
    assert.equal(first.claimed, true);

    status = "running";
    const second = await claimMonitoringExecution(db, { id: "m1" }, {
      scheduleKey: "manual:m1:2",
      manual: true,
    });
    assert.equal(second.claimed, false);
    assert.equal(second.reason, "already_running");
    assert.equal(updateCount, 1);
  });
});
