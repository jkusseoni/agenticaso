import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { cleanupRateLimitBuckets } from "../rate-limit-cleanup.js";
import {
  approvedMigrationCount, assertApprovedDatabase,
  disconnectAll,
  installApprovedPostgresEnv,
  openApprovedPostgresClient,
  serial,
} from "../../testing/rc1-postgres-entry.mjs";

installApprovedPostgresEnv();
const clients = [];
const prefix = `rc1c_cleanup_${Date.now().toString(36)}`;
const now = new Date("2098-06-15T12:00:00.000Z");
const cutoff = new Date(now.getTime() - 48 * 60 * 60 * 1000);
const client = () => {
  const db = openApprovedPostgresClient();
  clients.push(db);
  return db;
};

function requestRow(hoursBefore, key) {
  return {
    id: randomBytes(16).toString("hex"),
    keyHash: key,
    action: prefix,
    windowStart: new Date(cutoff.getTime() - hoursBefore * 60 * 60 * 1000),
    count: 1,
  };
}

serial("database identity is the isolated verification target", async () => {
  const db = client();
  const identity = await assertApprovedDatabase(db, { expectedMigrations: approvedMigrationCount() });
  const requests = await db.requestRateBucket.count();
  const mcp = await db.mcpRateBucket.count();
  assert.equal(identity.migrations, approvedMigrationCount());
  if (requests !== 0 || mcp !== 0) {
    throw new Error("Rate-limit tables already contain rows. Cleanup was not run.");
  }
});

serial("expired buckets are deleted in batches of 500 and recent buckets remain", async () => {
  const db = clients[0];
  const workspace = await db.workspace.create({
    data: { clerkUserId: prefix, email: `${prefix}@example.com` },
  });
  const key = randomBytes(32).toString("hex");
  const oldRequests = Array.from({ length: 501 }, (_, index) => requestRow(index + 1, key));
  const recentRequest = {
    id: randomBytes(16).toString("hex"),
    keyHash: key,
    action: `${prefix}_recent`,
    windowStart: now,
    count: 1,
  };
  await db.requestRateBucket.createMany({ data: [...oldRequests, recentRequest] });
  const oldMcp = Array.from({ length: 501 }, (_, index) => ({
    id: randomBytes(16).toString("hex"),
    workspaceId: workspace.id,
    action: prefix,
    windowStart: new Date(cutoff.getTime() - (index + 1) * 60 * 60 * 1000),
    count: 1,
  }));
  const recentMcp = {
    id: randomBytes(16).toString("hex"),
    workspaceId: workspace.id,
    action: `${prefix}_recent`,
    windowStart: now,
    count: 1,
  };
  await db.mcpRateBucket.createMany({ data: [...oldMcp, recentMcp] });

  const first = await cleanupRateLimitBuckets(db, now);
  assert.equal(first.requestRateBuckets, 500);
  assert.equal(first.mcpRateBuckets, 500);
  assert.equal(await db.requestRateBucket.count({ where: { action: prefix } }), 1);
  assert.equal(await db.mcpRateBucket.count({ where: { action: prefix } }), 1);
  assert.equal(await db.requestRateBucket.count({ where: { id: recentRequest.id } }), 1);
  assert.equal(await db.mcpRateBucket.count({ where: { id: recentMcp.id } }), 1);

  const second = await cleanupRateLimitBuckets(db, now);
  assert.equal(second.requestRateBuckets, 1);
  assert.equal(second.mcpRateBuckets, 1);
  assert.equal(await db.requestRateBucket.count({ where: { action: prefix } }), 0);
  assert.equal(await db.requestRateBucket.count({ where: { id: recentRequest.id } }), 1);
  assert.equal(await db.mcpRateBucket.count({ where: { id: recentMcp.id } }), 1);
});

serial("the exact 48-hour boundary follows the strict less-than predicate", async () => {
  const db = clients[0];
  const key = randomBytes(32).toString("hex");
  const boundary = await db.requestRateBucket.create({
    data: {
      id: randomBytes(16).toString("hex"),
      keyHash: key,
      action: `${prefix}_boundary`,
      windowStart: cutoff,
      count: 1,
    },
  });
  const justBefore = await db.requestRateBucket.create({
    data: {
      id: randomBytes(16).toString("hex"),
      keyHash: key,
      action: `${prefix}_before`,
      windowStart: new Date(cutoff.getTime() - 1),
      count: 1,
    },
  });
  await cleanupRateLimitBuckets(db, now);
  assert.equal(await db.requestRateBucket.count({ where: { id: justBefore.id } }), 0);
  assert.equal(await db.requestRateBucket.count({ where: { id: boundary.id } }), 1);
});

