import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { getEntitlements } from "../entitlements.js";
import { createVisibilityUsageSession } from "../visibility-usage-session.js";
import { inspectVisibilityOperation, listStaleVisibilityReservations } from "../visibility-recovery.js";
import { recordAuthorizedVisibilityRecoveryHold } from "../visibility-recovery-authorized.js";
async function recordVisibilityRecoveryHold(prisma, input) {
  return recordAuthorizedVisibilityRecoveryHold(prisma, {
    actor: { id: input.reviewerId },
    operationId: input.operationId,
    workspaceId: input.workspaceId,
    evidence: input.evidence,
    reason: input.reason,
    decision: input.decision,
  }, { authorize: async () => true });
}
import { listVisibilityRecoveryReviews } from "../visibility-recovery-history.js";
import { handleVisibilityRequest } from "../../visibility/handler.js";
import { reserveVisibilityOperation, releaseVisibilityOperation } from "../visibility-reservation.js";
import { settleVisibilityOperation } from "../visibility-settlement.js";
import { reserveUsage, commitUsage, releaseUsage } from "../usage.js";
import { recordClerkVisibilityRecoveryHold } from "../visibility-recovery-clerk.js";
import { changeRecoveryAdminGrant } from "../visibility-recovery-grant-admin.js";
import { changeClerkRecoveryAdminGrant } from "../visibility-recovery-grant-clerk.js";
import { createRecoveryGrantOperatorAuthorizer } from "../visibility-recovery-operator-policy.js";
import { approvedMigrationCount, assertApprovedDatabase, openApprovedPostgresClient } from "../../testing/rc1-postgres-entry.mjs";

