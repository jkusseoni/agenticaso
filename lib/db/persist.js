import { upsertBuyerQuestions } from "./questions.js";
import { allocateOwnedWebsite, getOrCreateWebsite, getOrCreateWorkspace } from "./ownership.js";
import {
  isHistoricalCapacityAbsence,
  loadVisibilityCapacityReservation,
  lockWorkspaceForUpdate,
  materializeVisibilityCapacityReservation,
  readCapacitySchemaAppliedAt,
} from "./website-capacity.js";

/**
 * RC1 Preview never retains raw answers, even if a shared flag is inherited.
 */
export function shouldStoreRawAnswers() {
  if (process.env.VERCEL_ENV === "preview" && process.env.VERCEL_GIT_COMMIT_REF === "work/rc1-delivery") {
    return false;
  }
  const v = process.env.STORE_RAW_ANSWERS;
  if (v == null || v === "") return true;
  return !["0", "false", "no", "off"].includes(String(v).toLowerCase());
}

/**
 * Persist a completed v2 audit + intelligence payload.
 * Partial provider failures (error field on AiTest) are stored normally.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {object} opts
 * @param {string} opts.clerkUserId
 * @param {string|null} [opts.email]
 * @param {object} opts.v2Payload — response from withIntelligence(...)
 * @param {Date} [opts.startedAt]
 */
