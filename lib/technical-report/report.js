import { createHash, randomBytes } from "node:crypto";
import { getOrCreateWebsite } from "../db/ownership.js";
import { utcTimestamp } from "../db/utc-timestamp.js";
import {
  admitCapacityReservation,
  CUSTOMER_CAPACITY_RECOVERY_TAKE,
  loadTechnicalCapacityReservation,
  lockWorkspaceForUpdate,
  materializeCapacityReservation,
  releaseCapacityReservation,
} from "../db/website-capacity.js";

export const TECHNICAL_SCANNER_VERSION = "homepage-technical-1";
export const TECHNICAL_REPORT_LEASE_MS = 90 * 1000;
export const TECHNICAL_REPORT_MAX_ATTEMPTS = 3;
export const TECHNICAL_REPORT_KEY = /^[A-Za-z0-9_-]{16,80}$/;
export const TECHNICAL_REPORT_PER_HOUR = 15;
export const TECHNICAL_REPORT_ACTION = "technical_report_user";

const PILLARS = [
  ["discover", "foundScore"],
  ["understand", "understoodScore"],
  ["recommend", "recommendedScore"],
  ["transact", "boughtScore"],
];

export function technicalReportKey(value) {
  return typeof value === "string" && TECHNICAL_REPORT_KEY.test(value) ? value : null;
}

export function technicalFingerprint(sourceUrl) {
  return createHash("sha256").update(String(sourceUrl)).digest("hex");
}

function score(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) return null;
  return value;
}

function plainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function technicalResult(scan) {
  const findings = Array.isArray(scan?.findings) ? scan.findings : null;
  if (!findings || findings.some((item) => !plainObject(item))) return null;
  const scores = {};
  for (const [key, field] of PILLARS) {
    const found = findings.find((item) => item.key === key);
    const value = score(found?.score);
    if (value === null) return null;
    scores[field] = value;
  }
  const overall = score(scan?.total);
  const verdict = typeof scan?.verdict === "string" ? scan.verdict.trim() : "";
  const scanScope = typeof scan?.scanScope === "string" ? scan.scanScope.trim() : "";
  if (overall === null || !verdict || !scanScope || verdict.length > 1000 || scanScope.length > 1000) return null;
  if (!plainObject(scan.evidence) || typeof scan.evidence.scannedUrl !== "string" || !scan.evidence.scannedUrl) return null;
  if (!plainObject(scan.evidence.checks)) return null;
  if (!Array.isArray(scan.issues) || scan.issues.some((item) => !plainObject(item))) return null;
  return {
    ...scores,
    overallScore: overall,
    findings,
    evidence: scan.evidence,
    issues: scan.issues,
    verdict,
    scanScope,
  };
}

export function publicTechnicalReport(row) {
  if (!row) return null;
  const report = {
    id: row.id,
    status: row.status,
    sourceUrl: row.sourceUrl,
    websiteId: row.websiteId ?? null,
    scannerVersion: row.scannerVersion,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.status !== "completed") return report;
  if (!row.websiteId) return report;
  return {
    ...report,
    scannedAt: row.scannedAt,
    overallScore: row.overallScore,
    foundScore: row.foundScore,
    understoodScore: row.understoodScore,
    recommendedScore: row.recommendedScore,
    boughtScore: row.boughtScore,
    findings: row.findings,
    evidence: row.evidence,
    issues: row.issues,
    verdict: row.verdict,
    scanScope: row.scanScope,
  };
}

