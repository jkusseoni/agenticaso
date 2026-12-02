import { createHash, randomBytes } from "node:crypto";
import { allocateOwnedWebsite } from "../db/ownership.js";
import { utcTimestamp } from "../db/utc-timestamp.js";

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
    websiteId: row.websiteId,
    scannerVersion: row.scannerVersion,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.status !== "completed") return report;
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

async function websiteForReport(tx, { workspaceId, domain, sourceUrl, websiteLimit, planId }) {
  const allocated = await allocateOwnedWebsite(tx, {
    dbIsTransaction: true,
    workspaceId,
    domain,
    url: sourceUrl,
    entitlements: { planId, entitlements: { websites: websiteLimit } },
  });
  if (!allocated.ok) {
    return { ok: false, slot: { response: Response.json(allocated.body, { status: allocated.status || 402 }) } };
  }
  return { ok: true, websiteId: allocated.website.id };
}

export async function claimTechnicalReport(db, {
  workspaceId, sourceUrl, domain, idempotencyKey, websiteLimit, planId = "free", now = new Date(),
}) {
  const fingerprint = technicalFingerprint(sourceUrl);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
    const current = await loadReport(tx, workspaceId, idempotencyKey);
    if (current) {
      const decision = decisionForExisting(current, sourceUrl, fingerprint, now);
      if (decision.decision !== "reclaim") return decision;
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
      return { decision: "claimed", id: rows[0].id, websiteId: rows[0].websiteId, fence: rows[0].executionFence };
    }
    const website = await websiteForReport(tx, { workspaceId, domain, sourceUrl, websiteLimit, planId });
    if (!website.ok) return { decision: "slot", slot: website.slot };
    const id = newId("tr");
    const fence = randomBytes(16).toString("hex");
    await tx.$queryRaw`
      INSERT INTO "TechnicalReport" (
        "id", "workspaceId", "websiteId", "sourceUrl", "scannerVersion", "idempotencyKey",
        "requestFingerprint", "status", "executionFence", "leaseExpiresAt", "attemptCount",
        "createdAt", "updatedAt"
      ) VALUES (
        ${id}, ${workspaceId}, ${website.websiteId}, ${sourceUrl}, ${TECHNICAL_SCANNER_VERSION},
        ${idempotencyKey}, ${fingerprint}, 'pending', ${fence},
        ${utcTimestamp(leaseEnd(now))}::timestamp(3), 1,
        ${utcTimestamp(now)}::timestamp(3), ${utcTimestamp(now)}::timestamp(3)
      )
      RETURNING "id"
    `;
    return { decision: "claimed", id, websiteId: website.websiteId, fence };
  });
}

export async function completeTechnicalReport(db, { id, workspaceId, fence, result, now = new Date() }) {
  const rows = await db.$queryRaw`
    UPDATE "TechnicalReport"
    SET "status" = 'completed',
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
    WHERE "id" = ${id} AND "workspaceId" = ${workspaceId} AND "executionFence" = ${fence} AND "status" = 'pending'
    RETURNING "id", "workspaceId", "websiteId", "sourceUrl", "scannedAt",
              "overallScore", "foundScore", "understoodScore", "recommendedScore", "boughtScore",
              "findings", "evidence", "issues", "verdict", "scanScope", "scannerVersion",
              "status", "createdAt", "updatedAt"
  `;
  return rows[0] || null;
}

export async function failTechnicalReport(db, { id, workspaceId, fence, now = new Date() }) {
  await db.$queryRaw`
    UPDATE "TechnicalReport"
    SET "status" = 'failed',
        "executionFence" = NULL,
        "leaseExpiresAt" = NULL,
        "updatedAt" = ${utcTimestamp(now)}::timestamp(3)
    WHERE "id" = ${id} AND "workspaceId" = ${workspaceId} AND "executionFence" = ${fence} AND "status" = 'pending'
    RETURNING "id"
  `;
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
