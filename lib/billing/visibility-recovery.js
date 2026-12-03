import { trustedVisibilityEvidence } from "./visibility-durable.js";
import { loadVisibilityCapacityReservation } from "../db/website-capacity.js";

/**
 * Read-only inspection of potentially abandoned Visibility reservations.
 *
 * Never release automatically: provider calls may have completed, and a
 * settlement response may have been lost. An operator must reconcile the
 * provider evidence and operation state before taking action.
 */
export async function listStaleVisibilityReservations(prisma, {
  olderThan = new Date(Date.now() - 60 * 60 * 1000),
  take = 100,
} = {}) {
  if (!prisma?.visibilityUsageOperation?.findMany ||
      !(olderThan instanceof Date) || !Number.isFinite(olderThan.getTime()) ||
      !Number.isSafeInteger(take) || take < 1 || take > 500) {
    throw new TypeError("Invalid visibility reservation inspection request");
  }
  return prisma.visibilityUsageOperation.findMany({
    where: { status: "reserved", purpose: "visibility", createdAt: { lt: olderThan } },
    select: {
      id: true, workspaceId: true, usagePeriodId: true,
      reservedAiTests: true, createdAt: true, updatedAt: true,
      providerStartedAt: true, auditId: true, requestFingerprint: true, billableAiTests: true,
    },
    orderBy: { createdAt: "asc" },
    take,
  });
}

/**
 * Read-only reconciliation preview for one operation. No provider evidence is
 * stored in this ledger, so a reserved operation requires manual investigation.
 * This deliberately does not call release or settlement.
 */
export async function inspectVisibilityOperation(prisma, { operationId, workspaceId }) {
  if (!prisma?.visibilityUsageOperation?.findUnique ||
      typeof operationId !== "string" || !operationId ||
      typeof workspaceId !== "string" || !workspaceId) {
    throw new TypeError("Invalid visibility operation inspection request");
  }
  const operation = await prisma.visibilityUsageOperation.findUnique({
    where: { id: operationId },
    select: {
      id: true, workspaceId: true, usagePeriodId: true,
      reservedAiTests: true, actualAiTests: true, status: true, purpose: true,
      providerStartedAt: true, auditId: true, requestFingerprint: true, billableAiTests: true,
      createdAt: true, updatedAt: true,
    },
  });
  if (!operation || operation.workspaceId !== workspaceId) {
    return { status: "not_found", action: "none" };
  }
  if (operation.purpose === "monitoring") {
    return { status: "monitoring_owned", action: "none" };
  }
  const evidence = trustedVisibilityEvidence(operation);
  const eligibility = operation.status === "committed"
    ? "settled"
    : operation.status === "released"
      ? "released"
      : evidence != null
        ? "settle_from_evidence"
        : operation.auditId
          ? "evidence_missing"
          : operation.providerStartedAt
            ? "hold_provider_started"
            : "release_unstarted";
  let capacity = "absent";
  if (typeof prisma.$queryRaw === "function") {
    const reservation = await loadVisibilityCapacityReservation(prisma, workspaceId, operationId);
    // Missing reservation alone is not historical. Started or linked new
    // operations fail closed in recoverVisibilityCapacity. Unstarted schema-24
    // rows without a reservation are usage-only historical releases.
    capacity = reservation?.status || (operation.auditId || operation.status === "committed" || operation.status === "released"
      ? "historical"
      : "missing");
  }
  if (operation.status === "reserved") {
    return { status: "reserved", action: "manual_review", eligibility, operation, capacity };
  }
  if (operation.status === "committed" || operation.status === "released") {
    return { status: operation.status, action: "none", eligibility, operation, capacity };
  }
  return { status: "unknown", action: "manual_review", eligibility, operation, capacity };
}