export async function persistCompletedAudit(db, {
  clerkUserId, email = null, v2Payload, startedAt, executionLink = null, operationLink = null, allocatedWebsite = null,
}) {
  if (executionLink && operationLink) {
    const error = new Error("operation_link_rejected");
    error.code = "operation_link_rejected";
    throw error;
  }

  if (!v2Payload?.byQuestion || !v2Payload.domain) {
    const err = new Error("Invalid audit payload.");
    err.code = "VALIDATION";
    throw err;
  }

  let linkedExecution = null;
  if (executionLink) {
    const { executionId, fence, workspaceId, monitoringId } = executionLink;
    if (!executionId || !fence || !workspaceId || !monitoringId || typeof db.$queryRaw !== "function") {
      const error = new Error("execution_link_rejected");
      error.code = "execution_link_rejected";
      throw error;
    }
    await db.$queryRaw`SELECT "id" FROM "Monitoring" WHERE "id" = ${monitoringId} FOR UPDATE`;
    await db.$queryRaw`SELECT "id" FROM "MonitoringExecution" WHERE "id" = ${executionId} FOR UPDATE`;
    linkedExecution = await db.monitoringExecution.findUnique({ where: { id: executionId } });
    if (!linkedExecution || linkedExecution.fence !== fence || linkedExecution.workspaceId !== workspaceId ||
        linkedExecution.monitoringId !== monitoringId || linkedExecution.phase !== "provider_started" ||
        linkedExecution.auditId) {
      const error = new Error("execution_link_rejected");
      error.code = "execution_link_rejected";
      throw error;
    }
  }

  const workspace = await getOrCreateWorkspace(db, { clerkUserId, email });
  const domain = String(v2Payload.domain).toLowerCase();
  const url = v2Payload.websiteUrl || `https://${v2Payload.domain}`;
  let reservation = null;
  if (operationLink && typeof db.$queryRaw === "function") {
    await lockWorkspaceForUpdate(db, workspace.id);
    reservation = await loadVisibilityCapacityReservation(db, workspace.id, operationLink.operationId);
  }
  let website;
  if (allocatedWebsite?.id) {
    const rows = typeof db.$queryRaw === "function"
      ? await db.$queryRaw`
          SELECT "id", "workspaceId", "domain", "url", "brandName", "category"
          FROM "Website"
          WHERE "id" = ${allocatedWebsite.id} AND "workspaceId" = ${workspace.id} AND "domain" = ${domain}
        `
      : [];
    website = rows[0] || null;
    if (!website && db.website?.findFirst) {
      website = await db.website.findFirst({ where: { id: allocatedWebsite.id, workspaceId: workspace.id, domain } });
    }
    if (!website || website.workspaceId !== workspace.id || website.domain !== domain) {
      const error = new Error("website_ownership_rejected");
      error.code = "website_ownership_rejected";
      throw error;
    }
  } else if (reservation) {
    // New visibility operations must hold capacity before persist. A held
    // reservation is the only authorized path to insert a Website here.
    if (reservation.status !== "held" || reservation.requestFingerprint !== operationLink.requestFingerprint) {
      const error = new Error("operation_link_rejected");
      error.code = "operation_link_rejected";
      error.transactionOutcome = "rolled_back";
      throw error;
    }
    website = await getOrCreateWebsite(db, {
      workspaceId: workspace.id,
      domain: reservation.domain,
      url,
      brandName: v2Payload.brand || null,
      category: v2Payload.category || null,
    });
  } else if (operationLink) {
    // Missing reservation alone is not proof of historical identity. Compare
    // the parent createdAt to migration 25 finished_at. New operations fail
    // closed here; historical schema-24 persist still allocates a Website.
    const schemaAppliedAt = await readCapacitySchemaAppliedAt(db);
    let createdAt = operationLink.createdAt || null;
    if (!createdAt && db.visibilityUsageOperation?.findUnique) {
      const current = await db.visibilityUsageOperation.findUnique({
        where: { id: operationLink.operationId },
      });
      createdAt = current?.createdAt || null;
    }
    if (!isHistoricalCapacityAbsence({ createdAt, schemaAppliedAt })) {
      const error = new Error("operation_link_rejected");
      error.code = "operation_link_rejected";
      throw error;
    }
    const allocated = await allocateOwnedWebsite(db, {
      dbIsTransaction: true,
      clerkUserId,
      email,
      workspaceId: workspace.id,
      domain,
      url,
      brandName: v2Payload.brand || null,
      category: v2Payload.category || null,
    });
    if (!allocated.ok) {
      const error = new Error("website_slot_rejected");
      error.code = "website_slot_rejected";
      throw error;
    }
    website = allocated.website;
  } else {
    const allocated = await allocateOwnedWebsite(db, {
      dbIsTransaction: true,
      clerkUserId,
      email,
      workspaceId: workspace.id,
      domain,
      url,
      brandName: v2Payload.brand || null,
      category: v2Payload.category || null,
    });
    if (!allocated.ok) {
      const error = new Error("website_slot_rejected");
      error.code = "website_slot_rejected";
      throw error;
    }
    website = allocated.website;
  }
  if (linkedExecution && (website.id !== linkedExecution.websiteId || workspace.id !== linkedExecution.workspaceId)) {
    const error = new Error("execution_link_rejected");
    error.code = "execution_link_rejected";
    throw error;
  }

  const questionTexts = (v2Payload.byQuestion || []).map((q) => q.query).filter(Boolean);
  const questionRows = await upsertBuyerQuestions(db, {
    websiteId: website.id,
    questions: questionTexts,
  });
  const questionByText = new Map(questionRows.map((q) => [q.question, q]));

  const intel = v2Payload.intelligence || {};
  const sov = intel.shareOfVoice || {};
  const providers = intel.providers || {};
  const agentic = intel.agenticScore || {};
  const storeAnswer = shouldStoreRawAnswers();

  const audit = await db.audit.create({
    data: {
      websiteId: website.id,
      status: "completed",
      startedAt: startedAt || new Date(),
      completedAt: new Date(),
      mentionShare: numOrNull(sov.mentionShare),
      recommendationShare: numOrNull(sov.recommendationShare),
      top3Share: numOrNull(sov.top3Share),
      providerMetrics: providers,
      foundScore: numOrNull(agentic.found?.score),
      foundStatus: agentic.found?.status || null,
      understoodScore: numOrNull(agentic.understood?.score),
      understoodStatus: agentic.understood?.status || null,
      recommendedScore: numOrNull(agentic.recommended?.score),
      recommendedStatus: agentic.recommended?.status || null,
      boughtScore: numOrNull(agentic.bought?.score),
      boughtStatus: agentic.bought?.status || null,
      overallScore: numOrNull(agentic.overall?.score),
      overallStatus: agentic.overall?.status || null,
      intelligenceSummary: {
        overall: intel.overall || null,
        perception: intel.perception
          ? {
              method: intel.perception.method,
              brandThemes: intel.perception.brandThemes,
              aiThemes: intel.perception.aiThemes,
              missingThemes: intel.perception.missingThemes,
              unexpectedThemes: intel.perception.unexpectedThemes,
            }
          : null,
        competitorGap: intel.competitors?.gap || null,
      },
      questions: {
        create: questionRows.map((q) => ({
          questionId: q.id,
          sortOrder: q.sortOrder,
        })),
      },
      aiTests: {
        create: flattenAiTests(v2Payload.byQuestion, questionByText, storeAnswer),
      },
      competitors: {
        create: (intel.competitors?.list || []).map((c) => ({
          name: String(c.name).slice(0, 120),
          mentions: c.mentions || 0,
          recommendations: c.recommendations || 0,
          top3: c.top3 || 0,
          averagePosition: numOrNull(c.averagePosition),
          mentionShare: numOrNull(c.mentionShare),
          recommendationShare: numOrNull(c.recommendationShare),
          top3Share: numOrNull(c.top3Share),
        })),
      },
      perception: intel.perception
        ? {
            create: {
              brandThemes: intel.perception.brandThemes || [],
              aiThemes: intel.perception.aiThemes || [],
              missingThemes: intel.perception.missingThemes || [],
              unexpectedThemes: intel.perception.unexpectedThemes || [],
              method: intel.perception.method || "deterministic_keywords",
            },
          }
        : undefined,
    },
    include: {
      competitors: true,
      perception: true,
      questions: { include: { question: true } },
      aiTests: true,
    },
  });

  if (executionLink) {
    const linked = await db.monitoringExecution.updateMany({
      where: {
        id: executionLink.executionId,
        fence: executionLink.fence,
        workspaceId: executionLink.workspaceId,
        monitoringId: executionLink.monitoringId,
        websiteId: website.id,
        phase: "provider_started",
        auditId: null,
      },
      data: { phase: "audit_persisted", auditId: audit.id },
    });
    if (linked.count !== 1) {
      const error = new Error("execution_link_rejected");
      error.code = "execution_link_rejected";
      throw error;
    }
  }

  let billableAiTests = null;
  if (operationLink) {
    billableAiTests = operationLink.billableAiTests;
    const current = await db.visibilityUsageOperation.findUnique({ where: { id: operationLink.operationId } });
    if (workspace.id !== operationLink.workspaceId || !current || current.workspaceId !== operationLink.workspaceId
      || !Number.isSafeInteger(billableAiTests) || billableAiTests < 0
      || !Number.isSafeInteger(current.reservedAiTests) || billableAiTests > current.reservedAiTests
      || current.auditId || current.billableAiTests != null) {
      const error = new Error("operation_link_rejected");
      error.code = "operation_link_rejected";
      error.transactionOutcome = "rolled_back";
      throw error;
    }
    const linked = await db.visibilityUsageOperation.updateMany({
      where: {
        id: operationLink.operationId,
        workspaceId: operationLink.workspaceId,
        purpose: "visibility",
        status: "reserved",
        requestFingerprint: operationLink.requestFingerprint,
        auditId: null,
        billableAiTests: null,
        NOT: { providerStartedAt: null },
      },
      data: { auditId: audit.id, websiteId: website.id, billableAiTests },
    });
    if (linked.count !== 1) {
      const error = new Error("operation_link_rejected");
      error.code = "operation_link_rejected";
      error.transactionOutcome = "rolled_back";
      throw error;
    }
    if (reservation) {
      const materialized = await materializeVisibilityCapacityReservation(db, {
        workspaceId: workspace.id,
        visibilityOperationId: operationLink.operationId,
        websiteId: website.id,
        requestFingerprint: operationLink.requestFingerprint,
        domain: reservation.domain,
      });
      if (!materialized) {
        const error = new Error("operation_link_rejected");
        error.code = "operation_link_rejected";
        error.transactionOutcome = "rolled_back";
        throw error;
      }
    }
  }

  return { workspace, website, audit, questionRows, billableAiTests };
}