describe("visibility operation PostgreSQL integration", () => {
  const prisma = openApprovedPostgresClient();
  const fingerprint = "ab".repeat(32);
  async function setup() {
    const workspace = await prisma.workspace.create({
      data: { clerkUserId: `ci_visibility_${randomUUID()}` },
    });
    return workspace.id;
  }
  async function cleanup(workspaceId) {
    // Test-only teardown: retention intentionally blocks deleting parents while reviews exist.
    await prisma.visibilityRecoveryReview.deleteMany({ where: { workspaceId } });
    await prisma.workspace.delete({ where: { id: workspaceId } });
  }
  async function period(workspaceId) {
    return prisma.usagePeriod.findFirstOrThrow({ where: { workspaceId } });
  }
  async function linkDurableEvidence(workspaceId, operationId, billableAiTests) {
    const website = await prisma.website.create({
      data: {
        workspaceId,
        domain: `${operationId}.example`,
        url: `https://${operationId}.example`,
      },
    });
    const audit = await prisma.audit.create({
      data: { websiteId: website.id, status: "completed" },
    });
    await prisma.visibilityUsageOperation.update({
      where: { id: operationId },
      data: {
        requestFingerprint: fingerprint,
        providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
        auditId: audit.id,
        websiteId: website.id,
        billableAiTests,
      },
    });
    return audit;
  }

  it("requires the isolated RC1 database at schema version 23", async () => {
    const identity = await assertApprovedDatabase(prisma, { expectedMigrations: approvedMigrationCount() });
    assert.equal(identity.migrations, approvedMigrationCount());
  });

  it("historical: Clerk verified operator policy gates PostgreSQL grant and revocation", async () => {
    const workspaceId = await setup();
    const operatorId = `ci_trusted_operator_${randomUUID()}`;
    const reviewerId = `ci_scoped_reviewer_${randomUUID()}`;
    const policy = createRecoveryGrantOperatorAuthorizer({ operatorIds: [operatorId] });
    const input = {
      operatorId: "spoofed", role: "admin", targetActorId: reviewerId,
      action: "grant", workspaceIds: [workspaceId],
      permissions: ["visibility.recovery.hold"], reason: "approved CI operator",
    };
    const change = (userId, data = input, authorizeOperator = policy) =>
      changeClerkRecoveryAdminGrant(prisma, data, {
        getAuth: async () => ({ userId }), authorizeOperator,
      });
    try {
      await assert.rejects(change(null), /authentication required/);
      await assert.rejects(change("unapproved"), /authorization denied/);
      await assert.rejects(change(operatorId, { ...input, targetActorId: operatorId }),
        /authorization denied/);
      assert.equal(await prisma.visibilityRecoveryAdminGrant.count({
        where: { actorId: reviewerId },
      }), 0);
      assert.equal((await change(operatorId)).status, "granted");
      const grant = await prisma.visibilityRecoveryAdminGrant.findUniqueOrThrow({
        where: { actorId: reviewerId },
      });
      assert.equal(grant.enabled, true);
      assert.deepEqual(grant.workspaceIds, [workspaceId]);
      assert.equal((await change(operatorId, {
        ...input, action: "revoke", reason: "CI access revocation",
      })).status, "revoked");
      assert.equal((await prisma.visibilityRecoveryAdminGrant.findUniqueOrThrow({
        where: { actorId: reviewerId },
      })).enabled, false);
      const audits = await prisma.visibilityRecoveryGrantAudit.findMany({
        where: { targetActorId: reviewerId },
      });
      assert.equal(audits.length, 2);
      assert.ok(audits.every(audit => audit.operatorId === operatorId));
      assert.deepEqual(new Set(audits.map(audit => audit.action)),
        new Set(["grant", "revoke"]));
      await assert.rejects(change(operatorId, input,
        createRecoveryGrantOperatorAuthorizer({ operatorIds: [] })),
        /authorization denied/);
      assert.equal(await prisma.visibilityRecoveryGrantAudit.count({
        where: { targetActorId: reviewerId },
      }), 2);
    } finally {
      await prisma.visibilityRecoveryAdminGrant.deleteMany({
        where: { actorId: reviewerId },
      });
      await cleanup(workspaceId);
    }
  });

  it("historical: audits grant and revoke atomically and enforces current permissions", async () => {
    const workspaceId = await setup();
    const actorId = `ci_grant_${randomUUID()}`;
    const operatorId = `ci_operator_${randomUUID()}`;
    const authorizeOperator = async ({ operatorId: id }) => id === operatorId;
    const grantInput = {
      operatorId, targetActorId: actorId, action: "grant",
      workspaceIds: [workspaceId], permissions: ["visibility.recovery.hold"],
      reason: "CI scoped access review",
    };
    try {
      await assert.rejects(changeRecoveryAdminGrant(prisma, grantInput),
        /authorization denied/);
      assert.equal(await prisma.visibilityRecoveryAdminGrant.count({
        where: { actorId },
      }), 0);
      assert.deepEqual(await changeRecoveryAdminGrant(prisma, grantInput,
        { authorizeOperator }), { status: "granted", targetActorId: actorId });
      let grant = await prisma.visibilityRecoveryAdminGrant.findUniqueOrThrow({
        where: { actorId },
      });
      assert.equal(grant.enabled, true);
      assert.deepEqual(grant.workspaceIds, [workspaceId]);
      assert.deepEqual(grant.permissions, ["visibility.recovery.hold"]);
      await assert.rejects(changeRecoveryAdminGrant(prisma, {
        ...grantInput, action: "grant", permissions: ["visibility.recovery.settle"],
      }, { authorizeOperator }), /Invalid recovery grant/);
      assert.deepEqual(await changeRecoveryAdminGrant(prisma, {
        operatorId, targetActorId: actorId, action: "revoke",
        reason: "CI revoke after review",
      }, { authorizeOperator }), { status: "revoked", targetActorId: actorId });
      grant = await prisma.visibilityRecoveryAdminGrant.findUniqueOrThrow({
        where: { actorId },
      });
      assert.equal(grant.enabled, false);
      assert.deepEqual(grant.workspaceIds, []);
      assert.deepEqual(grant.permissions, []);
      const audits = await prisma.visibilityRecoveryGrantAudit.findMany({
        where: { targetActorId: actorId }, orderBy: { createdAt: "asc" },
      });
      assert.equal(audits.length, 2);
      assert.deepEqual(audits.map(x => x.action), ["grant", "revoke"]);
      assert.equal(audits[0].operatorId, operatorId);
      assert.equal(audits[0].beforeState, null);
      assert.equal(audits[0].afterState.enabled, true);
      assert.equal(audits[1].beforeState.enabled, true);
      assert.equal(audits[1].afterState.enabled, false);
      await assert.rejects(prisma.visibilityRecoveryGrantAudit.delete({
        where: { id: audits[0].id },
      }));
      await assert.rejects(prisma.visibilityRecoveryGrantAudit.update({
        where: { id: audits[0].id }, data: { reason: "tampered" },
      }));
      assert.equal(await prisma.visibilityRecoveryGrantAudit.count({
        where: { targetActorId: actorId },
      }), 2);
    } finally {
      // Audit is append-only even during test cleanup. The test actor is unique.
      await prisma.visibilityRecoveryAdminGrant.deleteMany({ where: { actorId } });
      await cleanup(workspaceId);
    }
  });

  it("historical: concurrent legacy period initialization reuses one UTC month row", async () => {
    const workspaceId = await setup();
    const now = new Date("2026-10-15T12:00:00.000Z");
    try {
      const reservations = await Promise.all(
        Array.from({ length: 6 }, () =>
          reserveUsage(prisma, workspaceId, { aiTests: 1, limit: 10 }, now)
        )
      );
      assert.ok(reservations.every((result) => result.ok === true));
      assert.equal(await prisma.usagePeriod.count({ where: { workspaceId } }), 1);
      const usage = await period(workspaceId);
      assert.equal(usage.aiTestsReserved, 6);
      assert.equal(usage.aiTests, 0);
      await releaseUsage(prisma, workspaceId, { reservedAiTests: 6 }, now);
      assert.equal((await period(workspaceId)).aiTestsReserved, 0);
    } finally { await cleanup(workspaceId); }
  });

  it("historical: Clerk recovery HOLD requires current scoped database grant", async () => {
    const workspaceId = await setup();
    const otherWorkspaceId = await setup();
    const operationId = randomUUID();
    const actorId = `ci_recovery_admin_${randomUUID()}`;
    const request = {
      operationId, workspaceId, evidence: ["incident:CI-AUTH"],
      reason: "Manual reconciliation pending", reviewerId: "spoofed",
    };
    const invoke = (userId = actorId, overrides = {}) =>
      recordClerkVisibilityRecoveryHold(prisma, { ...request, ...overrides }, {
        getAuth: async () => ({ userId }),
      });
    try {
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 2, limit: 10,
      })).status, "reserved");
      await assert.rejects(invoke(null), /authentication required/);
      await assert.rejects(invoke(), /denied/);
      await prisma.visibilityRecoveryAdminGrant.create({
        data: {
          actorId, enabled: false, workspaceIds: [workspaceId],
          permissions: ["visibility.recovery.hold"],
        },
      });
      await assert.rejects(invoke(), /denied/);
      await prisma.visibilityRecoveryAdminGrant.update({
        where: { actorId }, data: { enabled: true },
      });
      await assert.rejects(invoke("another-user"), /denied/);
      await assert.rejects(invoke(actorId, { workspaceId: otherWorkspaceId }), /denied/);
      assert.equal((await invoke()).status, "recorded");
      const review = await prisma.visibilityRecoveryReview.findFirstOrThrow({
        where: { operationId },
      });
      assert.equal(review.reviewerId, actorId);
      assert.equal(review.decision, "hold");
      await prisma.visibilityRecoveryAdminGrant.update({
        where: { actorId }, data: { enabled: false },
      });
      await assert.rejects(invoke(), /denied/);
      assert.equal(await prisma.visibilityRecoveryReview.count({ where: { operationId } }), 1);
      assert.equal((await period(workspaceId)).aiTestsReserved, 2);
    } finally {
      await prisma.visibilityRecoveryAdminGrant.deleteMany({ where: { actorId } });
      await cleanup(workspaceId);
      await cleanup(otherWorkspaceId);
    }
  });

  it("durable settlement: duplicate reserve and duplicate settle charge once", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      const args = { operationId, workspaceId, aiTests: 10, limit: 20 };
      assert.equal((await reserveVisibilityOperation(prisma, args)).status, "reserved");
      assert.equal((await reserveVisibilityOperation(prisma, args)).status, "reserved");
      assert.equal((await period(workspaceId)).aiTestsReserved, 10);
      await linkDurableEvidence(workspaceId, operationId, 7);
      assert.equal((await settleVisibilityOperation(prisma, { operationId, workspaceId, actualAiTests: 7 })).status, "committed");
      assert.equal((await settleVisibilityOperation(prisma, { operationId, workspaceId, actualAiTests: 7 })).status, "already_committed");
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 7);
      assert.equal(usage.aiTestsReserved, 0);
    } finally { await cleanup(workspaceId); }
  });

  it("durable settlement: concurrent duplicate settlements only charge once", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      await reserveVisibilityOperation(prisma, { operationId, workspaceId, aiTests: 10, limit: 20 });
      await linkDurableEvidence(workspaceId, operationId, 5);
      const outcomes = await Promise.all([
        settleVisibilityOperation(prisma, { operationId, workspaceId, actualAiTests: 5 }),
        settleVisibilityOperation(prisma, { operationId, workspaceId, actualAiTests: 5 }),
      ]);
      assert.deepEqual(outcomes.map(x => x.status).sort(), ["already_committed", "committed"]);
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 5);
      assert.equal(usage.aiTestsReserved, 0);
    } finally { await cleanup(workspaceId); }
  });

  it("historical: release is idempotent and cannot undo committed usage", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      await reserveVisibilityOperation(prisma, { operationId, workspaceId, aiTests: 10, limit: 20 });
      assert.equal((await releaseVisibilityOperation(prisma, { operationId, workspaceId })).status, "released");
      assert.equal((await releaseVisibilityOperation(prisma, { operationId, workspaceId })).status, "released");
      assert.equal((await settleVisibilityOperation(prisma, { operationId, workspaceId, actualAiTests: 5 })).status, "already_released");
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 0);
      assert.equal(usage.aiTestsReserved, 0);
    } finally { await cleanup(workspaceId); }
  });

  it("historical: unstarted settlement cannot charge and release remains available", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      await reserveVisibilityOperation(prisma, { operationId, workspaceId, aiTests: 10, limit: 20 });
      const outcomes = await Promise.all([
        settleVisibilityOperation(prisma, { operationId, workspaceId, actualAiTests: 5 }),
        releaseVisibilityOperation(prisma, { operationId, workspaceId }),
      ]);
      const usage = await period(workspaceId);
      assert.equal(usage.aiTestsReserved, 0);
      assert.equal(usage.aiTests, 0);
      const op = await prisma.visibilityUsageOperation.findUniqueOrThrow({ where: { id: operationId } });
      assert.equal(op.status, "released");
      assert.equal(op.billableAiTests, null);
      assert.ok(outcomes.some((item) => item.status === "released" || item.status === "already_released"));
      assert.ok(outcomes.some((item) => item.status === "evidence_missing" || item.status === "already_released"));
    } finally { await cleanup(workspaceId); }
  });

  it("historical: one unresolved visibility operation blocks a second and allowance still fails closed", async () => {
    const workspaceId = await setup();
    try {
      const results = await Promise.all([
        reserveVisibilityOperation(prisma, { operationId: randomUUID(), workspaceId, aiTests: 7, limit: 10 }),
        reserveVisibilityOperation(prisma, { operationId: randomUUID(), workspaceId, aiTests: 7, limit: 10 }),
      ]);
      assert.deepEqual(results.map(x => x.status).sort(), ["insufficient_allowance", "reserved"]);
      const usage = await period(workspaceId);
      assert.equal(usage.aiTestsReserved, 7);
      assert.equal(usage.aiTests, 0);
      const openWorkspaceId = await setup();
      const open = await Promise.all([
        reserveVisibilityOperation(prisma, { operationId: randomUUID(), workspaceId: openWorkspaceId, aiTests: 3, limit: 20 }),
        reserveVisibilityOperation(prisma, { operationId: randomUUID(), workspaceId: openWorkspaceId, aiTests: 3, limit: 20 }),
      ]);
      assert.deepEqual(open.map((item) => item.status).sort(), ["reserved", "workspace_busy"]);
      assert.equal((await period(openWorkspaceId)).aiTestsReserved, 3);
      await cleanup(openWorkspaceId);
    } finally { await cleanup(workspaceId); }
  });

  it("historical: rejects operation ID reuse with a different amount or workspace", async () => {
    const workspaceId = await setup();
    const otherWorkspaceId = await setup();
    const operationId = randomUUID();
    try {
      await reserveVisibilityOperation(prisma, { operationId, workspaceId, aiTests: 6, limit: 20 });
      assert.equal((await reserveVisibilityOperation(prisma, { operationId, workspaceId, aiTests: 7, limit: 20 })).status, "conflict");
      assert.equal((await reserveVisibilityOperation(prisma, { operationId, workspaceId: otherWorkspaceId, aiTests: 6, limit: 20 })).status, "conflict");
      assert.equal((await period(workspaceId)).aiTestsReserved, 6);
      assert.equal(await prisma.usagePeriod.count({ where: { workspaceId: otherWorkspaceId } }), 0);
    } finally {
      await cleanup(workspaceId);
      await cleanup(otherWorkspaceId);
    }
  });

  it("historical: rejects operation ID reuse in a different UTC billing month", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 5, limit: 10,
        now: new Date("2026-09-30T23:59:59.000Z"),
      })).status, "reserved");
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 5, limit: 10,
        now: new Date("2026-10-01T00:00:01.000Z"),
      })).status, "conflict");
      assert.equal(await prisma.usagePeriod.count({ where: { workspaceId } }), 1);
    } finally { await cleanup(workspaceId); }
  });

  it("historical: does not execute legacy providers or reserve usage for a paid visibility request", async () => {
    const workspaceId = await setup();
    let chats = 0;
    const before = await prisma.visibilityUsageOperation.count({ where: { workspaceId } });
    try {
      const response = await handleVisibilityRequest({
        gate: {
          ok: true, userId: "ci_user", workspace: { id: workspaceId },
          prisma, entitlements: getEntitlements({ plan: "pro", status: "active", provider: "paddle", providerSubscriptionId: "sub_ci_closed", currentPeriodEnd: new Date(Date.now() + 86400000) }),
          usage: { aiTests: 0 },
        },
        body: { url: "acme.com" },
        deps: {
          chat: async () => { chats += 1; return "no"; },
          configured: true,
          rateLimited: () => false,
          fetchPage: async () => ({ ok: true, text: "<title>Acme</title>" }),
          usageSessionFactory: () => { throw new Error("legacy reservation must not start"); },
        },
      });
      const body = await response.json();
      assert.equal(response.status, 503);
      assert.equal(body.code, "visibility_legacy_closed");
      assert.equal(body.billingStatus, "not_reserved");
      assert.equal(chats, 0);
      assert.equal(await prisma.visibilityUsageOperation.count({ where: { workspaceId } }), before);
      const usage = await prisma.usagePeriod.findFirst({ where: { workspaceId } });
      assert.equal(usage?.aiTests || 0, 0);
      assert.equal(usage?.aiTestsReserved || 0, 0);
    } finally { await cleanup(workspaceId); }
  });

  it("historical: finds one stale reserved operation and a settled durable operation stays closed", async () => {
    const workspaceId = await setup();
    const oldId = randomUUID();
    const recentId = randomUUID();
    const committedId = randomUUID();
    const now = new Date();
    const cutoff = new Date(now.getTime() - 60 * 60 * 1000);
    try {
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId: committedId, workspaceId, aiTests: 3, limit: 20, now,
      })).status, "reserved");
      await linkDurableEvidence(workspaceId, committedId, 2);
      assert.equal((await settleVisibilityOperation(prisma, {
        operationId: committedId, workspaceId, actualAiTests: 2,
      })).status, "committed");
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId: oldId, workspaceId, aiTests: 3, limit: 20, now,
      })).status, "reserved");
      await prisma.visibilityUsageOperation.update({
        where: { id: oldId },
        data: { createdAt: new Date(now.getTime() - 2 * 60 * 60 * 1000) },
      });
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId: recentId, workspaceId, aiTests: 3, limit: 20, now,
      })).status, "workspace_busy");
      const found = await listStaleVisibilityReservations(prisma, { olderThan: cutoff });
      assert.deepEqual(found.filter((op) => op.workspaceId === workspaceId).map((op) => op.id), [oldId]);
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 2);
      assert.equal(usage.aiTestsReserved, 3);
      assert.equal((await prisma.visibilityUsageOperation.findUniqueOrThrow({ where: { id: oldId } })).status, "reserved");
      assert.equal((await prisma.visibilityUsageOperation.findUniqueOrThrow({ where: { id: oldId } })).billableAiTests, null);
    } finally { await cleanup(workspaceId); }
  });

  it("durable settlement: inspects PostgreSQL operation state without exposing another workspace", async () => {
    const workspaceId = await setup();
    const otherWorkspaceId = await setup();
    const operationId = randomUUID();
    try {
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 4, limit: 20, now: new Date(),
      })).status, "reserved");
      const reserved = await inspectVisibilityOperation(prisma, { operationId, workspaceId });
      assert.equal(reserved.status, "reserved");
      assert.equal(reserved.action, "manual_review");
      assert.deepEqual(await inspectVisibilityOperation(prisma, {
        operationId, workspaceId: otherWorkspaceId,
      }), { status: "not_found", action: "none" });
      let usage = await period(workspaceId);
      assert.equal(usage.aiTests, 0);
      assert.equal(usage.aiTestsReserved, 4);

      await linkDurableEvidence(workspaceId, operationId, 3);
      assert.equal((await settleVisibilityOperation(prisma, {
        operationId, workspaceId, actualAiTests: 3,
      })).status, "committed");
      const committed = await inspectVisibilityOperation(prisma, { operationId, workspaceId });
      assert.equal(committed.status, "committed");
      assert.equal(committed.action, "none");
      usage = await period(workspaceId);
      assert.equal(usage.aiTests, 3);
      assert.equal(usage.aiTestsReserved, 0);
    } finally {
      await cleanup(workspaceId);
      await cleanup(otherWorkspaceId);
    }
  });

  it("durable settlement: records HOLD review without exposing other workspaces", async () => {
    const workspaceId = await setup();
    const otherWorkspaceId = await setup();
    const operationId = randomUUID();
    const input = {
      operationId, workspaceId, reviewerId: "ci_reviewer",
      reason: "Provider result cannot yet be verified",
      evidence: ["incident:CI-RECOVERY-1"],
    };
    try {
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 5, limit: 20, now: new Date(),
      })).status, "reserved");

      assert.equal((await recordVisibilityRecoveryHold(prisma, {
        ...input, workspaceId: otherWorkspaceId,
      })).status, "not_found");
      assert.equal(await prisma.visibilityRecoveryReview.count({
        where: { operationId },
      }), 0);

      const recorded = await recordVisibilityRecoveryHold(prisma, input);
      assert.equal(recorded.status, "recorded");
      const reviews = await prisma.visibilityRecoveryReview.findMany({
        where: { operationId },
      });
      assert.equal(reviews.length, 1);
      assert.equal(reviews[0].workspaceId, workspaceId);
      assert.equal(reviews[0].reviewerId, "ci_reviewer");
      assert.equal(reviews[0].decision, "hold");
      assert.deepEqual(reviews[0].evidence, ["incident:CI-RECOVERY-1"]);

      let usage = await period(workspaceId);
      assert.equal(usage.aiTests, 0);
      assert.equal(usage.aiTestsReserved, 5);
      assert.equal((await prisma.visibilityUsageOperation.findUniqueOrThrow({
        where: { id: operationId },
      })).status, "reserved");

      await linkDurableEvidence(workspaceId, operationId, 3);
      assert.equal((await settleVisibilityOperation(prisma, {
        operationId, workspaceId, actualAiTests: 3,
      })).status, "committed");
      assert.equal((await recordVisibilityRecoveryHold(prisma, input)).status, "not_reserved");
      assert.equal(await prisma.visibilityRecoveryReview.count({
        where: { operationId },
      }), 1);
      usage = await period(workspaceId);
      assert.equal(usage.aiTests, 3);
      assert.equal(usage.aiTestsReserved, 0);
    } finally {
      await cleanup(workspaceId);
      await cleanup(otherWorkspaceId);
    }
  });

  it("durable settlement: serializes concurrent HOLD review and settlement", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 6, limit: 20, now: new Date(),
      })).status, "reserved");
      await linkDurableEvidence(workspaceId, operationId, 4);
      const [review, settlement] = await Promise.all([
        recordVisibilityRecoveryHold(prisma, {
          operationId, workspaceId, reviewerId: "ci_race_reviewer",
          reason: "Awaiting provider evidence", evidence: ["incident:CI-RACE-1"],
        }),
        settleVisibilityOperation(prisma, { operationId, workspaceId, actualAiTests: 4 }),
      ]);
      assert.equal(settlement.status, "committed");
      assert.ok(["recorded", "not_reserved"].includes(review.status));
      const reviews = await prisma.visibilityRecoveryReview.findMany({
        where: { operationId },
      });
      assert.equal(reviews.length, review.status === "recorded" ? 1 : 0);
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 4);
      assert.equal(usage.aiTestsReserved, 0);
      assert.equal((await prisma.visibilityUsageOperation.findUniqueOrThrow({
        where: { id: operationId },
      })).status, "committed");
    } finally { await cleanup(workspaceId); }
  });

  it("historical: isolates PostgreSQL recovery review history by workspace and operation", async () => {
    const workspaceId = await setup();
    const otherWorkspaceId = await setup();
    const operationId = randomUUID();
    const secondOperationId = randomUUID();
    try {
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 2, limit: 20, now: new Date(),
      })).status, "reserved");
      assert.equal((await recordVisibilityRecoveryHold(prisma, {
        operationId, workspaceId, reviewerId: "ci_history_reviewer",
        reason: "Awaiting provider verification",
        evidence: ["incident:CI-HISTORY"],
      })).status, "recorded");
      assert.equal((await releaseVisibilityOperation(prisma, { operationId, workspaceId })).status, "released");
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId: secondOperationId, workspaceId, aiTests: 2, limit: 20, now: new Date(),
      })).status, "reserved");
      assert.equal((await recordVisibilityRecoveryHold(prisma, {
        operationId: secondOperationId, workspaceId, reviewerId: "ci_history_reviewer",
        reason: "Awaiting provider verification",
        evidence: ["incident:CI-HISTORY"],
      })).status, "recorded");
      const owned = await listVisibilityRecoveryReviews(prisma, {
        operationId, workspaceId,
      });
      assert.equal(owned.length, 1);
      assert.equal(owned[0].operationId, operationId);
      assert.equal(owned[0].workspaceId, workspaceId);
      assert.equal(owned[0].reviewerId, "ci_history_reviewer");
      assert.deepEqual(owned[0].evidence, ["incident:CI-HISTORY"]);
      assert.deepEqual(await listVisibilityRecoveryReviews(prisma, {
        operationId, workspaceId: otherWorkspaceId,
      }), []);
      assert.deepEqual(await listVisibilityRecoveryReviews(prisma, {
        operationId: secondOperationId, workspaceId: otherWorkspaceId,
      }), []);
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 0);
      assert.equal(usage.aiTestsReserved, 2);
    } finally {
      await cleanup(workspaceId);
      await cleanup(otherWorkspaceId);
    }
  });

  it("historical: rejects unsafe recovery audit decisions at the PostgreSQL constraint layer", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 2, limit: 20, now: new Date(),
      })).status, "reserved");
      for (const invalid of [
        { decision: "release", evidence: ["incident:CI-1"], reviewerId: "ci_reviewer" },
        { decision: "settle", evidence: ["incident:CI-1"], reviewerId: "ci_reviewer" },
        { decision: "hold", evidence: [], reviewerId: "ci_reviewer" },
        { decision: "hold", evidence: ["incident:CI-1"], reviewerId: " " },
      ]) {
        await assert.rejects(prisma.visibilityRecoveryReview.create({
          data: {
            operationId, workspaceId, reason: "CI constraint test",
            ...invalid,
          },
        }));
      }
      assert.equal(await prisma.visibilityRecoveryReview.count({
        where: { operationId },
      }), 0);
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 0);
      assert.equal(usage.aiTestsReserved, 2);
    } finally { await cleanup(workspaceId); }
  });

  it("historical: retains HOLD review history by rejecting deletion of its parent operation", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 2, limit: 20, now: new Date(),
      })).status, "reserved");
      assert.equal((await recordVisibilityRecoveryHold(prisma, {
        operationId, workspaceId, reviewerId: "ci_retention_reviewer",
        reason: "Pending reconciliation", evidence: ["incident:CI-RETENTION"],
      })).status, "recorded");
      await assert.rejects(prisma.visibilityUsageOperation.delete({
        where: { id: operationId },
      }));
      assert.equal(await prisma.visibilityRecoveryReview.count({
        where: { operationId },
      }), 1);
      assert.equal((await prisma.visibilityUsageOperation.findUniqueOrThrow({
        where: { id: operationId },
      })).status, "reserved");
    } finally { await cleanup(workspaceId); }
  });

  it("historical: mixed legacy and operation-ledger reservations share one quota", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    const limit = 10;
    try {
      const [legacy, ledger] = await Promise.all([
        reserveUsage(prisma, workspaceId, { aiTests: 7, limit }),
        reserveVisibilityOperation(prisma, {
          operationId, workspaceId, aiTests: 7, limit, now: new Date(),
        }),
      ]);
      const admitted = Number(legacy.ok) + Number(ledger.status === "reserved");
      assert.equal(admitted, 1, "only one of two 7-test reservations fits quota 10");
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 0);
      assert.equal(usage.aiTestsReserved, 7);
      assert.ok(usage.aiTests + usage.aiTestsReserved <= limit);
      if (legacy.ok) {
        assert.equal(ledger.status, "insufficient_allowance");
        await releaseUsage(prisma, workspaceId, { reservedAiTests: 7 });
      } else {
        assert.equal(ledger.status, "reserved");
        assert.equal((await releaseVisibilityOperation(prisma, {
          operationId, workspaceId,
        })).status, "released");
      }
      const after = await period(workspaceId);
      assert.equal(after.aiTests, 0);
      assert.equal(after.aiTestsReserved, 0);
    } finally { await cleanup(workspaceId); }
  });

  it("durable settlement: mixed legacy and ledger settlements preserve shared counters", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    const limit = 20;
    try {
      const [legacy, ledger] = await Promise.all([
        reserveUsage(prisma, workspaceId, { aiTests: 7, limit }),
        reserveVisibilityOperation(prisma, {
          operationId, workspaceId, aiTests: 7, limit, now: new Date(),
        }),
      ]);
      assert.equal(legacy.ok, true);
      assert.equal(ledger.status, "reserved");
      assert.equal((await period(workspaceId)).aiTestsReserved, 14);
      await linkDurableEvidence(workspaceId, operationId, 4);
      const [legacyCommitted, ledgerCommitted] = await Promise.all([
        commitUsage(prisma, workspaceId, {
          reservedAiTests: 7, actualAiTests: 5,
        }),
        settleVisibilityOperation(prisma, {
          operationId, workspaceId, actualAiTests: 4,
        }),
      ]);
      assert.ok(legacyCommitted);
      assert.equal(ledgerCommitted.status, "committed");
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 9);
      assert.equal(usage.aiTestsReserved, 0);
      assert.ok(usage.aiTests <= limit);
      assert.equal((await settleVisibilityOperation(prisma, {
        operationId, workspaceId, actualAiTests: 4,
      })).status, "already_committed");
      assert.equal((await period(workspaceId)).aiTests, 9);
    } finally { await cleanup(workspaceId); }
  });

  it("durable settlement: mixed-mode settlement across UTC month boundary charges original periods", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    const beforeMidnight = new Date("2026-10-31T23:59:59.000Z");
    const afterMidnight = new Date("2026-11-01T00:00:01.000Z");
    try {
      const legacy = await reserveUsage(prisma, workspaceId, {
        aiTests: 6, limit: 20,
      }, beforeMidnight);
      assert.equal(legacy.ok, true);
      const ledger = await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 7, limit: 20, now: beforeMidnight,
      });
      assert.equal(ledger.status, "reserved");
      await linkDurableEvidence(workspaceId, operationId, 5);
      // Legacy handler carries periodAt from reservation through settlement.
      await commitUsage(prisma, workspaceId, {
        reservedAiTests: 6, actualAiTests: 4,
      }, beforeMidnight);
      assert.equal((await settleVisibilityOperation(prisma, {
        operationId, workspaceId, actualAiTests: 5,
      })).status, "committed");
      const october = await prisma.usagePeriod.findUniqueOrThrow({
        where: { workspaceId_periodStart: {
          workspaceId, periodStart: new Date("2026-10-01T00:00:00.000Z"),
        } },
      });
      assert.equal(october.aiTests, 9);
      assert.equal(october.aiTestsReserved, 0);
      // A new request after midnight belongs to the next period.
      const november = await reserveUsage(prisma, workspaceId, {
        aiTests: 3, limit: 20,
      }, afterMidnight);
      assert.equal(november.ok, true);
      const octoberAgain = await prisma.usagePeriod.findUniqueOrThrow({
        where: { id: october.id },
      });
      assert.equal(octoberAgain.aiTests, 9);
      assert.equal(octoberAgain.aiTestsReserved, 0);
      const novemberPeriod = await prisma.usagePeriod.findUniqueOrThrow({
        where: { workspaceId_periodStart: {
          workspaceId, periodStart: new Date("2026-11-01T00:00:00.000Z"),
        } },
      });
      assert.equal(novemberPeriod.aiTests, 0);
      assert.equal(novemberPeriod.aiTestsReserved, 3);
      await releaseUsage(prisma, workspaceId, {
        reservedAiTests: 3,
      }, afterMidnight);
    } finally { await cleanup(workspaceId); }
  });

  it("historical: mixed-mode legacy settlement and ledger release leave no phantom holds", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      const [legacy, ledger] = await Promise.all([
        reserveUsage(prisma, workspaceId, { aiTests: 7, limit: 20 }),
        reserveVisibilityOperation(prisma, {
          operationId, workspaceId, aiTests: 7, limit: 20, now: new Date(),
        }),
      ]);
      assert.equal(legacy.ok, true);
      assert.equal(ledger.status, "reserved");
      assert.equal((await period(workspaceId)).aiTestsReserved, 14);
      const [legacyCommitted, ledgerReleased] = await Promise.all([
        commitUsage(prisma, workspaceId, {
          reservedAiTests: 7, actualAiTests: 5,
        }),
        releaseVisibilityOperation(prisma, { operationId, workspaceId }),
      ]);
      assert.ok(legacyCommitted);
      assert.equal(ledgerReleased.status, "released");
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 5);
      assert.equal(usage.aiTestsReserved, 0);
      assert.equal((await releaseVisibilityOperation(prisma, {
        operationId, workspaceId,
      })).status, "released");
      assert.equal((await settleVisibilityOperation(prisma, {
        operationId, workspaceId, actualAiTests: 7,
      })).status, "already_released");
      const after = await period(workspaceId);
      assert.equal(after.aiTests, 5);
      assert.equal(after.aiTestsReserved, 0);
    } finally { await cleanup(workspaceId); }
  });

  it("durable settlement: rollback to legacy reservations preserves committed ledger usage", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      const ledger = await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 7, limit: 10, now: new Date(),
      });
      assert.equal(ledger.status, "reserved");
      await linkDurableEvidence(workspaceId, operationId, 6);
      assert.equal((await settleVisibilityOperation(prisma, {
        operationId, workspaceId, actualAiTests: 6,
      })).status, "committed");
      const beforeRollback = await period(workspaceId);
      assert.equal(beforeRollback.aiTests, 6);
      assert.equal(beforeRollback.aiTestsReserved, 0);
      // Simulate disabling the new adapter for subsequent requests.
      const rejected = await reserveUsage(prisma, workspaceId, {
        aiTests: 5, limit: 10,
      });
      assert.equal(rejected.ok, false);
      assert.equal(rejected.reason, "insufficient_allowance");
      const admitted = await reserveUsage(prisma, workspaceId, {
        aiTests: 4, limit: 10,
      });
      assert.equal(admitted.ok, true);
      await commitUsage(prisma, workspaceId, {
        reservedAiTests: 4, actualAiTests: 3,
      });
      const afterRollback = await period(workspaceId);
      assert.equal(afterRollback.aiTests, 9);
      assert.equal(afterRollback.aiTestsReserved, 0);
      assert.equal((await settleVisibilityOperation(prisma, {
        operationId, workspaceId, actualAiTests: 6,
      })).status, "already_committed");
      assert.equal((await period(workspaceId)).aiTests, 9);
    } finally { await cleanup(workspaceId); }
  });

  it("historical: recovery HOLD audit rejects explicit release and settle decisions", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 2, limit: 10, now: new Date(),
      })).status, "reserved");
      for (const decision of ["release", "settle"]) {
        await assert.rejects(
          recordVisibilityRecoveryHold(prisma, {
            operationId, workspaceId, reviewerId: "reviewer-test",
            decision, evidence: ["incident:REC-1"], reason: "Verify provider usage",
          }),
          /not enabled/,
        );
      }
      const reviews = await prisma.visibilityRecoveryReview.count({
        where: { operationId, workspaceId },
      });
      assert.equal(reviews, 0);
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 0);
      assert.equal(usage.aiTestsReserved, 2);
    } finally { await cleanup(workspaceId); }
  });

  it("missing evidence: a historical reservation cannot settle or change usage", async () => {
    const workspaceId = await setup();
    const operationId = randomUUID();
    try {
      assert.equal((await reserveVisibilityOperation(prisma, {
        operationId, workspaceId, aiTests: 4, limit: 20,
      })).status, "reserved");
      assert.equal((await settleVisibilityOperation(prisma, {
        operationId, workspaceId, actualAiTests: 2,
      })).status, "evidence_missing");
      const operation = await prisma.visibilityUsageOperation.findUniqueOrThrow({ where: { id: operationId } });
      assert.equal(operation.status, "reserved");
      assert.equal(operation.auditId, null);
      assert.equal(operation.billableAiTests, null);
      const usage = await period(workspaceId);
      assert.equal(usage.aiTests, 0);
      assert.equal(usage.aiTestsReserved, 4);
      assert.equal(usage.audits, 0);
      assert.equal(usage.monitoringRuns, 0);
    } finally { await cleanup(workspaceId); }
  });

  it("monitoring isolation: monitoring operations stay outside visibility settlement and the partial index", async () => {
    const workspaceId = await setup();
    const first = randomUUID();
    const second = randomUUID();
    try {
      const usagePeriod = await prisma.usagePeriod.create({
        data: {
          workspaceId,
          periodStart: new Date(Date.UTC(2099, 0, 1)),
          periodEnd: new Date(Date.UTC(2099, 1, 1)),
          aiTestsReserved: 6,
        },
      });
      for (const operationId of [first, second]) {
        await prisma.visibilityUsageOperation.create({
          data: {
            id: operationId,
            workspaceId,
            usagePeriodId: usagePeriod.id,
            reservedAiTests: 3,
            purpose: "monitoring",
            status: "reserved",
          },
        });
      }
      assert.equal((await settleVisibilityOperation(prisma, {
        operationId: first, workspaceId, actualAiTests: 1,
      })).status, "monitoring_owned");
      const usage = await prisma.usagePeriod.findUniqueOrThrow({ where: { id: usagePeriod.id } });
      assert.equal(usage.aiTestsReserved, 6);
      assert.equal(usage.aiTests, 0);
      assert.equal(usage.monitoringRuns, 0);
      const rows = await prisma.visibilityUsageOperation.findMany({ where: { workspaceId } });
      assert.equal(rows.length, 2);
      assert.ok(rows.every((row) => row.purpose === "monitoring" && row.billableAiTests == null && row.auditId == null));
    } finally { await cleanup(workspaceId); }
  });
});
