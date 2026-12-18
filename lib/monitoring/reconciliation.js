import { createHash } from "node:crypto";
import { releaseMonitoringOperation } from "../billing/monitoring-settlement.js";
import { usageOperationIdForExecution } from "./execution.js";

/**
 * Monitoring reconciliation. Authorization is linearized on the grant row
 * lock inside this transaction, after the same actor advisory lock used by
 * grant changes (hashtextextended(actor, 921)) and before any billing write.
 * Clerk is resolved by the caller before the transaction starts. A committed
 * revocation is visible at the grant re-read, so an earlier allow cannot
 * release credits after that revocation.
 *
 * Idempotency then takes hashtextextended(workspaceId || ':' || key, 922), reads an existing review,
 * and compares workspace, operator, action, target, and fingerprint. The unique
 * key is only the race backstop. A conflicting key returns no other review body.
 *
 * MonitoringRecoveryReview rejects ordinary UPDATE, DELETE, and TRUNCATE.
 * That does not stop the table owner or a superuser from disabling the trigger.
 */

const KEY = /^[A-Za-z0-9_-]{16,80}$/;
const EVIDENCE = /^[A-Za-z0-9_.:-]{1,80}$/;
const ACTIONS = new Set(["hold", "release_unstarted", "escalate_unproven_hold"]);
const AMBIGUOUS = new Set(["provider_started", "reconciliation_required"]);

export function requestFingerprint(input) {
  const canonical = JSON.stringify({
    action: input.action,
    workspaceId: input.workspaceId,
    monitoringId: input.monitoringId || null,
    executionId: input.executionId || null,
    operationId: input.operationId || null,
    reason: input.reason,
    evidence: [...input.evidence].sort(),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function parseReconciliationRequest(input) {
  const action = input?.action;
  const workspaceId = input?.workspaceId;
  const operatorId = input?.operatorId;
  const idempotencyKey = input?.idempotencyKey;
  const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
  const evidence = input?.evidence;
  if (!ACTIONS.has(action)) return { ok: false, status: "rejected" };
  if (typeof workspaceId !== "string" || !workspaceId.trim()) return { ok: false, status: "rejected" };
  if (typeof operatorId !== "string" || !operatorId.trim()) return { ok: false, status: "denied" };
  if (typeof idempotencyKey !== "string" || !KEY.test(idempotencyKey)) return { ok: false, status: "rejected" };
  if (!reason || reason.length > 500) return { ok: false, status: "rejected" };
  if (!Array.isArray(evidence) || evidence.length < 1 || evidence.length > 8 ||
      evidence.some((item) => typeof item !== "string" || !EVIDENCE.test(item))) {
    return { ok: false, status: "rejected" };
  }
  const monitoringId = optionalId(input?.monitoringId);
  const executionId = optionalId(input?.executionId);
  const operationId = optionalId(input?.operationId);
  if (monitoringId === false || executionId === false || operationId === false) return { ok: false, status: "rejected" };
  return {
    ok: true,
    action,
    workspaceId: workspaceId.trim(),
    operatorId: operatorId.trim(),
    idempotencyKey,
    reason,
    evidence: [...evidence],
    monitoringId,
    executionId,
    operationId,
  };
}

function optionalId(value) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !value.trim()) return false;
  return value.trim();
}

function permissionFor(action) {
  return action === "release_unstarted" ? "monitoring.recovery.resolve" : "monitoring.recovery.review";
}

function sameTarget(existing, request) {
  return existing.workspaceId === request.workspaceId
    && existing.operatorId === request.operatorId
    && existing.action === request.action
    && existing.monitoringId === request.monitoringId
    && (existing.executionId || null) === (request.executionId || null)
    && (existing.operationId || null) === (request.operationId || null)
    && existing.requestFingerprint === request.requestFingerprint;
}

function publicReview(row) {
  return {
    status: "idempotent",
    action: row.action,
    reviewId: row.id,
    beforeState: row.beforeState,
    afterState: row.afterState,
  };
}

async function lockGrant(tx, operatorId, workspaceId, permission) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${operatorId}, 921))::text AS "lockResult"`;
  const rows = await tx.$queryRaw`
    SELECT "enabled", "permissions", "workspaceIds"
    FROM "VisibilityRecoveryAdminGrant"
    WHERE "actorId" = ${operatorId}
    FOR UPDATE
  `;
  const grant = rows[0];
  return Boolean(
    grant?.enabled === true
    && Array.isArray(grant.permissions) && grant.permissions.includes(permission)
    && Array.isArray(grant.workspaceIds) && grant.workspaceIds.includes(workspaceId)
  );
}

async function existingReview(tx, key, workspaceId) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${workspaceId} || ':' || ${key}, 922))::text AS "lockResult"`;
  const rows = await tx.$queryRaw`
    SELECT "id", "workspaceId", "monitoringId", "executionId", "operationId",
           "operatorId", "action", "requestFingerprint", "beforeState", "afterState"
    FROM "MonitoringRecoveryReview"
    WHERE "idempotencyKey" = ${key}
      AND "workspaceId" = ${workspaceId}
  `;
  return rows[0] || null;
}