serial("cutoff boundaries hold for both bucket tables in UTC and Asia/Kolkata", async () => {
  const db = clients[0];
  const workspace = await db.workspace.create({ data: { clerkUserId: `${prefix}_tz` } });
  const [session] = await db.$queryRaw`SELECT current_setting('TimeZone') AS "TimeZone"`;
  const originalZone = session.TimeZone;
  try {
    for (const zone of ["UTC", "Asia/Kolkata"]) {
      await db.$executeRaw`SELECT set_config('TimeZone', ${zone}, false)`;
      const key = randomBytes(32).toString("hex");
      const samples = [
        { name: "before", delta: -1 },
        { name: "exact", delta: 0 },
        { name: "after", delta: 1 },
      ];
      for (const sample of samples) {
        const windowStart = new Date(cutoff.getTime() + sample.delta);
        const action = `${prefix}_${zone}_${sample.name}`;
        await db.requestRateBucket.create({
          data: { id: randomBytes(16).toString("hex"), keyHash: key, action, windowStart, count: 1 },
        });
        await db.mcpRateBucket.create({
          data: { id: randomBytes(16).toString("hex"), workspaceId: workspace.id, action, windowStart, count: 1 },
        });
      }
      await cleanupRateLimitBuckets(db, now);
      assert.equal(await db.requestRateBucket.count({ where: { action: `${prefix}_${zone}_before` } }), 0);
      assert.equal(await db.requestRateBucket.count({ where: { action: `${prefix}_${zone}_exact` } }), 1);
      assert.equal(await db.requestRateBucket.count({ where: { action: `${prefix}_${zone}_after` } }), 1);
      assert.equal(await db.mcpRateBucket.count({ where: { action: `${prefix}_${zone}_before` } }), 0);
      assert.equal(await db.mcpRateBucket.count({ where: { action: `${prefix}_${zone}_exact` } }), 1);
      assert.equal(await db.mcpRateBucket.count({ where: { action: `${prefix}_${zone}_after` } }), 1);
    }
  } finally {
    await db.$executeRaw`SELECT set_config('TimeZone', ${originalZone}, false)`;
    await db.mcpRateBucket.deleteMany({ where: { workspaceId: workspace.id } });
    await db.requestRateBucket.deleteMany({ where: { action: { startsWith: `${prefix}_` } } });
    await db.workspace.delete({ where: { id: workspace.id } });
  }
});

serial("concurrent cleanup cannot delete a current bucket", async () => {
  const db = clients[0];
  const workspace = await db.workspace.findFirst({ where: { clerkUserId: prefix } });
  const key = randomBytes(32).toString("hex");
  const recentId = randomBytes(16).toString("hex");
  await db.requestRateBucket.createMany({
    data: [
      ...Array.from({ length: 10 }, (_, index) => ({
        id: randomBytes(16).toString("hex"),
        keyHash: key,
        action: `${prefix}_race`,
        windowStart: new Date(cutoff.getTime() - (index + 10) * 60 * 60 * 1000),
        count: 1,
      })),
      {
        id: recentId,
        keyHash: key,
        action: `${prefix}_race_recent`,
        windowStart: now,
        count: 1,
      },
    ],
  });
  const left = client();
  const right = client();
  const [a, b] = await Promise.all([
    cleanupRateLimitBuckets(left, now),
    cleanupRateLimitBuckets(right, now),
  ]);
  assert.equal(a.requestRateBuckets + b.requestRateBuckets, 10);
  assert.equal(await db.requestRateBucket.count({ where: { id: recentId } }), 1);
  assert.equal(await db.requestRateBucket.count({ where: { action: `${prefix}_race` } }), 0);
  assert.ok(workspace);
});

test.after(async () => {
  const db = clients[0] || client();
  await db.mcpRateBucket.deleteMany({ where: { action: { startsWith: prefix } } });
  await db.requestRateBucket.deleteMany({ where: { action: { startsWith: prefix } } });
  const leftover = await db.workspace.findMany({ where: { clerkUserId: prefix }, select: { id: true } });
  const leftoverIds = leftover.map((row) => row.id);
  if (leftoverIds.length) {
    await db.websiteCapacityReservation.deleteMany({ where: { workspaceId: { in: leftoverIds } } });
    await db.workspace.deleteMany({ where: { id: { in: leftoverIds } } });
  }
  await disconnectAll(clients);
});
