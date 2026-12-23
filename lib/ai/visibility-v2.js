/**
 * Shared Multi-AI visibility audit (v2). Used by POST /api/visibility/v2 and MCP run_visibility_audit.
 * Never reads plan/paid/quota from the client payload — callers pass server-side entitlements.
 */
import {
  validateStoreUrl as defaultValidateStoreUrl,
  siteSignals as defaultSiteSignals,
  identifyBrand as defaultIdentifyBrand,
  generateBuyerQueries as defaultGenerateBuyerQueries,
  runMultiAiAudit as defaultRunMultiAiAudit,
} from "./audit.js";
import { runAllProviders as defaultRunAllProviders } from "./run-provider.js";
import {
  budgetAuthorizationCode,
  openProviderScanBudget,
  providerBudgetStorage,
  readProviderBudgetConfig,
} from "./provider-budget.js";
import { buildIntelligence } from "./intelligence/index.js";
import {
  persistCompletedAudit as defaultPersistCompletedAudit,
  getPreviousCompletedAudit as defaultGetPreviousCompletedAudit,
} from "../db/persist.js";
import {
  preflightAudit,
  getUsageSnapshot,
} from "../billing/index.js";
import {
  beginPaidVisibility,
  finishPaidVisibility,
  countTrustedVisibilityResults,
  lookupPaidVisibility,
  validateVisibilityIdempotencyKey,
  visibilityRequestFingerprint,
} from "../billing/visibility-durable.js";

export function buildSiteContext(sig, body = {}) {
  const commerce = body.commerceSignals && typeof body.commerceSignals === "object" ? body.commerceSignals : {};
  const scan = body.scanSignals && typeof body.scanSignals === "object" ? body.scanSignals : {};

  return {
    reachable: Boolean(sig?.ok),
    hasTitle: Boolean(sig?.title),
    hasDescription: Boolean(sig?.desc),
    hasH1: Boolean(sig?.h1),
    hasOg: Boolean(sig?.ogTitle || sig?.desc),
    bodyTextLength: sig?.bodyText ? String(sig.bodyText).length : 0,
    robotsAllowedRatio: typeof scan.robotsAllowedRatio === "number" ? scan.robotsAllowedRatio : undefined,
    hasSitemap: scan.hasSitemap === true ? true : undefined,
    hasProductSchema: scan.hasProductSchema === true ? true : undefined,
    hasAnySchema: scan.hasAnySchema === true ? true : undefined,
    hasLlms: scan.hasLlms === true ? true : undefined,
    jsLocked: scan.jsLocked === true ? true : undefined,
    isShopify: commerce.isShopify === true ? true : undefined,
    hasProductFeed: commerce.hasProductFeed === true ? true : undefined,
    hasOfferSchema: commerce.hasOfferSchema === true ? true : undefined,
    hasCheckoutSignals: commerce.hasCheckoutSignals === true ? true : undefined,
    hasAcp: commerce.hasAcp === true ? true : undefined,
    hasUcp: commerce.hasUcp === true ? true : undefined,
  };
}

export function withIntelligence(payload, siteContext, { advancedCompetitors = true } = {}) {
  const intelligence = buildIntelligence({
    brandName: payload.brand,
    byQuestion: payload.byQuestion || [],
    category: payload.category || "",
    whatTheySell: payload.whatTheySell || "",
    brandDescription: payload.whatTheySell || "",
    siteContext,
    buyerQuestions: (payload.byQuestion || []).map((r) => r.query).filter(Boolean),
  });

  if (!advancedCompetitors && intelligence?.competitors) {
    intelligence.competitors = {
      ...intelligence.competitors,
      advanced: false,
      top: (intelligence.competitors.top || []).slice(0, 3),
    };
  }

  return {
    ...payload,
    audit: {
      version: 2,
      domain: payload.domain,
      brand: payload.brand,
      category: payload.category,
      websiteUrl: payload.websiteUrl,
      queriesRun: payload.queriesRun,
    },
    intelligence,
  };
}

function fail(status, body) {
  return { ok: false, status, body };
}

async function commitVisibilityAudit(prisma, write) {
  if (typeof prisma.$transaction !== "function") return write(prisma);
  return prisma.$transaction(async (tx) => {
    try {
      return await write(tx);
    } catch (error) {
      if (error && typeof error === "object") error.transactionOutcome = "rolled_back";
      throw error;
    }
  });
}