export async function reconcileMonitoring(db, input) {
  const parsed = parseReconciliationRequest(input);
  if (!parsed.ok) return { status: parsed.status };
  try {
    return await db.$transaction((tx) => applyReconciliation(tx, parsed));
  } catch (error) {
    if (error?.code === "P2002") return readIdempotentResult(db, parsed);
    throw error;
  }
}

async function readIdempotentResult(db, request) {
  return db.$transaction(async (tx) => {
    const allowed = await lockGrant(tx, request.operatorId, request.workspaceId, permissionFor(request.action));
    if (!allowed) return { status: "denied" };
    const existing = await existingReview(tx, request.idempotencyKey, request.workspaceId);
    if (!existing || existing.operatorId !== request.operatorId || existing.workspaceId !== request.workspaceId) {
      return { status: "conflict" };
    }
    const comparable = {
      ...request,
      operationId: request.operationId || existing.operationId,
      requestFingerprint: requestFingerprint({
        ...request,
        operationId: request.operationId || existing.operationId,
      }),
    };
    return sameTarget(existing, comparable) ? publicReview(existing) : { status: "conflict" };
  });
}

async function applyReconciliation(tx, request) {
  const allowed = await lockGrant(tx, request.operatorId, request.workspaceId, permissionFor(request.action));
  if (!allowed) return { status: "denied" };
  const existing = await existingReview(tx, request.idempotencyKey, request.workspaceId);
  if (existing) {
    const comparable = {
      ...request,
      operationId: request.operationId || existing.operationId,
      requestFingerprint: requestFingerprint({
        ...request,
        operationId: request.operationId || existing.operationId,
      }),
    };
    if (existing.operatorId !== request.operatorId || existing.workspaceId !== request.workspaceId) {
      return { status: "conflict" };
    }
    return sameTarget(existing, comparable) ? publicReview(existing) : { status: "conflict" };
  }
  if (request.action === "escalate_unproven_hold") return escalate(tx, request);
  return executionAction(tx, request);
}

async function executionAction(tx, request) {
  if (!request.executionId || !request.monitoringId) return { status: "rejected" };
  await tx.$queryRaw`SELECT "id" FROM "Monitoring" WHERE "id" = ${request.monitoringId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "MonitoringExecution" WHERE "id" = ${request.executionId} AND "workspaceId" = ${request.workspaceId} FOR UPDATE`;
  const execution = await tx.monitoringExecution.findUnique({ where: { id: request.executionId } });
  if (!execution || execution.workspaceId !== request.workspaceId || execution.monitoringId !== request.monitoringId) {
    return { status: "rejected" };
  }
  const operationId = usageOperationIdForExecution(execution.id);
  if (execution.usageOperationId !== operationId) return { status: "rejected" };
  if (request.operationId && request.operationId !== operationId) return { status: "rejected" };
  const fingerprint = requestFingerprint({ ...request, operationId });
  if (!execution.websiteId) return { status: "rejected" };
  const websiteRows = await tx.$queryRaw`
    SELECT "id" FROM "Website"
    WHERE "id" = ${execution.websiteId} AND "workspaceId" = ${request.workspaceId}
    FOR UPDATE
  `;
  if (!websiteRows[0]) return { status: "rejected" };
  const operationRows = await tx.$queryRaw`
    SELECT "id", "status", "purpose", "workspaceId", "usagePeriodId", "reservedAiTests"
    FROM "VisibilityUsageOperation"
    WHERE "id" = ${operationId}
      AND "workspaceId" = ${request.workspaceId}
    FOR UPDATE
  `;
  const operation = operationRows[0];
  if (!operation || operation.workspaceId !== request.workspaceId || operation.purpose !== "monitoring") {
    return { status: "rejected" };
  }
  if (request.action === "hold") return hold(tx, request, execution, operation, fingerprint, operationId);
  if (request.action === "release_unstarted") {
    return releaseUnstarted(tx, request, execution, operation, fingerprint, operationId);
  }
  return { status: "rejected" };
}

