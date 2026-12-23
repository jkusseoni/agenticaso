import { canRunVisibility, VISIBILITY_PRO_REQUIRED } from "./entitlements.js";
import { createHash } from "node:crypto";
import { utcTimestamp } from "../db/utc-timestamp.js";
import {
  admitCapacityReservation,
  holdVisibilityCapacityReservation,
  loadVisibilityCapacityReservation,
  lockWorkspaceForUpdate,
  readLockedEntitlements,
} from "../db/website-capacity.js";
import { isUnlimited } from "./plans.js";
import { recoverAbandonedTechnicalCapacity } from "../technical-report/report.js";
import { reserveLinkedOperation, releaseVisibilityOperation } from "./visibility-reservation.js";
import { settleVisibilityOperation } from "./visibility-settlement.js";

const KEY_PATTERN = /^[A-Za-z0-9_-]{16,80}$/;

export function visibilityOperationId(workspaceId, idempotencyKey) {
  return `vis_${createHash("sha256").update(`${workspaceId}\n${idempotencyKey}`).digest("hex")}`;
}

export function visibilityRequestFingerprint({ url, brand = "", questions = [] }) {
  const canonical = JSON.stringify({
    url: String(url || ""),
    brand: String(brand || ""),
    questions: (questions || []).map((item) => String(item || "")),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function validateVisibilityIdempotencyKey(value) {
  const key = String(value || "").trim();
  if (!KEY_PATTERN.test(key)) {
    const error = new Error("idempotency_key_required");
    error.code = "idempotency_key_required";
    throw error;
  }
  return key;
}

function customerPayload({ billingStatus, auditId = null, websiteId = null, charged = 0, expected = 0 }) {
  const notices = {
    confirmed: "Saved result confirmed.",
    released: "This request was released before provider execution.",
    unconfirmed: "Billing is unconfirmed. Do not start another check for this result.",
    under_review: "This request is under review. Do not start another check for this result.",
  };
  return {
    ok: true,
    payload: {
      persistence: {
        saved: Boolean(auditId) && billingStatus === "confirmed",
        auditId,
        websiteId,
        previousAuditId: null,
        comparison: "not_requested",
      },
      usage: {
        aiTestsCharged: billingStatus === "confirmed" ? charged : 0,
        expectedAiTests: expected,
        billingStatus,
        notice: notices[billingStatus] || notices.unconfirmed,
      },
      audit: auditId ? { id: auditId, websiteId } : undefined,
    },
  };
}

async function readOwned(prisma, operationId, workspaceId) {
  if (typeof prisma?.visibilityUsageOperation?.findUnique !== "function") return null;
  const operation = await prisma.visibilityUsageOperation.findUnique({ where: { id: operationId } });
  if (!operation || operation.workspaceId !== workspaceId || operation.purpose === "monitoring") return null;
  return operation;
}

async function markProviderStarted(tx, { operationId, workspaceId, requestFingerprint, startedAt }) {
  if (typeof tx.$executeRaw === "function") {
    return Number(await tx.$executeRaw`
      UPDATE "VisibilityUsageOperation"
      SET "providerStartedAt" = ${utcTimestamp(startedAt)}::timestamp(3),
          "updatedAt" = ${utcTimestamp(startedAt)}::timestamp(3)
      WHERE "id" = ${operationId}
        AND "workspaceId" = ${workspaceId}
        AND "purpose" = 'visibility'
        AND "status" = 'reserved'
        AND "requestFingerprint" = ${requestFingerprint}
        AND "providerStartedAt" IS NULL
        AND "auditId" IS NULL
    `);
  }
  return (await tx.visibilityUsageOperation.updateMany({
    where: {
      id: operationId,
      workspaceId,
      purpose: "visibility",
      status: "reserved",
      requestFingerprint,
      providerStartedAt: null,
      auditId: null,
    },
    data: { providerStartedAt: startedAt },
  })).count;
}

export async function claimVisibilityProviderStart(prisma, { operationId, workspaceId, requestFingerprint }) {
  const startedAt = new Date();
  const run = async (tx) => {
    const locked = await lockWorkspaceForUpdate(tx, workspaceId);
    if (!locked) return { status: "conflict" };
    const count = await markProviderStarted(tx, { operationId, workspaceId, requestFingerprint, startedAt });
    if (count === 1) {
      const reservation = await loadVisibilityCapacityReservation(tx, workspaceId, operationId);
      if (reservation) {
        const held = await holdVisibilityCapacityReservation(tx, {
          workspaceId,
          visibilityOperationId: operationId,
          requestFingerprint,
          now: startedAt,
        });
        if (!held) {
          const error = new Error("capacity_hold_failed");
          error.code = "CAPACITY_HOLD_FAILED";
          throw error;
        }
      }
      return { status: "authorized" };
    }
    const operation = await readOwned(tx, operationId, workspaceId);
    if (!operation || operation.requestFingerprint !== requestFingerprint) return { status: "conflict" };
    if (operation.status === "committed") return { status: "committed", operation };
    if (operation.status === "released") return { status: "released", operation };
    if (operation.auditId) return { status: "settle", operation };
    if (operation.providerStartedAt) return { status: "under_review", operation };
    return { status: "unconfirmed", operation };
  };
  try {
    if (typeof prisma.$transaction === "function") return await prisma.$transaction(run);
    return await run(prisma);
  } catch {
    return { status: "unconfirmed" };
  }
}

/**
 * Count billable visibility results from normalized provider output.
 * This runs before raw answers are suppressed. An empty answer, a failure,
 * a provider that was not called, and a repeated provider/question pair
 * are not billable. Zero is a real completed result, not missing evidence.
 */
export function countTrustedVisibilityResults(auditResult) {
  const seen = new Set();
  const rows = [];
  for (const row of auditResult?.byQuestion || []) {
    const question = String(row?.query || row?.question || "");
    for (const provider of row?.providers || []) {
      rows.push({ ...provider, question: provider?.question || question });
    }
  }
  if (!auditResult?.byQuestion?.length && Array.isArray(auditResult?.providers)) {
    rows.push(...auditResult.providers);
  }
  for (const result of rows) {
    if (!result || result.ok === false || result.meta?.providerCalled === false || result.error) continue;
    if (!String(result.answer ?? "").trim()) continue;
    const provider = String(result.provider || "");
    const question = String(result.question || "");
    if (!provider || !question) continue;
    seen.add(`${provider}\n${question}`);
  }
  return seen.size;
}

export function trustedVisibilityEvidence(operation) {
  const evidence = operation?.billableAiTests;
  if (!operation?.auditId || typeof evidence !== "number" || !Number.isSafeInteger(evidence) || evidence < 0) return null;
  if (!Number.isSafeInteger(operation.reservedAiTests) || evidence > operation.reservedAiTests) return null;
  return evidence;
}

// The URL-only browser flow can check a lost response without starting or settling work.
export async function readCommittedVisibility(prisma, { workspaceId, idempotencyKey, url }) {
  const id = visibilityOperationId(workspaceId, validateVisibilityIdempotencyKey(idempotencyKey));
  const operation = await readOwned(prisma, id, workspaceId);
  if (operation?.status !== "committed" || operation.purpose !== "visibility") return null;
  const decision = await replayDecision(prisma, operation, visibilityRequestFingerprint({ url }), {});
  const payload = decision.replay?.payload;
  return payload?.persistence?.saved && payload.usage?.billingStatus === "confirmed" ? payload : null;
}

async function replayDecision(prisma, operation, fingerprint, deps) {
  if (operation.requestFingerprint !== fingerprint) {
    return { http: 409, body: { error: "This idempotency key does not match the stored request.", code: "idempotency_conflict", billingStatus: "unconfirmed" } };
  }
  if (operation.purpose === "monitoring") {
    return { http: 409, body: { error: "This idempotency key does not match the stored request.", code: "idempotency_conflict" } };
  }
  if (operation.status === "released") {
    return { replay: customerPayload({ billingStatus: "released", expected: operation.reservedAiTests }) };
  }
  if (operation.status === "committed") {
    const charged = operation.actualAiTests;
    if (!operation.auditId || !Number.isSafeInteger(charged) || charged < 0) {
      return { replay: customerPayload({ billingStatus: "unconfirmed", auditId: operation.auditId, websiteId: operation.websiteId, expected: operation.reservedAiTests }) };
    }
    return { replay: customerPayload({ billingStatus: "confirmed", auditId: operation.auditId, websiteId: operation.websiteId, charged, expected: operation.reservedAiTests }) };
  }
  if (operation.auditId && operation.status === "reserved") {
    return { replay: await replayLinkedAudit(prisma, operation, deps) };
  }
  if (operation.providerStartedAt || operation.status !== "reserved") {
    return { replay: customerPayload({ billingStatus: operation.providerStartedAt ? "under_review" : "unconfirmed", auditId: operation.auditId, websiteId: operation.websiteId, expected: operation.reservedAiTests }) };
  }
  return { status: "unstarted", operation };
}

export async function lookupPaidVisibility(prisma, { workspaceId, idempotencyKey, fingerprint }, deps = {}) {
  let key;
  try {
    key = validateVisibilityIdempotencyKey(idempotencyKey);
  } catch {
    return { http: 400, body: { error: "A valid idempotency key is required.", code: "idempotency_key_required" } };
  }
  const operation = await readOwned(prisma, visibilityOperationId(workspaceId, key), workspaceId);
  if (!operation) return { status: "absent" };
  return replayDecision(prisma, operation, fingerprint, deps);
}

async function replayLinkedAudit(prisma, operation, deps) {
  const evidence = trustedVisibilityEvidence(operation);
  if (evidence == null) {
    return customerPayload({
      billingStatus: "unconfirmed",
      auditId: operation.auditId,
      websiteId: operation.websiteId,
      expected: operation.reservedAiTests,
    });
  }
  return finishPaidVisibility(prisma, operation, evidence, deps);
}

function slotFailure(admitted) {
  const error = new Error("capacity_slot");
  error.code = "CAPACITY_SLOT";
  error.status = admitted.status || 402;
  error.body = admitted.body;
  throw error;
}

async function admitPaidVisibility(prisma, {
  workspaceId, operationId, idempotencyKey, fingerprint, aiTests, limit, sourceUrl, domain, now, requirePro,
}, deps = {}) {
  const reserve = deps.reserveVisibilityOperation;
  if (typeof reserve === "function") {
    return reserve(prisma, {
      operationId, workspaceId, aiTests, limit, requestFingerprint: fingerprint,
    });
  }
  try {
    return await prisma.$transaction(async (tx) => {
      const locked = await lockWorkspaceForUpdate(tx, workspaceId);
      if (!locked) {
        const error = new Error("workspace_not_found");
        error.code = "WORKSPACE_NOT_FOUND";
        throw error;
      }
      const { entitlements } = await readLockedEntitlements(tx, workspaceId, now);
      if (requirePro && !canRunVisibility(entitlements)) return { status: "pro_required" };
      const usageLimit = entitlements?.entitlements?.aiTestsPerMonth;
      const reserved = await reserveLinkedOperation(tx, {
        operationId,
        workspaceId,
        aiTests,
        limit: isUnlimited(usageLimit) ? null : (Number.isSafeInteger(Number(usageLimit)) ? Number(usageLimit) : limit),
        now,
        purpose: "visibility",
        requestFingerprint: fingerprint,
      });
      if (reserved.status !== "reserved" || reserved.created === false) return reserved;
      const admitted = await admitCapacityReservation(tx, {
        workspaceId,
        purpose: "visibility",
        idempotencyKey,
        requestFingerprint: fingerprint,
        sourceUrl,
        domain,
        visibilityOperationId: operationId,
        now,
      });
      if (!admitted.ok) {
        if (admitted.status === 402) slotFailure(admitted);
        const error = new Error(admitted.body?.error || "capacity_failed");
        error.code = admitted.status === 409 ? "IDEMPOTENCY_CONFLICT" : "CAPACITY_FAILED";
        error.status = admitted.status;
        error.body = admitted.body;
        throw error;
      }
      return reserved;
    });
  } catch (error) {
    const target = JSON.stringify(error?.meta?.target || "");
    if (error?.code === "P2002" && (target.includes("workspaceId") || target.includes("unresolved"))) {
      return { status: "workspace_busy" };
    }
    throw error;
  }
}

export async function beginPaidVisibility(prisma, {
  workspaceId, idempotencyKey, fingerprint, aiTests, requirePro, limit = null, sourceUrl = null, domain = null, now = new Date(),
}, deps = {}) {
  let key;
  try {
    key = validateVisibilityIdempotencyKey(idempotencyKey);
  } catch {
    return { http: 400, body: { error: "A valid idempotency key is required.", code: "idempotency_key_required" } };
  }
  const operationId = visibilityOperationId(workspaceId, key);
  await recoverAbandonedTechnicalCapacity(prisma, { workspaceId, now });
  const { recoverAbandonedVisibilityCapacity } = await import("./visibility-capacity-recovery.js");
  await recoverAbandonedVisibilityCapacity(prisma, { workspaceId, now });
  let reserved;
  try {
    reserved = await admitPaidVisibility(prisma, {
      workspaceId, operationId, idempotencyKey: key, fingerprint, aiTests, requirePro, limit, sourceUrl, domain, now,
    }, deps);
  } catch (error) {
    if (error.code === "CAPACITY_SLOT") {
      return { http: error.status || 402, body: error.body };
    }
    return { http: 503, body: { error: "Visibility check is temporarily unavailable.", code: "billing_unconfirmed", billingStatus: "unconfirmed" } };
  }
  if (reserved.status === "pro_required") return { http: 402, body: VISIBILITY_PRO_REQUIRED };
  if (reserved.status === "insufficient_allowance") {
    return { http: 402, body: { error: "Insufficient AI test allowance.", code: "ENTITLEMENT_REQUIRED", billingStatus: "not_reserved" } };
  }
  if (reserved.status === "workspace_busy") {
    return { http: 409, body: { error: "Another visibility check is already open for this workspace.", code: "visibility_in_progress", billingStatus: "running" } };
  }
  if (reserved.status === "conflict") {
    return { http: 409, body: { error: "This idempotency key does not match the stored request.", code: "idempotency_conflict", billingStatus: "unconfirmed" } };
  }
  const operation = await readOwned(prisma, operationId, workspaceId);
  if (!operation) {
    return { http: 503, body: { error: "Visibility check is temporarily unavailable.", code: "billing_unconfirmed", billingStatus: "unconfirmed" } };
  }
  const decision = await replayDecision(prisma, operation, fingerprint, deps);
  if (decision.http || decision.replay) return decision;
  const claim = deps.claimVisibilityProviderStart || claimVisibilityProviderStart;
  const started = await claim(prisma, { operationId, workspaceId, requestFingerprint: fingerprint });
  if (started.status === "authorized") return { operation: { ...operation, providerStartedAt: new Date() }, operationId, fingerprint };
  if (started.status === "committed" && started.operation?.auditId) {
    return { replay: customerPayload({ billingStatus: "confirmed", auditId: started.operation.auditId, websiteId: started.operation.websiteId, charged: started.operation.actualAiTests || 0, expected: aiTests }) };
  }
  if (started.status === "settle") {
    return { replay: await replayLinkedAudit(prisma, started.operation, deps) };
  }
  if (started.status === "released") return { replay: customerPayload({ billingStatus: "released", expected: aiTests }) };
  if (started.status === "under_review") return { replay: customerPayload({ billingStatus: "under_review", auditId: started.operation?.auditId || null, expected: aiTests }) };
  return { replay: customerPayload({ billingStatus: "unconfirmed", expected: aiTests }) };
}

export async function releaseUnstartedVisibility(prisma, operation, deps = {}) {
  if (!operation || operation.providerStartedAt) return { status: "under_review" };
  const release = deps.releaseVisibilityOperation || releaseVisibilityOperation;
  try {
    return await release(prisma, { operationId: operation.id, workspaceId: operation.workspaceId });
  } catch {
    return { status: "unconfirmed" };
  }
}

export async function finishPaidVisibility(prisma, operation, actualAiTests, deps = {}) {
  const settle = deps.settleVisibilityOperation || settleVisibilityOperation;
  if (!Number.isSafeInteger(actualAiTests) || actualAiTests < 0) {
    return customerPayload({ billingStatus: "unconfirmed", auditId: operation?.auditId, websiteId: operation?.websiteId, expected: operation?.reservedAiTests });
  }
  try {
    const result = await settle(prisma, {
      operationId: operation.id,
      workspaceId: operation.workspaceId,
      actualAiTests,
    });
    if (result.status === "committed" || result.status === "already_committed") {
      return customerPayload({
        billingStatus: "confirmed",
        auditId: operation.auditId,
        websiteId: operation.websiteId,
        charged: result.status === "already_committed" ? operation.actualAiTests || actualAiTests : actualAiTests,
        expected: operation.reservedAiTests,
      });
    }
    if (result.status === "monitoring_owned" || result.status === "amount_conflict" || result.status === "invalid_amount") {
      return customerPayload({ billingStatus: "under_review", auditId: operation.auditId, websiteId: operation.websiteId, expected: operation.reservedAiTests });
    }
  } catch (error) {
    if (error?.settlement === "ambiguous") {
      return customerPayload({ billingStatus: "unconfirmed", auditId: operation.auditId, websiteId: operation.websiteId, expected: operation.reservedAiTests });
    }
  }
  return customerPayload({ billingStatus: "unconfirmed", auditId: operation.auditId, websiteId: operation.websiteId, expected: operation.reservedAiTests });
}
