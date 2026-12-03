import { createHash, timingSafeEqual } from "node:crypto";
import { getPrisma } from "../../../../../lib/db/prisma.js";
import { cleanupRateLimitBuckets } from "../../../../../lib/api/rate-limit-cleanup.js";
import { processDueMonitoring } from "../../../../../lib/monitoring/run.js";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * POST /api/internal/monitoring/run
 * Authenticated scheduler entry. Vercel Cron sends GET, so it must not be
 * registered there. An external scheduler POSTs Authorization: Bearer
 * CRON_SECRET. Proposed cadence, not active: every 15 minutes.
 */
const SKIPPED = new Set([
  "skipped",
  "skipped_entitlement",
  "skipped_usage",
  "skipped_idempotent",
  "already_running",
]);

function notConfigured() {
  return Response.json({ error: "Monitoring cron is not configured." }, { status: 503 });
}

function unauthorized() {
  return Response.json({ error: "Unauthorized." }, { status: 401 });
}

function methodNotAllowed() {
  return Response.json(
    { error: "Method not allowed." },
    { status: 405, headers: { Allow: "POST" } }
  );
}

function digest(value) {
  return createHash("sha256").update(String(value), "utf8").digest();
}

function bearerMatches(request, secret) {
  const header = request.headers.get("authorization");
  if (!header) return false;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match?.[1]) return false;
  return timingSafeEqual(digest(match[1]), digest(secret));
}

function redact(value) {
  return String(value || "")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted]")
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted]")
    .replace(/https?:\/\/\S+/gi, "[redacted]")
    .slice(0, 300);
}

function summarize(outcome) {
  const results = Array.isArray(outcome?.results) ? outcome.results : [];
  let completed = 0;
  let skipped = 0;
  let failed = 0;
  for (const row of results) {
    const status = String(row?.status || "");
    if (status === "completed") completed += 1;
    else if (SKIPPED.has(status)) skipped += 1;
    else failed += 1;
    if (status !== "completed") {
      console.error("monitoring cron item:", status || "unknown", redact(row?.reason));
    }
  }
  return {
    ok: true,
    processed: Number.isInteger(outcome?.processed) ? outcome.processed : results.length,
    completed,
    skipped,
    failed,
  };
}

export function GET() {
  return methodNotAllowed();
}

export function HEAD() {
  return methodNotAllowed();
}

export function PUT() {
  return methodNotAllowed();
}

export function PATCH() {
  return methodNotAllowed();
}

export function DELETE() {
  return methodNotAllowed();
}

export function OPTIONS() {
  return methodNotAllowed();
}

export const monitoringCronDeps = {
  getPrisma,
  processDueMonitoring,
  cleanupRateLimitBuckets,
};

export async function POST(request) {
  const secret = String(process.env.CRON_SECRET || "").trim();
  if (!secret) return notConfigured();
  if (!bearerMatches(request, secret)) return unauthorized();

  const prisma = monitoringCronDeps.getPrisma();
  if (!prisma) return notConfigured();

  try {
    const outcome = await monitoringCronDeps.processDueMonitoring(prisma, { limit: 1 });
    let rateLimitCleanup;
    try {
      rateLimitCleanup = await monitoringCronDeps.cleanupRateLimitBuckets(prisma);
    } catch (error) {
      console.error("rate limit cleanup failed");
      return Response.json({ error: "Rate limit cleanup failed." }, { status: 500 });
    }
    return Response.json({ ...summarize(outcome), rateLimitCleanup });
  } catch (error) {
    console.error("monitoring cron failed:", redact(error?.message || "error"));
    return Response.json({ error: "Monitoring run failed." }, { status: 500 });
  }
}