async function hold(tx, request, execution, operation, fingerprint, operationId) {
  if (!AMBIGUOUS.has(execution.phase) || execution.auditId) return { status: "rejected" };
  if (operation.status !== "reserved") return { status: "rejected" };
  const state = { phase: execution.phase, operationStatus: operation.status, billing: "unresolved" };
  const review = await insertReview(tx, request, {
    websiteId: execution.websiteId, operationId, fingerprint, beforeState: state, afterState: state,
  });
  return { status: "recorded", action: "hold", reviewId: review.id, beforeState: state, afterState: state };
}

async function releaseUnstarted(tx, request, execution, operation, fingerprint, operationId) {
  if (execution.phase !== "claimed" || execution.auditId) return { status: "rejected" };
  if (operation.status !== "reserved") return { status: operation.status === "committed" ? "committed" : "rejected" };
  const beforeState = { phase: execution.phase, operationStatus: "reserved", billing: "reserved" };
  const released = await releaseMonitoringOperation(tx, {
    operationId,
    executionId: execution.id,
    workspaceId: request.workspaceId,
    monitoringId: request.monitoringId,
    fence: execution.fence,
    allowedPhase: "claimed",
  });
  if (released.status !== "released") return { status: released.status === "committed" ? "committed" : "rejected" };
  const failed = await tx.monitoringExecution.updateMany({
    where: { id: execution.id, workspaceId: request.workspaceId, fence: execution.fence, phase: "claimed", auditId: null },
    data: { phase: "failed" },
  });
  if (failed.count !== 1) throw new Error("Monitoring release lost ownership");
  await tx.monitoring.updateMany({
    where: { id: request.monitoringId, currentExecutionId: execution.id },
    data: { lastStatus: "failed", lastError: null },
  });
  const afterState = { phase: "failed", operationStatus: "released", billing: "released" };
  const review = await insertReview(tx, request, {
    websiteId: execution.websiteId, operationId, fingerprint, beforeState, afterState,
  });
  return { status: "released", action: "release_unstarted", reviewId: review.id, beforeState, afterState };
}

async function escalate(tx, request) {
  if (!request.monitoringId || request.executionId || request.operationId) return { status: "rejected" };
  const rows = await tx.$queryRaw`
    SELECT m."id", m."websiteId", m."lastStatus", m."lastError"
    FROM "Monitoring" m
    JOIN "Website" w ON w."id" = m."websiteId"
    WHERE m."id" = ${request.monitoringId}
      AND w."workspaceId" = ${request.workspaceId}
    FOR UPDATE OF m, w
  `;
  const monitor = rows[0];
  if (!monitor || monitor.lastStatus !== "reconciliation_required" || monitor.lastError !== "legacy_running_unreconciled") {
    return { status: "rejected" };
  }
  const executions = await tx.monitoringExecution.count({ where: { monitoringId: request.monitoringId } });
  if (executions !== 0) return { status: "rejected" };
  const state = { monitorStatus: "reconciliation_required", execution: null, operation: null, aggregateHold: "unproven" };
  const fingerprint = requestFingerprint({ ...request, executionId: null, operationId: null });
  if (!monitor.websiteId) return { status: "rejected" };
  const review = await insertReview(tx, request, {
    websiteId: monitor.websiteId, operationId: null, fingerprint, beforeState: state, afterState: state,
  });
  return { status: "recorded", action: "escalate_unproven_hold", reviewId: review.id, beforeState: state, afterState: state };
}

async function insertReview(tx, request, { websiteId, operationId, fingerprint, beforeState, afterState }) {
  return tx.monitoringRecoveryReview.create({
    data: {
      idempotencyKey: request.idempotencyKey,
      workspaceId: request.workspaceId,
      websiteId,
      monitoringId: request.monitoringId,
      executionId: request.executionId,
      operationId,
      operatorId: request.operatorId,
      action: request.action,
      reason: request.reason,
      evidence: request.evidence,
      beforeState,
      afterState,
      requestFingerprint: fingerprint,
    },
    select: { id: true },
  });
}

export async function reconcileMonitoringAsClerk(prisma, input, { getAuth } = {}) {
  if (typeof getAuth !== "function") throw new TypeError("Clerk server auth resolver required");
  const session = await getAuth();
  const operatorId = session?.userId;
  if (typeof operatorId !== "string" || !operatorId.trim()) return { status: "denied" };
  const { operatorId: _ignored, role: _role, actorId: _actor, ...request } = input ?? {};
  return reconcileMonitoring(prisma, { ...request, operatorId });
}