/**
 * Run a v2 visibility audit (site signals → brand/questions → preflight → reserve → providers → commit/persist).
 *
 * @param {object} input server-assembled input (entitlements from billing, not the client)
 * @param {object} [deps] injectable collaborators for tests
 * @returns {Promise<{ ok: true, payload: object } | { ok: false, status: number, body: object }>}
 */
export async function runVisibilityAuditV2(input = {}, deps = {}) {
  const startedAt = input.startedAt instanceof Date ? input.startedAt : new Date();
  const plan = input.entitlements;
  const prisma = input.prisma || null;
  const workspace = input.workspace || null;

  const validateStoreUrl = deps.validateStoreUrl || defaultValidateStoreUrl;
  const siteSignals = deps.siteSignals || defaultSiteSignals;
  const identifyBrand = deps.identifyBrand || defaultIdentifyBrand;
  const generateBuyerQueries = deps.generateBuyerQueries || defaultGenerateBuyerQueries;
  const runAllProviders = deps.runAllProviders || defaultRunAllProviders;
  const runMultiAiAudit = deps.runMultiAiAudit || defaultRunMultiAiAudit;
  const persistCompletedAudit = deps.persistCompletedAudit || defaultPersistCompletedAudit;
  const getPreviousCompletedAudit = deps.getPreviousCompletedAudit || defaultGetPreviousCompletedAudit;

  const validated = validateStoreUrl(input.url);
  if (!validated.ok) return fail(422, { error: validated.error });

  const { domain, href: websiteUrl } = validated;

  const brandOverride = input.brand ? String(input.brand).trim().slice(0, 80) : "";
  const maxQ = plan?.entitlements?.buyerQuestions ?? 5;
  const qCap = maxQ == null || maxQ === -1 ? 50 : maxQ;
  const singleQ = input.question ? String(input.question).trim().slice(0, 300) : "";
  let questions = Array.isArray(input.questions)
    ? input.questions.map((q) => String(q).trim().slice(0, 300)).filter(Boolean).slice(0, qCap)
    : singleQ
      ? [singleQ]
      : [];
  let continuedOperation = null;
  let identifiableRequest = false;
  try {
    validateVisibilityIdempotencyKey(input.idempotencyKey);
    identifiableRequest = true;
  } catch {
    identifiableRequest = false;
  }
  if (prisma && workspace?.id && identifiableRequest) {
    const looked = await lookupPaidVisibility(prisma, {
      workspaceId: workspace.id,
      idempotencyKey: input.idempotencyKey,
      fingerprint: visibilityRequestFingerprint({ url: websiteUrl, brand: brandOverride, questions }),
    }, deps);
    if (looked.http) return fail(looked.http, looked.body);
    if (looked.replay) return looked.replay;
    continuedOperation = looked.status === "unstarted" ? looked.operation : null;
  }

  const budgetConfig = readProviderBudgetConfig();
  if (!budgetConfig.ok) {
    return fail(503, { error: budgetConfig.reason || "provider_budget_unverified" });
  }
  if (!budgetConfig.enabled) {
    if (prisma && workspace?.id && !identifiableRequest) {
      return fail(400, { error: "A valid idempotency key is required.", code: "idempotency_key_required" });
    }
    const code = budgetConfig.killed ? "ai_provider_kill_switch" : "ai_execution_disabled";
    return fail(503, {
      error: code,
      code,
      billingStatus: continuedOperation ? "unconfirmed" : "not_reserved",
    });
  }

  // Auto-generation runs identifyBrand and generateBuyerQueries, even with a brand hint.
  const generationCalls = questions.length ? (brandOverride ? 0 : 1) : 2;
  const capacity = Math.floor((budgetConfig.maxCalls - generationCalls) / 3);
  if (capacity < 1) return fail(503, { error: "Insufficient capacity for a three-provider audit." });
  if (questions.length > capacity) {
    return fail(422, { code: "audit_question_capacity", error: "Reduce the number of questions for this audit.", maxQuestions: capacity });
  }
  const measuredQuestions = questions.length || Math.min(qCap, 5, capacity);
  const reservedAiTests = measuredQuestions * 3 + generationCalls;
  let usage = input.usage || { aiTests: 0, audits: 0, monitoringRuns: 0 };
  if (prisma && workspace?.id && typeof getUsageSnapshot === "function") {
    try {
      usage = await getUsageSnapshot(prisma, workspace.id, input.now);
    } catch {
      /* keep the caller snapshot */
    }
  }
  let paidOperation = null;
  if (prisma && workspace?.id) {
    if (!continuedOperation) {
      const flight = preflightAudit({
        entitlements: plan,
        usage: { aiTests: usage?.aiTestsEffective ?? usage?.aiTests ?? 0, audits: usage?.audits ?? 0, monitoringRuns: usage?.monitoringRuns ?? 0 },
        questionCount: measuredQuestions,
        setupCalls: generationCalls,
        providerCount: 3,
      });
      if (!flight.ok) return fail(402, flight.upgrade);
    }
    const prepared = await beginPaidVisibility(prisma, {
      requirePro: input.requirePro,
      workspaceId: workspace.id,
      idempotencyKey: input.idempotencyKey,
      fingerprint: visibilityRequestFingerprint({ url: websiteUrl, brand: brandOverride, questions }),
      aiTests: reservedAiTests,
      limit: plan?.entitlements?.aiTestsPerMonth,
      sourceUrl: websiteUrl,
      domain,
      now: input.now instanceof Date ? input.now : new Date(),
    }, deps);
    if (prepared.http) return fail(prepared.http, prepared.body);
    if (prepared.replay) return prepared.replay;
    paidOperation = prepared.operation;
  }

  let brandName = brandOverride || domain.split(".")[0];
  let category = "";
  let whatTheySell = "";
  let isEcommerce = true;
  let sig = { ok: false };

  sig = await siteSignals(websiteUrl);

  let budgetState = null;
  if (budgetConfig.enabled) {
    const openBudget = deps.openProviderScanBudget || openProviderScanBudget;
    const opened = await openBudget(prisma, budgetConfig);
    if (!opened.ok) {
      return fail(503, { error: opened.reason || "provider_budget_unverified", billingStatus: paidOperation ? "under_review" : "not_reserved" });
    }
    budgetState = opened.state;
  }
  const inBudget = (fn) => (budgetState ? providerBudgetStorage.run(budgetState, fn) : fn());

  const stopForProviderFailure = async (error) => {
    const code = budgetAuthorizationCode(error);
    if (paidOperation) {
      return fail(code ? 503 : 409, {
        error: code || "visibility_under_review",
        code: code || "visibility_under_review",
        billingStatus: "under_review",
        notice: "This request is under review. Do not start another check for this result.",
      });
    }
    if (code) return fail(503, { error: code, billingStatus: "not_reserved" });
    return fail(500, { error: "Multi-AI visibility check failed. Try again.", billingStatus: "not_reserved" });
  };

  try {
    if (!brandOverride || !questions.length) {
      const contentBlob = sig.ok
        ? `Title: ${sig.title}\nOG Title: ${sig.ogTitle}\nDescription: ${sig.desc}\nH1: ${sig.h1}\nPage text: ${sig.bodyText}`
        : `(could not fetch site; only the domain is known: ${domain})`;
      const info = await inBudget(() => identifyBrand({ domain, contentBlob, brandOverride }));
      brandName = info.brand;
      category = info.category || "";
      whatTheySell = info.whatTheySell || "";
      isEcommerce = info.isEcommerce !== false;
      if (!questions.length) {
        questions = await inBudget(() => generateBuyerQueries({
          domain,
          brand: brandName,
          category,
          whatTheySell,
          isEcommerce,
        }));
        questions = questions.slice(0, measuredQuestions);
      }
    }
  } catch (error) {
    return stopForProviderFailure(error);
  }

  const siteContext = buildSiteContext(sig, input);
  const advancedCompetitors = plan?.entitlements?.advancedCompetitors === true;

  let responsePayload;
  try {
    if (questions.length === 1 && (brandOverride || singleQ)) {
      const providers = await inBudget(() => runAllProviders({
        brandName,
        websiteUrl,
        buyerQuestion: questions[0],
        domain,
        category,
      }));
      const payload = {
        version: 2,
        domain,
        brand: brandName,
        category,
        whatTheySell,
        isEcommerce,
        websiteUrl,
        queriesRun: 1,
        byQuestion: [{ query: questions[0], providers }],
        providers,
      };
      responsePayload = withIntelligence(payload, siteContext, { advancedCompetitors });
    } else {
      const auditRun = await inBudget(() => runMultiAiAudit({
        brandName,
        websiteUrl,
        domain,
        questions,
        category,
      }));
      const payload = {
        version: 2,
        whatTheySell,
        isEcommerce,
        ...auditRun,
      };
      responsePayload = withIntelligence(payload, siteContext, { advancedCompetitors });
    }
  } catch (error) {
    return stopForProviderFailure(error);
  }

  const persistence = {
    saved: false,
    auditId: null,
    websiteId: null,
    previousAuditId: null,
    comparison: "not_requested",
  };
  let auditSaved = null;
  let persistenceOutcome = "not_attempted";

  if (!prisma || !input.clerkUserId) {
    persistence.skipped = true;
    persistence.reason = "database_not_configured";
    persistenceOutcome = "skipped";
  } else {
    const billableAiTests = countTrustedVisibilityResults(responsePayload);
    const write = (db) => persistCompletedAudit(db, {
      clerkUserId: input.clerkUserId,
      email: input.email || null,
      v2Payload: responsePayload,
      startedAt,
      allocatedWebsite: null,
      operationLink: paidOperation ? {
        operationId: paidOperation.id,
        workspaceId: paidOperation.workspaceId,
        requestFingerprint: paidOperation.requestFingerprint,
        billableAiTests,
      } : null,
    });
    try {
      auditSaved = await commitVisibilityAudit(prisma, write);
      persistenceOutcome = "committed";
      persistence.saved = true;
      persistence.auditId = auditSaved.audit.id;
      persistence.websiteId = auditSaved.website.id;
    } catch (error) {
      console.error("visibility v2 persist error:", error?.code || "persist_error");
      auditSaved = null;
      if (error?.transactionOutcome === "rolled_back") {
        persistenceOutcome = "rolled_back";
        persistence.error = "persist_failed";
      } else {
        persistenceOutcome = "ambiguous";
        persistence.error = "persist_unconfirmed";
      }
    }
  }

  if (auditSaved) {
    try {
      const previous = await getPreviousCompletedAudit(prisma, auditSaved.website.id, {
        excludeAuditId: auditSaved.audit.id,
      });
      persistence.previousAuditId = previous?.id || null;
      persistence.comparison = "available";
    } catch (error) {
      console.error("visibility v2 comparison unavailable:", error?.code || "comparison_error");
      persistence.previousAuditId = null;
      persistence.comparison = "unavailable";
    }
  }

  let billingStatus = paidOperation ? "unconfirmed" : "not_reserved";
  let charged = 0;
  if (paidOperation && auditSaved) {
    paidOperation.auditId = auditSaved.audit.id;
    paidOperation.websiteId = auditSaved.website.id;
    paidOperation.billableAiTests = auditSaved.billableAiTests;
    const evidence = auditSaved.billableAiTests;
    if (!Number.isSafeInteger(evidence) || evidence < 0) {
      billingStatus = "unconfirmed";
    } else {
      const settled = await finishPaidVisibility(prisma, paidOperation, evidence, deps);
      billingStatus = settled.payload.usage.billingStatus;
      charged = billingStatus === "confirmed" ? settled.payload.usage.aiTestsCharged : 0;
    }
  } else if (paidOperation) {
    billingStatus = persistenceOutcome === "ambiguous" ? "unconfirmed" : "under_review";
  }

  responsePayload.persistence = persistence;
  responsePayload.usage = {
    aiTestsCharged: charged,
    expectedAiTests: reservedAiTests,
    billingStatus,
  };
  if (billingStatus === "unconfirmed" || billingStatus === "under_review") {
    responsePayload.usage.notice = billingStatus === "under_review"
      ? "This request is under review. Do not start another check for this result."
      : "Usage settlement is unconfirmed. A saved audit remains available when one was stored. Do not start another check for this result.";
  }
  if (persistence.auditId) {
    responsePayload.audit = {
      ...responsePayload.audit,
      id: persistence.auditId,
      websiteId: persistence.websiteId,
      previousAuditId: persistence.previousAuditId,
    };
  }

  return { ok: true, payload: responsePayload };
}
