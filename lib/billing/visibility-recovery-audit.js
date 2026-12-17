import { prepareVisibilityRecoveryDecision } from "./visibility-recovery-decision.js";

const RECOVERY_PROOF = Symbol("visibility-recovery-proof");

export function visibilityRecoveryProof(actorId) {
  return Object.freeze({ [RECOVERY_PROOF]: true, actorId });
}

/**
 * Append a non-executable HOLD review after checking the operation belongs
 * to the specified workspace. No billing state is changed.
 * The proof is issued only after recordAuthorizedVisibilityRecoveryHold
 * accepts a verified actor. A direct call cannot mint it.
 */
export async function recordVisibilityRecoveryHold(prisma, input, proof) {
  if (!proof || proof[RECOVERY_PROOF] !== true) return { status: "denied" };
  if (!prisma?.$transaction) throw new TypeError("Prisma transaction required");
  const decision = prepareVisibilityRecoveryDecision({ ...input, decision: input?.decision ?? "hold" });
  if (proof.actorId !== decision.reviewerId) return { status: "denied" };
  return prisma.$transaction(async (tx) => {
    // Lock the operation row so a concurrent settlement/release cannot
    // change its state between review validation and audit insertion.
    const rows = await tx.$queryRaw`
      SELECT "workspaceId", "status", "purpose"
      FROM "VisibilityUsageOperation"
      WHERE "id" = ${decision.operationId}
        AND "workspaceId" = ${decision.workspaceId}
      FOR UPDATE
    `;
    const operation = rows[0];
    if (!operation || operation.workspaceId !== decision.workspaceId) {
      return { status: "not_found" };
    }
    if (operation.purpose === "monitoring") {
      return { status: "monitoring_owned" };
    }
    if (operation.status !== "reserved") {
      return { status: "not_reserved" };
    }
    const review = await tx.visibilityRecoveryReview.create({
      data: {
        operationId: decision.operationId,
        workspaceId: decision.workspaceId,
        reviewerId: decision.reviewerId,
        decision: "hold",
        reason: decision.reason,
        evidence: [...decision.evidence],
      },
      select: { id: true, createdAt: true },
    });
    return { status: "recorded", review };
  });
}
