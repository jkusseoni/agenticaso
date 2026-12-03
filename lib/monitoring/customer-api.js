import { checkLimit, upgradePayload } from "../billing/entitlements.js";
import { MONITORING_ACTION, MONITORING_PER_HOUR, consumeHashedRateLimit } from "../api/request-rate-limit.js";
import { isValidFrequency } from "./thresholds.js";
import { computeNextRunAt } from "./schedule.js";
import { validateAttemptKey } from "./execution.js";
import { executeMonitoringRun } from "./run.js";
import { customerAttemptStatus, customerMonitoringSummary } from "./customer-status.js";

const MAX_BODY_BYTES = 4096;
const SAFE_TEXT = /^[A-Za-z0-9_ .:–-]{1,180}$/;

export function monitoringPublicView(row, summary = null) {
  if (!row) return null;
  const blocked = summary?.blocked === true;
  return {
    id: row.id,
    websiteId: row.websiteId,
    frequency: row.frequency,
    active: row.active === true,
    nextRunAt: row.nextRunAt || null,
    lastRunAt: row.lastRunAt || null,
    lastStatus: blocked ? summary.state : safeText(row.lastStatus),
    lastError: blocked ? null : safeText(row.lastError),
    summary,
  };
}

async function summaryFor(db, row) {
  const execution = row.currentExecution || (row.currentExecutionId && db.monitoringExecution?.findUnique
    ? await db.monitoringExecution.findUnique({
      where: { id: row.currentExecutionId },
      include: { usageOperation: { select: { status: true, purpose: true } } },
    })
    : null);
  const reviewCount = execution?.id && db.monitoringRecoveryReview?.count
    ? await db.monitoringRecoveryReview.count({ where: { executionId: execution.id, workspaceId: execution.workspaceId } })
    : (db.monitoringRecoveryReview?.count && row.lastStatus === "reconciliation_required"
      ? await db.monitoringRecoveryReview.count({ where: { monitoringId: row.id, workspaceId: row.website?.workspaceId || row.workspaceId, action: "escalate_unproven_hold" } })
      : 0);
  return customerMonitoringSummary({
    lastStatus: row.lastStatus,
    execution,
    operation: execution?.usageOperation || null,
    reviewCount,
  });
}

function safeText(value) {
  const text = String(value || "");
  return SAFE_TEXT.test(text) ? text : null;
}

function json(body, status) {
  return Response.json(body, { status });
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { error: json({ error: "Invalid request." }, 413) };
  if (!text) return { body: {} };
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) return { error: json({ error: "Invalid request." }, 400) };
    return { body };
  } catch {
    return { error: json({ error: "Invalid request." }, 400) };
  }
}

function entitlementDenied(entitlements) {
  const payload = upgradePayload({
    planId: entitlements?.planId,
    feature: "monitoring",
    message: "Monitoring requires Pro. Upgrade to unlock weekly monitoring.",
  });
  return json({ error: payload.message, ...payload }, 402);
}

async function limit(db, userId) {
  const decision = await consumeHashedRateLimit(db, {
    identity: `${userId}:monitoring`,
    action: MONITORING_ACTION,
    limit: MONITORING_PER_HOUR,
  });
  if (!decision.ok) {
    return json(
      { error: decision.unavailable ? "Monitoring is temporarily unavailable." : "Rate limit hit — try later." },
      decision.unavailable ? 503 : 429
    );
  }
  return null;
}

async function ownedMonitoring(db, { monitoringId, clerkUserId }) {
  return db.monitoring.findFirst({
    where: { id: monitoringId, website: { workspace: { clerkUserId } } },
    include: { website: { include: { workspace: { include: { subscription: true } } } } },
  });
}

export async function listMonitorings(db, clerkUserId) {
  const rows = await db.monitoring.findMany({
    where: { website: { workspace: { clerkUserId } } },
    orderBy: { createdAt: "asc" },
  });
  const monitorings = [];
  for (const row of rows) monitorings.push(monitoringPublicView(row, await summaryFor(db, row)));
  return json({ monitorings }, 200);
}

export async function getMonitoring(db, { monitoringId, clerkUserId, attemptKey = null }) {
  const monitoring = await ownedMonitoring(db, { monitoringId, clerkUserId });
  if (!monitoring) return json({ error: "Monitoring not found." }, 404);
  const summary = await summaryFor(db, monitoring);
  const body = { monitoring: monitoringPublicView(monitoring, summary) };
  if (attemptKey != null) {
    body.attempt = await customerAttemptStatus(db, {
      monitoring: { ...monitoring, workspaceId: monitoring.website?.workspaceId },
      attemptKey,
    });
  }
  return json(body, 200);
}

