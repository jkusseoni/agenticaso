/**
 * Monitoring settlement uses the shared operation row and its lock.
 * Counters move only on the reserved-to-committed transition.
 */
export async function settleMonitoringOperation(prisma, {
  operationId, executionId, workspaceId, monitoringId, fence, actualAiTests,
}) {
  if (typeof operationId !== "string" || !operationId ||
      typeof executionId !== "string" || !executionId ||
      typeof workspaceId !== "string" || !workspaceId ||
      typeof monitoringId !== "string" || !monitoringId ||
      typeof fence !== "string" || !fence ||
      !Number.isSafeInteger(actualAiTests) || actualAiTests < 0) {
    throw new TypeError("Invalid monitoring settlement request");
  }
  try {
    return await prisma.$transaction(async (tx) => applyMonitoringSettlement(tx, {
      operationId, executionId, workspaceId, monitoringId, fence, actualAiTests,
    }));
  } catch (error) {
    if (error && typeof error === "object") error.settlement = "ambiguous";
    throw error;
  }
}

async function applyMonitoringSettlement(tx, {
  operationId, executionId, workspaceId, monitoringId, fence, actualAiTests,
}) {
  await tx.$queryRaw`SELECT "id" FROM "Monitoring" WHERE "id" = ${monitoringId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "MonitoringExecution" WHERE "id" = ${executionId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
  const execution = await tx.monitoringExecution.findUnique({ where: { id: executionId } });
  if (!execution || execution.workspaceId !== workspaceId || execution.monitoringId !== monitoringId ||
      execution.usageOperationId !== operationId) {
    return { status: "not_found" };
  }
  if (execution.fence !== fence) return { status: "lost_claim" };
  const locked = await tx.$queryRaw`
    SELECT "id", "workspaceId", "usagePeriodId", "reservedAiTests",
           "actualAiTests", "status", "purpose"
    FROM "VisibilityUsageOperation"
    WHERE "id" = ${operationId}
      AND "workspaceId" = ${workspaceId}
    FOR UPDATE
  `;
  const op = locked[0];
  if (!op || op.workspaceId !== workspaceId) return { status: "not_found" };
  if (op.purpose !== "monitoring") return { status: "not_monitoring" };
  if (actualAiTests > op.reservedAiTests) return { status: "invalid_amount" };
  if (op.status === "committed") {
    if (op.actualAiTests !== actualAiTests) return { status: "amount_conflict" };
    if (execution.phase === "audit_persisted") {
      const moved = await tx.monitoringExecution.updateMany({
        where: { id: executionId, fence, workspaceId, phase: "audit_persisted" },
        data: { phase: "settled" },
      });
      if (moved.count !== 1) return { status: "lost_claim" };
    }
    return { status: "already_committed" };
  }
  if (op.status !== "reserved" || execution.phase !== "audit_persisted") {
    return { status: op.status === "released" ? "already_released" : "lost_claim" };
  }
  const updated = await tx.$executeRaw`
    UPDATE "UsagePeriod"
    SET "aiTestsReserved" = "aiTestsReserved" - ${op.reservedAiTests},
        "aiTests" = "aiTests" + ${actualAiTests},
        "audits" = "audits" + 1,
        "monitoringRuns" = "monitoringRuns" + 1,
        "updatedAt" = NOW()
    WHERE "id" = ${op.usagePeriodId}
      AND "workspaceId" = ${workspaceId}
      AND "aiTestsReserved" >= ${op.reservedAiTests}
  `;
  if (Number(updated) !== 1) throw new Error("Monitoring reservation accounting mismatch");
  await tx.visibilityUsageOperation.update({
    where: { id: operationId },
    data: { status: "committed", actualAiTests },
  });
  const moved = await tx.monitoringExecution.updateMany({
    where: { id: executionId, fence, workspaceId, phase: "audit_persisted" },
    data: { phase: "settled" },
  });
  if (moved.count !== 1) throw new Error("Monitoring execution lost settlement ownership");
  return { status: "committed" };
}

export async function releaseMonitoringOperation(tx, {
  operationId, executionId, workspaceId, monitoringId, fence, allowedPhase = "claimed",
}) {
  await tx.$queryRaw`SELECT "id" FROM "Monitoring" WHERE "id" = ${monitoringId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "MonitoringExecution" WHERE "id" = ${executionId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
  const execution = await tx.monitoringExecution.findUnique({ where: { id: executionId } });
  if (!execution || execution.fence !== fence || execution.workspaceId !== workspaceId ||
      execution.monitoringId !== monitoringId) {
    return { status: "lost_claim" };
  }
  if (execution.phase !== allowedPhase) return { status: "provider_boundary" };
  const locked = await tx.$queryRaw`
    SELECT "id", "workspaceId", "usagePeriodId", "reservedAiTests", "status", "purpose"
    FROM "VisibilityUsageOperation"
    WHERE "id" = ${operationId}
      AND "workspaceId" = ${workspaceId}
    FOR UPDATE
  `;
  const op = locked[0];
  if (!op || op.workspaceId !== workspaceId) return { status: "not_found" };
  if (op.purpose !== "monitoring") return { status: "not_monitoring" };
  if (op.status === "released") return { status: "released" };
  if (op.status !== "reserved") return { status: op.status };
  const updated = await tx.$executeRaw`
    UPDATE "UsagePeriod"
    SET "aiTestsReserved" = "aiTestsReserved" - ${op.reservedAiTests},
        "updatedAt" = NOW()
    WHERE "id" = ${op.usagePeriodId}
      AND "workspaceId" = ${workspaceId}
      AND "aiTestsReserved" >= ${op.reservedAiTests}
  `;
  if (Number(updated) !== 1) throw new Error("Monitoring reservation accounting mismatch");
  await tx.visibilityUsageOperation.update({
    where: { id: operationId },
    data: { status: "released" },
  });
  return { status: "released" };
}
