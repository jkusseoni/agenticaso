import { utcTimestamp } from "../db/utc-timestamp.js";
import {
  loadVisibilityCapacityReservation,
  lockWorkspaceForUpdate,
  releaseVisibilityCapacityReservation,
} from "../db/website-capacity.js";

/**
 * Reserve a uniquely identified Visibility operation in one transaction.
 *
 * Lock protocol:
 *   Paid visibility callers take Workspace FOR UPDATE first, then call this
 *   helper so advisory locks come after the workspace row lock.
 *   Monitoring claim keeps Monitoring FOR UPDATE → INSERT execution
 *   (Workspace KEY SHARE via FK) → advisory. This helper never takes
 *   Workspace FOR UPDATE, so it cannot lock-upgrade a monitoring KEY SHARE.
 */
export async function reserveVisibilityOperation(prisma, args) {
  assertReservation(args);
  try {
    return await prisma.$transaction((tx) => reserveLinkedOperation(tx, { ...args, purpose: "visibility" }));
  } catch (error) {
    const target = JSON.stringify(error?.meta?.target || "");
    if (error?.code === "P2002" && (target.includes("workspaceId") || target.includes("unresolved"))) {
      return { status: "workspace_busy" };
    }
    throw error;
  }
}

export async function reserveLinkedOperation(tx, {
  operationId, workspaceId, aiTests, limit = null, now = new Date(), purpose = "visibility",
  requestFingerprint = null,
}) {
  assertReservation({ operationId, workspaceId, aiTests, limit, now });
  if (purpose !== "visibility" && purpose !== "monitoring") {
    throw new TypeError("Invalid operation purpose");
  }
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${operationId}, 0))::text AS "lockResult"`;
  const existing = await tx.visibilityUsageOperation.findUnique({ where: { id: operationId } });
  if (existing) {
    const originalPeriod = await tx.usagePeriod.findUnique({ where: { id: existing.usagePeriodId } });
    if (existing.workspaceId !== workspaceId || existing.reservedAiTests !== aiTests ||
        existing.purpose !== purpose ||
        !originalPeriod || originalPeriod.periodStart.getTime() !== periodStart.getTime()) {
      return { status: "conflict" };
    }
    return { status: existing.status, operationId, reserved: existing.reservedAiTests, purpose, created: false };
  }
  const reserved = await insertReservation(tx, {
    operationId, workspaceId, aiTests, limit, purpose, periodStart, periodEnd, requestFingerprint,
  });
  return reserved;
}

function assertReservation({ operationId, workspaceId, aiTests, limit = null, now = new Date() }) {
  if (typeof operationId !== "string" || !operationId ||
      typeof workspaceId !== "string" || !workspaceId ||
      !Number.isSafeInteger(aiTests) || aiTests <= 0 ||
      !(now instanceof Date) || !Number.isFinite(now.getTime()) ||
      (limit !== null && (!Number.isSafeInteger(limit) || limit < 0))) {
    throw new TypeError("Invalid visibility reservation request");
  }
}

async function insertReservation(tx, {
  operationId, workspaceId, aiTests, limit, purpose, periodStart, periodEnd,
  requestFingerprint = null,
}) {
    // Concurrent operations for the same workspace/month must serialize before
    // creating the UsagePeriod row. Operation-ID locks alone are insufficient.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${workspaceId}, 1))::text AS "lockResult"`;
    // Legacy reservations do not take the advisory lock. A concurrent legacy
    // upsert may create the row first, so avoid Prisma's read-then-create race.
    await tx.$executeRaw`
      INSERT INTO "UsagePeriod"
        ("id", "workspaceId", "periodStart", "periodEnd",
         "aiTests", "aiTestsReserved", "audits", "monitoringRuns", "createdAt", "updatedAt")
      VALUES
        (${operationId} || ':period', ${workspaceId}, ${utcTimestamp(periodStart)}::timestamp(3), ${utcTimestamp(periodEnd)}::timestamp(3),
         0, 0, 0, 0, NOW(), NOW())
      ON CONFLICT ("workspaceId", "periodStart") DO NOTHING
    `;
    const period = await tx.usagePeriod.findUniqueOrThrow({
      where: { workspaceId_periodStart: { workspaceId, periodStart } },
    });
    const changed = limit === null
      ? await tx.usagePeriod.update({ where: { id: period.id }, data: { aiTestsReserved: { increment: aiTests } } }).then(() => 1)
      : await tx.$executeRaw`
          UPDATE "UsagePeriod"
          SET "aiTestsReserved" = "aiTestsReserved" + ${aiTests}, "updatedAt" = NOW()
          WHERE "id" = ${period.id}
            AND ("aiTests" + "aiTestsReserved" + ${aiTests}) <= ${limit}
        `;
    if (Number(changed) !== 1) return { status: "insufficient_allowance" };
  await tx.visibilityUsageOperation.create({
    data: {
      id: operationId, workspaceId, usagePeriodId: period.id,
      reservedAiTests: aiTests, status: "reserved", purpose,
      requestFingerprint: requestFingerprint || null,
    },
  });
  return { status: "reserved", operationId, reserved: aiTests, purpose, created: true };
}

