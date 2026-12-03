import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { releaseVisibilityOperation, reserveVisibilityOperation } from "../visibility-reservation.js";
import {
  approvedMigrationCount, assertApprovedDatabase,
  disconnectAll,
  installApprovedPostgresEnv,
  openApprovedPostgresClient,
  serial,
} from "../../testing/rc1-postgres-entry.mjs";

installApprovedPostgresEnv();
const clients = [];
const client = () => {
  const db = openApprovedPostgresClient();
  clients.push(db);
  return db;
};

serial("a reserved usage period keeps the UTC month boundary in UTC and Asia/Kolkata", async () => {
  const db = client();
  const identity = await assertApprovedDatabase(db, { expectedMigrations: approvedMigrationCount() });
  assert.equal(identity.migrations, approvedMigrationCount());
  const created = [];
  const [session] = await db.$queryRaw`SELECT current_setting('TimeZone') AS "TimeZone"`;
  const originalZone = session.TimeZone;
  try {
    for (const zone of ["UTC", "Asia/Kolkata"]) {
      await db.$executeRaw`SELECT set_config('TimeZone', ${zone}, false)`;
      const workspace = await db.workspace.create({
        data: { clerkUserId: `rc1d_period_${zone.replace("/", "_")}_${randomUUID()}` },
      });
      created.push(workspace.id);
      const operationId = randomUUID();
      const reserved = await reserveVisibilityOperation(db, {
        operationId,
        workspaceId: workspace.id,
        aiTests: 2,
        limit: 10,
        now: new Date("2097-05-15T08:00:00.000Z"),
      });
      assert.equal(reserved.status, "reserved");
      const [row] = await db.$queryRaw`
        SELECT to_char("periodStart", 'YYYY-MM-DD HH24:MI:SS.MS') AS period_clock,
               ("periodStart" = ${"2097-05-01 00:00:00.000"}::timestamp(3)) AS utc_match
        FROM "UsagePeriod"
        WHERE "workspaceId" = ${workspace.id}
      `;
      assert.equal(row.period_clock, "2097-05-01 00:00:00.000");
      assert.equal(row.utc_match, true);
      const found = await db.usagePeriod.findUnique({
        where: {
          workspaceId_periodStart: {
            workspaceId: workspace.id,
            periodStart: new Date("2097-05-01T00:00:00.000Z"),
          },
        },
      });
      assert.equal(found.aiTestsReserved, 2);
      const released = await releaseVisibilityOperation(db, { operationId, workspaceId: workspace.id });
      assert.equal(released.status, "released");
      const settled = await db.usagePeriod.findUnique({ where: { id: found.id } });
      assert.equal(settled.aiTestsReserved, 0);
      assert.equal(settled.aiTests, 0);
    }
  } finally {
    await db.$executeRaw`SELECT set_config('TimeZone', ${originalZone}, false)`;
    if (created.length) {
      await db.websiteCapacityReservation.deleteMany({ where: { workspaceId: { in: created } } });
      await db.visibilityUsageOperation.deleteMany({ where: { workspaceId: { in: created } } });
      await db.workspace.deleteMany({ where: { id: { in: created } } });
    }
  }
});

test.after(async () => {
  await disconnectAll(clients);
});