export async function createMonitoring(db, { clerkUserId, entitlements, body }) {
  const websiteId = typeof body.websiteId === "string" ? body.websiteId : "";
  const frequency = String(body.frequency || "").toLowerCase();
  if (!websiteId || !isValidFrequency(frequency)) return json({ error: "Invalid request." }, 400);
  if (!entitlements?.isPaid || !entitlements.entitlements?.monitoring) return entitlementDenied(entitlements);
  const website = await db.website.findFirst({
    where: { id: websiteId, workspace: { clerkUserId } },
    include: { monitorings: true, workspace: true },
  });
  if (!website) return json({ error: "Monitoring not found." }, 404);
  if (website.monitorings?.[0]) return json({ monitoring: monitoringPublicView(website.monitorings[0]) }, 200);
  const used = await db.monitoring.count({ where: { website: { workspaceId: website.workspaceId } } });
  const gate = checkLimit(entitlements.entitlements.monitoring, used, "monitoring");
  if (!gate.ok) {
    const payload = upgradePayload({
      planId: entitlements.planId,
      feature: "monitoring",
      used: gate.used,
      limit: gate.limit,
      message: "Monitoring limit reached. Upgrade to add another website.",
    });
    return json({ error: payload.message, ...payload }, 402);
  }
  const monitoring = await db.monitoring.create({
    data: {
      websiteId,
      frequency,
      active: true,
      nextRunAt: computeNextRunAt(frequency),
    },
  });
  return json({ monitoring: monitoringPublicView(monitoring) }, 201);
}

export async function patchMonitoring(db, { monitoringId, clerkUserId, entitlements, body }) {
  const action = body.action;
  if (!["pause", "resume", "run_now"].includes(action)) return json({ error: "Invalid request." }, 400);
  const monitoring = await ownedMonitoring(db, { monitoringId, clerkUserId });
  if (!monitoring) return json({ error: "Monitoring not found." }, 404);
  if (action === "pause") {
    const updated = await db.monitoring.update({ where: { id: monitoring.id }, data: { active: false } });
    return json({ monitoring: monitoringPublicView(updated) }, 200);
  }
  if (action === "resume") {
    if (!entitlements?.isPaid || !entitlements.entitlements?.monitoring) return entitlementDenied(entitlements);
    const updated = await db.monitoring.update({
      where: { id: monitoring.id },
      data: { active: true, nextRunAt: monitoring.nextRunAt || computeNextRunAt(monitoring.frequency) },
    });
    return json({ monitoring: monitoringPublicView(updated) }, 200);
  }
  if (monitoring.active !== true) return json({ error: "Monitoring is paused." }, 409);
  const attemptKey = validateAttemptKey(body.attemptKey);
  if (!attemptKey) return json({ error: "Invalid request." }, 422);
  const run = await executeMonitoringRun(db, monitoring, { manual: true, attemptKey });
  const current = await db.monitoring.findUnique({ where: { id: monitoring.id } });
  if (run.upgrade) {
    return json({
      error: run.upgrade.message || "Upgrade required.",
      ...run.upgrade,
      monitoring: monitoringPublicView(current || monitoring),
    }, 402);
  }
  return json({
    monitoring: monitoringPublicView(current || monitoring),
    run: {
      ok: run.ok === true,
      status: safeText(run.status),
      reason: safeText(run.reason),
      auditId: safeText(run.auditId),
    },
  }, 200);
}

export function createMonitoringHandlers({ resolveActor, getDb } = {}) {
  if (typeof resolveActor !== "function" || typeof getDb !== "function") {
    throw new TypeError("Monitoring route dependencies required");
  }
  return {
    async GET(request, monitoringId) {
      try {
        const actor = await resolveActor();
        if (!actor?.userId) return json({ error: "Please sign in." }, 401);
        const db = await getDb();
        if (!db) return json({ error: "Monitoring is temporarily unavailable." }, 503);
        const limited = await limit(db, actor.userId);
        if (limited) return limited;
        if (!monitoringId) return await listMonitorings(db, actor.userId);
        const url = request ? new URL(request.url) : null;
        return await getMonitoring(db, {
          monitoringId,
          clerkUserId: actor.userId,
          attemptKey: url?.searchParams.get("attemptKey"),
        });
      } catch {
        console.error("monitoring list failed");
        return json({ error: "Monitoring update failed." }, 500);
      }
    },
    async POST(request) {
      try {
        const actor = await resolveActor();
        if (!actor?.userId) return json({ error: "Please sign in." }, 401);
        const parsed = await readBody(request);
        if (parsed.error) return parsed.error;
        const db = await getDb();
        if (!db) return json({ error: "Monitoring is temporarily unavailable." }, 503);
        const limited = await limit(db, actor.userId);
        if (limited) return limited;
        return await createMonitoring(db, {
          clerkUserId: actor.userId,
          entitlements: actor.entitlements,
          body: parsed.body,
        });
      } catch {
        console.error("monitoring create failed");
        return json({ error: "Monitoring update failed." }, 500);
      }
    },
    async PATCH(request, monitoringId) {
      try {
        const actor = await resolveActor();
        if (!actor?.userId) return json({ error: "Please sign in." }, 401);
        if (typeof monitoringId !== "string" || !monitoringId) return json({ error: "Invalid request." }, 400);
        const parsed = await readBody(request);
        if (parsed.error) return parsed.error;
        const db = await getDb();
        if (!db) return json({ error: "Monitoring is temporarily unavailable." }, 503);
        const limited = await limit(db, actor.userId);
        if (limited) return limited;
        return await patchMonitoring(db, {
          monitoringId,
          clerkUserId: actor.userId,
          entitlements: actor.entitlements,
          body: parsed.body,
        });
      } catch {
        console.error("monitoring patch failed");
        return json({ error: "Monitoring update failed." }, 500);
      }
    },
  };
}