/**
 * Release only an unsettled operation; duplicate release is harmless.
 * Row locking serializes release against settleVisibilityOperation.
 */
export async function applyUnstartedVisibilityRelease(tx, { operationId, workspaceId, now = new Date() }) {
  const rows = await tx.$queryRaw`
    SELECT "id", "workspaceId", "usagePeriodId", "reservedAiTests", "status", "purpose",
           "providerStartedAt", "auditId", "requestFingerprint"
    FROM "VisibilityUsageOperation" WHERE "id" = ${operationId} AND "workspaceId" = ${workspaceId} FOR UPDATE
  `;
  const op = rows[0];
  if (!op || op.workspaceId !== workspaceId) return { status: "not_found" };
  if (op.purpose === "monitoring") return { status: "monitoring_owned" };
  if (op.status !== "reserved") return { status: op.status };
  const released = await tx.visibilityUsageOperation.updateMany({
    where: {
      id: operationId,
      workspaceId,
      purpose: "visibility",
      status: "reserved",
      providerStartedAt: null,
      auditId: null,
    },
    data: { status: "released" },
  });
  if (released.count !== 1) return { status: "under_review" };
  const updated = await tx.$executeRaw`
    UPDATE "UsagePeriod"
    SET "aiTestsReserved" = "aiTestsReserved" - ${op.reservedAiTests},
        "updatedAt" = NOW()
    WHERE "id" = ${op.usagePeriodId}
      AND "workspaceId" = ${workspaceId}
      AND "aiTestsReserved" >= ${op.reservedAiTests}
  `;
  if (Number(updated) !== 1) throw new Error("Visibility reservation accounting mismatch");
  const reservation = await loadVisibilityCapacityReservation(tx, workspaceId, operationId);
  if (reservation) {
    const releasedCapacity = await releaseVisibilityCapacityReservation(tx, {
      workspaceId,
      visibilityOperationId: operationId,
      requestFingerprint: op.requestFingerprint,
      now,
    });
    if (!releasedCapacity) throw new Error("Visibility capacity release mismatch");
  }
  return { status: "released" };
}

export async function releaseVisibilityOperation(prisma, { operationId, workspaceId }) {
  if (typeof operationId !== "string" || !operationId ||
      typeof workspaceId !== "string" || !workspaceId) {
    throw new TypeError("Invalid visibility release request");
  }
  return prisma.$transaction(async (tx) => {
    const locked = await lockWorkspaceForUpdate(tx, workspaceId);
    if (!locked) return { status: "not_found" };
    return applyUnstartedVisibilityRelease(tx, { operationId, workspaceId });
  });
}