function flattenAiTests(byQuestion, questionByText, storeAnswer) {
  const rows = [];
  for (const row of byQuestion || []) {
    const qText = String(row.query || "");
    const qMeta = questionByText.get(qText);
    for (const p of row.providers || []) {
      if (!p) continue;
      rows.push({
        provider: String(p.provider || "unknown"),
        model: String(p.model || ""),
        question: qText,
        questionId: qMeta?.id || null,
        answer: storeAnswer && !p.error ? String(p.answer || "").slice(0, 20000) : null,
        storeAnswer: Boolean(storeAnswer),
        brandMentioned: Boolean(p.brandMentioned),
        recommended: Boolean(p.recommended),
        position: p.brandPosition != null && Number.isFinite(p.brandPosition) ? Math.trunc(p.brandPosition) : null,
        competitors: p.competitors || [],
        citations: p.citations || [],
        confidence: numOrNull(p.confidence),
        latencyMs: p.latencyMs != null ? Math.trunc(p.latencyMs) : null,
        error: p.error ? String(p.error).slice(0, 1000) : null,
      });
    }
  }
  return rows;
}

function numOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Most recent completed audit for a website (excluding an optional id).
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} websiteId
 * @param {{ excludeAuditId?: string }} [opts]
 */
export async function getPreviousCompletedAudit(db, websiteId, opts = {}) {
  return db.audit.findFirst({
    where: {
      websiteId,
      status: "completed",
      ...(opts.excludeAuditId ? { id: { not: opts.excludeAuditId } } : {}),
    },
    orderBy: { completedAt: "desc" },
    include: {
      competitors: true,
      perception: true,
      aiTests: true,
      questions: { include: { question: true }, orderBy: { sortOrder: "asc" } },
    },
  });
}

/**
 * List audits for a Clerk user (own workspace only).
 */
export async function listAuditsForUser(db, { clerkUserId, websiteId, limit = 20, offset = 0 }) {
  if (typeof clerkUserId !== "string" || !clerkUserId.trim()) return [];
  const take = Math.min(50, Math.max(1, Number(limit) || 20));
  const skip = Math.min(200, Math.max(0, Number(offset) || 0));
  return db.audit.findMany({
    where: {
      website: {
        workspace: { clerkUserId },
        ...(websiteId ? { id: websiteId } : {}),
      },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip,
    take,
    include: {
      website: { select: { id: true, domain: true, brandName: true, url: true } },
      monitoringExecution: { select: { id: true } },
      visibilityOperation: { select: { purpose: true } },
      competitors: { take: 5, orderBy: { mentions: "desc" } },
    },
  });
}
