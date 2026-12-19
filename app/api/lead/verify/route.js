import { createHash } from "node:crypto";
import { Resend } from "resend";
import { getPrisma } from "../../../../lib/db/prisma.js";
import {
  REPORT_VERIFY_GET_PER_HOUR,
  REPORT_VERIFY_POST_PER_HOUR,
  consumeRequestRateLimit,
} from "../../../../lib/api/request-rate-limit.js";
import { readLimitedBody, readSiteOrigin, redactLog, senderAddress } from "../../../../lib/lead/report-guards.js";
import { buildScanReportEmail } from "../../../../lib/scan/report-email.js";
import { scanStore } from "../../../../lib/scan/scan.js";

export const runtime = "nodejs";
export const maxDuration = 60;

const TOKEN_RE = /^[a-f0-9]{64}$/;
const MAX_ATTEMPTS = 3;
const MAX_BODY_BYTES = 1024;
const LOCK_MS = 5 * 60 * 1000;

export const verifyDeps = {
  getPrisma,
  consumeRequestRateLimit,
  scanStore,
  async send(payload, options) {
    const resend = new Resend(process.env.RESEND_API_KEY);
    return resend.emails.send(payload, options);
  },
};

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function page(message, { success = false, token = null, status = 200 } = {}) {
  const button = token
    ? `<form method="POST" action="/api/lead/verify"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit">Verify and send report</button></form>`
    : "";
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin"><title>Agenticaso email verification</title></head><body><h1>${success ? "Report requested" : "Agenticaso verification"}</h1><p>${escapeHtml(message)}</p>${button}<p><a rel="noreferrer" href="https://agenticaso.com">Return to Agenticaso</a></p></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "strict-origin",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      },
    }
  );
}

function tokenHash(token) {
  return createHash("sha256").update(token).digest("hex");
}

// GET never looks up or consumes the token. The raw token stays in the
// email link, so request logs can contain it; this response does not.
function ratePage(rate) {
  if (rate.unavailable) return page("Report delivery is temporarily unavailable.", { status: 503 });
  return page("Too many requests. Try again later.", { status: 429 });
}

export async function GET(request) {
  const rate = await verifyDeps.consumeRequestRateLimit(verifyDeps.getPrisma(), {
    request,
    action: "report_verify_get",
    limit: REPORT_VERIFY_GET_PER_HOUR,
  });
  if (!rate.ok) return ratePage(rate);
  const token = new URL(request.url).searchParams.get("token");
  if (!token || !TOKEN_RE.test(token)) return page("Invalid verification link.");
  return page("Confirm your email address to receive your technical readiness report. Opening this page does not send the report.", { token });
}

async function markFailed(db, lead, claimTime) {
  await db.reportEmailLead.updateMany({
    where: { id: lead.id, status: "processing", processingStartedAt: claimTime },
    data: { status: "failed", processingStartedAt: null },
  }).catch((error) => {
    console.error("Unable to record failed report attempt:", redactLog(error?.name || "error"));
  });
}

async function confirmDelivery(db, lead, claimTime) {
  return db.reportEmailLead.updateMany({
    where: { id: lead.id, status: "processing", processingStartedAt: claimTime },
    data: { status: "verified", reportSentAt: new Date(), processingStartedAt: null },
  });
}

export async function POST(request) {
  let db = null;
  let lead = null;
  let claimed = false;
  let providerAccepted = false;
  let claimTime = null;

  try {
    const expectedOrigin = readSiteOrigin();
    const origin = request.headers.get("origin");
    if (!expectedOrigin || !origin || origin !== expectedOrigin) return page("Invalid request origin.");

    const contentType = request.headers.get("content-type") || "";
    if (!contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) return page("Invalid form format.");

    const bodyRead = await readLimitedBody(request, MAX_BODY_BYTES);
    if (bodyRead.error) return page(bodyRead.error === "too_large" ? "Request too large." : "Invalid request.");

    const rate = await verifyDeps.consumeRequestRateLimit(verifyDeps.getPrisma(), {
      request,
      action: "report_verify_post",
      limit: REPORT_VERIFY_POST_PER_HOUR,
    });
    if (!rate.ok) return ratePage(rate);

    const token = new URLSearchParams(bodyRead.text).get("token");
    if (!token || !TOKEN_RE.test(token)) return page("Invalid verification token.");

    const from = senderAddress(process.env.REPORT_EMAIL_FROM);
    db = verifyDeps.getPrisma();
    if (!db || !String(process.env.RESEND_API_KEY || "").trim() || !from) return page("Report delivery is temporarily unavailable.");

    lead = await db.reportEmailLead.findUnique({ where: { verificationHash: tokenHash(token) } });
    if (!lead || lead.status === "expired" || lead.expiresAt <= new Date()) return page("This verification link has expired.");
    if (lead.status === "verified" || lead.reportSentAt) {
      return page("Your report request has already been submitted for email delivery.", { success: true });
    }
    if (lead.attemptCount >= MAX_ATTEMPTS) return page("Maximum delivery attempts reached. Please request a new report.");

    const now = new Date();
    claimTime = now;
    const staleBefore = new Date(now.getTime() - LOCK_MS);
    const staleProcessing = lead.status === "processing" && lead.processingStartedAt && lead.processingStartedAt < staleBefore;
    const eligible = lead.status === "pending" || lead.status === "failed" || staleProcessing;
    if (!eligible) return page("Your report is already being prepared. Please try again shortly.");

    const claimedResult = await db.reportEmailLead.updateMany({
      where: {
        id: lead.id,
        status: lead.status,
        attemptCount: lead.attemptCount,
        expiresAt: { gt: now },
        reportSentAt: null,
        ...(lead.status === "processing" ? { processingStartedAt: { lt: staleBefore } } : {}),
      },
      data: {
        status: "processing",
        processingStartedAt: now,
        attemptCount: { increment: 1 },
        verifiedAt: lead.verifiedAt || now,
      },
    });
    if (claimedResult.count !== 1) return page("Another request is processing this report. Please try again shortly.");
    claimed = true;

    const report = await verifyDeps.scanStore(lead.websiteUrl);
    if (!report || report.error) throw new Error("scan_failed");
    const emailReport = buildScanReportEmail(report);
    const idempotencyKey = `report-${lead.id}`;
    const { error } = await verifyDeps.send({
      from,
      to: [lead.email],
      subject: emailReport.subject,
      html: emailReport.html,
      text: emailReport.text,
    }, { idempotencyKey });
    if (error) throw new Error("resend_rejected");
    providerAccepted = true;

    // A crash after this acceptance and before the confirmation write can
    // leave the row processing. A later claim must reuse report-<id>. Resend
    // idempotency is the duplicate guard; this process cannot prove
    // exactly-once delivery beyond that provider guarantee.
    let saved = await confirmDelivery(db, lead, claimTime);
    if (saved.count !== 1) saved = await confirmDelivery(db, lead, claimTime);
    if (saved.count !== 1) {
      console.error("report delivery confirmation failed:", lead.id);
      return page("Your report was accepted for delivery, but its confirmation could not be recorded. Do not submit this form again immediately.");
    }
    return page("Your Agenticaso technical readiness report has been submitted for email delivery.", { success: true });
  } catch (error) {
    console.error("Report verification failed:", redactLog(error?.message || error?.name || "error"));
    if (claimed && db && lead && !providerAccepted) await markFailed(db, lead, claimTime);
    if (providerAccepted) {
      return page("Your report was accepted for delivery, but its confirmation could not be recorded. Do not submit this form again immediately.");
    }
    return page("Report processing failed. Please request a new verification link if the problem continues.");
  }
}