function newId(prefix) {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

function leaseEnd(now) {
  return new Date(now.getTime() + TECHNICAL_REPORT_LEASE_MS);
}

function failClosed(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function slotFailure(admitted) {
  const error = new Error("capacity_slot");
  error.code = "CAPACITY_SLOT";
  error.status = admitted.status || 402;
  error.body = admitted.body;
  throw error;
}

async function loadReport(tx, workspaceId, idempotencyKey) {
  const rows = await tx.$queryRaw`
    SELECT "id", "workspaceId", "websiteId", "sourceUrl", "scannedAt",
           "overallScore", "foundScore", "understoodScore", "recommendedScore", "boughtScore",
           "findings", "evidence", "issues", "verdict", "scanScope", "scannerVersion",
           "idempotencyKey", "requestFingerprint", "status", "executionFence", "leaseExpiresAt",
           "attemptCount", "createdAt", "updatedAt"
    FROM "TechnicalReport"
    WHERE "workspaceId" = ${workspaceId} AND "idempotencyKey" = ${idempotencyKey}
    FOR UPDATE
  `;
  return rows[0] || null;
}

async function loadReportById(tx, workspaceId, id) {
  const rows = await tx.$queryRaw`
    SELECT "id", "workspaceId", "websiteId", "sourceUrl", "scannedAt",
           "overallScore", "foundScore", "understoodScore", "recommendedScore", "boughtScore",
           "findings", "evidence", "issues", "verdict", "scanScope", "scannerVersion",
           "idempotencyKey", "requestFingerprint", "status", "executionFence", "leaseExpiresAt",
           "attemptCount", "createdAt", "updatedAt"
    FROM "TechnicalReport"
    WHERE "id" = ${id} AND "workspaceId" = ${workspaceId}
    FOR UPDATE
  `;
  return rows[0] || null;
}

function sameRequest(row, sourceUrl, fingerprint) {
  return row.requestFingerprint === fingerprint && row.sourceUrl === sourceUrl;
}

function decisionForExisting(row, sourceUrl, fingerprint, now) {
  if (!sameRequest(row, sourceUrl, fingerprint)) return { decision: "conflict" };
  if (row.status === "completed") return { decision: "replay", report: row };
  const lease = row.leaseExpiresAt ? new Date(row.leaseExpiresAt) : null;
  if (row.status === "pending" && lease && lease.getTime() > now.getTime()) {
    return { decision: "pending", report: row };
  }
  if (Number(row.attemptCount) >= TECHNICAL_REPORT_MAX_ATTEMPTS) return { decision: "exhausted", report: row };
  return { decision: "reclaim", report: row };
}

async function admitTechnicalCapacity(tx, {
  workspaceId, sourceUrl, domain, idempotencyKey, fingerprint, technicalReportId, now,
}) {
  const admitted = await admitCapacityReservation(tx, {
    workspaceId,
    purpose: "technical",
    idempotencyKey,
    requestFingerprint: fingerprint,
    sourceUrl,
    domain,
    technicalReportId,
    now,
    leaseExpiresAt: leaseEnd(now),
  });
  if (admitted.ok) return admitted;
  if (admitted.status === 402) slotFailure(admitted);
  if (admitted.status === 409) failClosed("IDEMPOTENCY_CONFLICT", "identity_conflict");
  failClosed("CAPACITY_FAILED", "capacity_failed");
}

async function rotateClaimFence(tx, { current, workspaceId, fingerprint, now }) {
  const fence = randomBytes(16).toString("hex");
  const rows = await tx.$queryRaw`
    UPDATE "TechnicalReport"
    SET "status" = 'pending',
        "executionFence" = ${fence},
        "leaseExpiresAt" = ${utcTimestamp(leaseEnd(now))}::timestamp(3),
        "attemptCount" = "attemptCount" + 1,
        "updatedAt" = ${utcTimestamp(now)}::timestamp(3)
    WHERE "id" = ${current.id}
      AND "workspaceId" = ${workspaceId}
      AND "requestFingerprint" = ${fingerprint}
      AND "attemptCount" < ${TECHNICAL_REPORT_MAX_ATTEMPTS}
      AND ("status" = 'failed' OR ("status" = 'pending' AND "leaseExpiresAt" <= ${utcTimestamp(now)}::timestamp(3)))
    RETURNING "id", "websiteId", "executionFence"
  `;
  if (!rows[0]) return { decision: "pending", report: current };
  return {
    decision: "claimed",
    id: rows[0].id,
    websiteId: rows[0].websiteId ?? null,
    fence: rows[0].executionFence,
  };
}

async function failLinkedReservation(tx, { id, workspaceId, requestFingerprint, now }) {
  const reservation = await loadTechnicalCapacityReservation(tx, workspaceId, id);
  if (!reservation) return null;
  const released = await releaseCapacityReservation(tx, {
    workspaceId,
    technicalReportId: id,
    requestFingerprint,
    now,
  });
  if (!released) failClosed("CAPACITY_RELEASE_FAILED", "capacity_release_failed");
  return released;
}

async function markFailedAndRelease(tx, { id, workspaceId, fence, requestFingerprint, now }) {
  const failed = await tx.$queryRaw`
    UPDATE "TechnicalReport"
    SET "status" = 'failed',
        "executionFence" = NULL,
        "leaseExpiresAt" = NULL,
        "updatedAt" = ${utcTimestamp(now)}::timestamp(3)
    WHERE "id" = ${id}
      AND "workspaceId" = ${workspaceId}
      AND "executionFence" = ${fence}
      AND "status" = 'pending'
    RETURNING "id", "requestFingerprint"
  `;
  if (!failed[0]) return null;
  await failLinkedReservation(tx, {
    id: failed[0].id,
    workspaceId,
    requestFingerprint: requestFingerprint || failed[0].requestFingerprint,
    now,
  });
  return failed[0];
}

export async function claimTechnicalReport(db, {
  workspaceId, sourceUrl, domain, idempotencyKey, now = new Date(),
}) {
  const { recoverAbandonedVisibilityCapacity } = await import("../billing/visibility-capacity-recovery.js");
  await recoverAbandonedVisibilityCapacity(db, { workspaceId, now, take: CUSTOMER_CAPACITY_RECOVERY_TAKE });
  await recoverAbandonedTechnicalCapacity(db, { workspaceId, now });
  const fingerprint = technicalFingerprint(sourceUrl);
  try {
    return await db.$transaction(async (tx) => {
      const locked = await lockWorkspaceForUpdate(tx, workspaceId);
      if (!locked) failClosed("WORKSPACE_NOT_FOUND", "Workspace not found.");
      const current = await loadReport(tx, workspaceId, idempotencyKey);
      if (current) {
        const decision = decisionForExisting(current, sourceUrl, fingerprint, now);
        if (decision.decision === "exhausted") {
          if (current.status === "pending") {
            await markFailedAndRelease(tx, {
              id: current.id,
              workspaceId,
              fence: current.executionFence,
              requestFingerprint: current.requestFingerprint,
              now,
            });
          }
          return decision;
        }
        if (decision.decision !== "reclaim") return decision;
        const reservation = await loadTechnicalCapacityReservation(tx, workspaceId, current.id);
        if (reservation || !current.websiteId) {
          await admitTechnicalCapacity(tx, {
            workspaceId,
            sourceUrl,
            domain,
            idempotencyKey,
            fingerprint,
            technicalReportId: current.id,
            now,
          });
        }
        return rotateClaimFence(tx, { current, workspaceId, fingerprint, now });
      }
      const id = newId("tr");
      const fence = randomBytes(16).toString("hex");
      await tx.$queryRaw`
        INSERT INTO "TechnicalReport" (
          "id", "workspaceId", "websiteId", "sourceUrl", "scannerVersion", "idempotencyKey",
          "requestFingerprint", "status", "executionFence", "leaseExpiresAt", "attemptCount",
          "createdAt", "updatedAt"
        ) VALUES (
          ${id}, ${workspaceId}, ${null}, ${sourceUrl}, ${TECHNICAL_SCANNER_VERSION},
          ${idempotencyKey}, ${fingerprint}, 'pending', ${fence},
          ${utcTimestamp(leaseEnd(now))}::timestamp(3), 1,
          ${utcTimestamp(now)}::timestamp(3), ${utcTimestamp(now)}::timestamp(3)
        )
        RETURNING "id"
      `;
      await admitTechnicalCapacity(tx, {
        workspaceId,
        sourceUrl,
        domain,
        idempotencyKey,
        fingerprint,
        technicalReportId: id,
        now,
      });
      return { decision: "claimed", id, websiteId: null, fence };
    });
  } catch (error) {
    if (error.code === "CAPACITY_SLOT") {
      return { decision: "slot", slot: { response: Response.json(error.body, { status: error.status || 402 }) } };
    }
    if (error.code === "IDEMPOTENCY_CONFLICT") return { decision: "conflict" };
    throw error;
  }
}

function leaseIsLive(row, now) {
  const lease = row?.leaseExpiresAt ? new Date(row.leaseExpiresAt) : null;
  return Boolean(lease && Number.isFinite(lease.getTime()) && lease.getTime() > now.getTime());
}

export async function completeTechnicalReport(db, { id, workspaceId, fence, result, now = new Date() }) {
  try {
    return await db.$transaction(async (tx) => {
      const locked = await lockWorkspaceForUpdate(tx, workspaceId);
      if (!locked) return null;
      const report = await loadReportById(tx, workspaceId, id);
      if (!report || report.executionFence !== fence || report.status !== "pending" || !leaseIsLive(report, now)) {
        return null;
      }
      const reservation = await loadTechnicalCapacityReservation(tx, workspaceId, report.id);
      let websiteId = report.websiteId || null;
      if (reservation) {
        const domain = reservation.domain;
        if (reservation.status !== "reserved"
            || reservation.requestFingerprint !== report.requestFingerprint
            || reservation.idempotencyKey !== report.idempotencyKey
            || reservation.workspaceId !== workspaceId) {
          failClosed("CAPACITY_IDENTITY_INVALID", "reservation_identity_mismatch");
        }
        const website = await getOrCreateWebsite(tx, {
          workspaceId,
          domain,
          url: report.sourceUrl,
        });
        websiteId = website.id;
      } else if (!websiteId) {
        failClosed("CAPACITY_PARENT_INVALID", "historical_report_missing_website");
      }
      const rows = await tx.$queryRaw`
        UPDATE "TechnicalReport"
        SET "status" = 'completed',
            "websiteId" = ${websiteId},
            "scannedAt" = ${utcTimestamp(now)}::timestamp(3),
            "overallScore" = ${result.overallScore},
            "foundScore" = ${result.foundScore},
            "understoodScore" = ${result.understoodScore},
            "recommendedScore" = ${result.recommendedScore},
            "boughtScore" = ${result.boughtScore},
            "findings" = ${JSON.stringify(result.findings)}::jsonb,
            "evidence" = ${JSON.stringify(result.evidence)}::jsonb,
            "issues" = ${JSON.stringify(result.issues)}::jsonb,
            "verdict" = ${result.verdict},
            "scanScope" = ${result.scanScope},
            "executionFence" = NULL,
            "leaseExpiresAt" = NULL,
            "updatedAt" = ${utcTimestamp(now)}::timestamp(3)
        WHERE "id" = ${id}
          AND "workspaceId" = ${workspaceId}
          AND "executionFence" = ${fence}
          AND "status" = 'pending'
          AND "leaseExpiresAt" > ${utcTimestamp(now)}::timestamp(3)
          AND ("websiteId" IS NULL OR "websiteId" = ${websiteId})
        RETURNING "id", "workspaceId", "websiteId", "sourceUrl", "scannedAt",
                  "overallScore", "foundScore", "understoodScore", "recommendedScore", "boughtScore",
                  "findings", "evidence", "issues", "verdict", "scanScope", "scannerVersion",
                  "status", "createdAt", "updatedAt"
      `;
      if (!rows[0]) failClosed("STALE_FENCE", "stale_fence");
      if (reservation) {
        const materialized = await materializeCapacityReservation(tx, {
          workspaceId,
          technicalReportId: report.id,
          websiteId,
          requestFingerprint: report.requestFingerprint,
          domain: reservation.domain,
          now,
        });
        if (!materialized) failClosed("CAPACITY_MATERIALIZE_FAILED", "capacity_materialize_failed");
      }
      return rows[0];
    });
  } catch (error) {
    if (error.code === "STALE_FENCE") return null;
    throw error;
  }
}

export async function failTechnicalReport(db, { id, workspaceId, fence, now = new Date() }) {
  return db.$transaction(async (tx) => {
    const locked = await lockWorkspaceForUpdate(tx, workspaceId);
    if (!locked) return null;
    return markFailedAndRelease(tx, { id, workspaceId, fence, now });
  });
}

export async function listExpiredPendingTechnicalReports(db, { now = new Date(), take = 100 } = {}) {
  if (!Number.isSafeInteger(take) || take < 1 || take > 500) {
    throw new TypeError("Invalid expired technical report inspection request");
  }
  return db.$queryRaw`
    SELECT "id", "workspaceId", "idempotencyKey", "requestFingerprint", "status",
           "executionFence", "leaseExpiresAt", "attemptCount", "websiteId"
    FROM "TechnicalReport"
    WHERE "status" = 'pending'
      AND "leaseExpiresAt" IS NOT NULL
      AND "leaseExpiresAt" <= ${utcTimestamp(now)}::timestamp(3)
    ORDER BY "leaseExpiresAt" ASC, "id" ASC
    LIMIT ${take}
  `;
}

/**
 * Bounded, workspace-scoped expired pending reports. Customer admission
 * recovers these before a new-domain 402. GET handlers must not call this
 * for mutation; recovery is POST-only via claimTechnicalReport.
 */
export async function listExpiredPendingTechnicalReportsForWorkspace(db, {
  workspaceId, now = new Date(), take = CUSTOMER_CAPACITY_RECOVERY_TAKE,
} = {}) {
  if (typeof workspaceId !== "string" || !workspaceId
      || !Number.isSafeInteger(take) || take < 1 || take > CUSTOMER_CAPACITY_RECOVERY_TAKE) {
    throw new TypeError("Invalid workspace technical recovery inspection request");
  }
  return db.$queryRaw`
    SELECT "id", "workspaceId", "idempotencyKey", "requestFingerprint", "status",
           "executionFence", "leaseExpiresAt", "attemptCount", "websiteId"
    FROM "TechnicalReport"
    WHERE "workspaceId" = ${workspaceId}
      AND "status" = 'pending'
      AND "leaseExpiresAt" IS NOT NULL
      AND "leaseExpiresAt" <= ${utcTimestamp(now)}::timestamp(3)
    ORDER BY "leaseExpiresAt" ASC, "id" ASC
    LIMIT ${take}
  `;
}

/**
 * Recover one expired pending technical report under Workspace lock.
 * Uses the current execution fence from the locked row so a stale worker
 * cannot release a reservation that another claim already reclaimed.
 * Does not increment attemptCount or rewrite historical completed rows.
 */
/**
 * Recover expired pending technical reports for one authenticated workspace.
 * Commits independently of a later admission transaction so a 402 cannot
 * roll recovery back. Missing reservation on a new pending row (no websiteId)
 * fail-closes. Historical pending rows with a Website recover without
 * deleting that Website.
 */
export async function recoverAbandonedTechnicalCapacity(db, {
  workspaceId, now = new Date(), take = CUSTOMER_CAPACITY_RECOVERY_TAKE,
} = {}) {
  if (!db || typeof workspaceId !== "string" || !workspaceId) return [];
  let rows = [];
  try {
    rows = await listExpiredPendingTechnicalReportsForWorkspace(db, { workspaceId, now, take });
  } catch {
    return [];
  }
  const recovered = [];
  for (const row of rows) {
    try {
      recovered.push(await recoverExpiredTechnicalReport(db, { id: row.id, workspaceId, now }));
    } catch {
      /* bounded best-effort; admission still fail-closes on occupancy */
    }
  }
  return recovered;
}

export async function recoverExpiredTechnicalReport(db, { id, workspaceId, now = new Date() }) {
  if (typeof id !== "string" || !id || typeof workspaceId !== "string" || !workspaceId) {
    throw new TypeError("Invalid technical report recovery request");
  }
  return db.$transaction(async (tx) => {
    const locked = await lockWorkspaceForUpdate(tx, workspaceId);
    if (!locked) return { status: "not_found" };
    const report = await loadReportById(tx, workspaceId, id);
    if (!report) return { status: "not_found" };
    if (report.status === "completed") return { status: "completed" };
    if (report.status === "failed") return { status: "already_failed" };
    if (report.status !== "pending") return { status: "unknown" };
    if (leaseIsLive(report, now)) return { status: "pending" };

    const reservation = await loadTechnicalCapacityReservation(tx, workspaceId, report.id);
    if (!reservation && !report.websiteId) {
      return { status: "missing_reservation" };
    }
    if (!report.executionFence) return { status: "unconfirmed" };

    const failed = await markFailedAndRelease(tx, {
      id: report.id,
      workspaceId,
      fence: report.executionFence,
      requestFingerprint: report.requestFingerprint,
      now,
    });
    if (!failed) return { status: "stale_fence" };
    return {
      status: "released",
      id: report.id,
      attemptCount: Number(report.attemptCount),
      capacity: reservation ? "released" : "historical",
    };
  });
}

export async function readTechnicalReport(db, { workspaceId, idempotencyKey = null, id = null }) {
  const rows = id
    ? await db.$queryRaw`
        SELECT "id", "workspaceId", "websiteId", "sourceUrl", "scannedAt",
               "overallScore", "foundScore", "understoodScore", "recommendedScore", "boughtScore",
               "findings", "evidence", "issues", "verdict", "scanScope", "scannerVersion",
               "requestFingerprint", "status", "leaseExpiresAt", "attemptCount", "createdAt", "updatedAt"
        FROM "TechnicalReport"
        WHERE "id" = ${id} AND "workspaceId" = ${workspaceId}
      `
    : await db.$queryRaw`
        SELECT "id", "workspaceId", "websiteId", "sourceUrl", "scannedAt",
               "overallScore", "foundScore", "understoodScore", "recommendedScore", "boughtScore",
               "findings", "evidence", "issues", "verdict", "scanScope", "scannerVersion",
               "requestFingerprint", "status", "leaseExpiresAt", "attemptCount", "createdAt", "updatedAt"
        FROM "TechnicalReport"
        WHERE "workspaceId" = ${workspaceId} AND "idempotencyKey" = ${idempotencyKey}
      `;
  return rows[0] || null;
}

export async function listTechnicalReports(db, { workspaceId, limit, offset }) {
  return db.$queryRaw`
    SELECT "id", "websiteId", "sourceUrl", "scannedAt", "overallScore", "status",
           "scannerVersion", "createdAt"
    FROM "TechnicalReport"
    WHERE "workspaceId" = ${workspaceId}
    ORDER BY "createdAt" DESC, "id" DESC
    LIMIT ${limit} OFFSET ${offset}
  `;
}
