import { rejectUntrustedSessionMutation } from "../../../../lib/api/session-mutation.js";
import { createHash, randomBytes } from "node:crypto";
import { Resend } from "resend";
import { getPrisma } from "../../../../lib/db/prisma.js";
import { REPORT_REQUEST_PER_HOUR, consumeRequestRateLimit } from "../../../../lib/api/request-rate-limit.js";
import {
  REPORT_EMAIL_LIMIT,
  REPORT_EMAIL_WINDOW_MS,
  REPORT_TOKEN_TTL_MS,
  normalizeEmail,
  parseCustomerWebsite,
  readLimitedBody,
  readSiteOrigin,
  redactLog,
  senderAddress,
} from "../../../../lib/lead/report-guards.js";

export const runtime = "nodejs";

const MAX_BODY_BYTES = 4096;

export const reportRequestDeps = {
  getPrisma,
  consumeRequestRateLimit,
  randomBytes,
  async send(payload) {
    const resend = new Resend(process.env.RESEND_API_KEY);
    return resend.emails.send(payload);
  },
};

function jsonError(message, status) {
  return Response.json({ error: message }, { status });
}

export async function reserveReportEmailLead(db, fields) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${fields.lockKey})::bigint)`;
    const since = new Date(Date.now() - REPORT_EMAIL_WINDOW_MS);
    const recent = await tx.reportEmailLead.count({
      where: { email: fields.email, createdAt: { gte: since } },
    });
    if (recent >= REPORT_EMAIL_LIMIT) return { limited: true };
    const lead = await tx.reportEmailLead.create({
      data: {
        email: fields.email,
        websiteUrl: fields.websiteUrl,
        verificationHash: fields.verificationHash,
        expiresAt: fields.expiresAt,
      },
    });
    return { limited: false, lead };
  });
}

async function expireUnsent(db, id) {
  try {
    await db.reportEmailLead.updateMany({
      where: { id, status: "pending", verifiedAt: null, reportSentAt: null },
      data: { status: "expired" },
    });
  } catch {
    console.error("Unable to expire unsent report request");
  }
}

function deliveryReason(error) {
  const message = String(error?.message || "");
  if (/domain.*not verified|verify.*domain/i.test(message)) return "unverified_domain";
  if (/testing emails|testing.*own email/i.test(message)) return "test_recipient_restriction";
  if (/from.*invalid|invalid.*from/i.test(message)) return "invalid_sender";
  return error?.name === "validation_error" ? "validation_error" : "provider_failure";
}

export async function POST(req) {
  const rejected = await rejectUntrustedSessionMutation(req);
  if (rejected) return rejected;
  let lead = null;
  let db = null;
  try {
    const bodyRead = await readLimitedBody(req, MAX_BODY_BYTES);
    if (bodyRead.error === "too_large") return jsonError("Request too large.", 413);
    if (bodyRead.error) return jsonError("Invalid request.", 400);

    let body;
    try {
      body = JSON.parse(bodyRead.text);
    } catch {
      return jsonError("Invalid request.", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return jsonError("Invalid request.", 400);

    const email = normalizeEmail(body.email);
    if (!email) return jsonError("Please enter a valid email address.", 422);
    const website = parseCustomerWebsite(body.url);
    if (!website) return jsonError("Enter a valid public website URL.", 422);

    const origin = readSiteOrigin();
    const from = senderAddress(process.env.REPORT_EMAIL_FROM);
    if (!origin || !String(process.env.RESEND_API_KEY || "").trim() || !from) {
      console.error("Report email service is not configured.");
      return jsonError("Email service is temporarily unavailable.", 503);
    }

    db = reportRequestDeps.getPrisma();
    if (!db) {
      console.error("Report email service is not configured.");
      return jsonError("Email service is temporarily unavailable.", 503);
    }

    const rate = await reportRequestDeps.consumeRequestRateLimit(db, {
      request: req,
      action: "report_request",
      limit: REPORT_REQUEST_PER_HOUR,
    });
    if (!rate.ok) {
      return jsonError(
        rate.unavailable ? "Email service is temporarily unavailable." : "Too many requests. Try again later.",
        rate.unavailable ? 503 : 429
      );
    }

    const token = reportRequestDeps.randomBytes(32).toString("hex");
    const verificationHash = createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + REPORT_TOKEN_TTL_MS);
    const reserved = await reserveReportEmailLead(db, {
      lockKey: `report-email:${email}`,
      email,
      websiteUrl: website.toString(),
      verificationHash,
      expiresAt,
    });
    if (reserved.limited) return jsonError("Too many requests. Try again later.", 429);
    lead = reserved.lead;

    const verifyUrl = new URL("/api/lead/verify", origin);
    verifyUrl.searchParams.set("token", token);
    const { error } = await reportRequestDeps.send({
      from,
      to: [email],
      subject: "Verify your Agenticaso report request",
      text:
        `You requested an Agenticaso technical readiness report.\n\n` +
        `Website: ${website.hostname}\n\n` +
        `Verify your email using this link:\n${verifyUrl.toString()}\n\n` +
        `This link expires in 30 minutes.\n` +
        `The report is sent only after you confirm.\n` +
        `If you did not request this report, ignore this email.`,
    });
    if (error) {
      console.error("Verification email delivery failed:", deliveryReason(error));
      await expireUnsent(db, lead.id);
      return jsonError("Couldn't send verification email.", 502);
    }

    return Response.json({ ok: true, message: "Check your inbox for a verification link." });
  } catch (error) {
    console.error("Report email request failed:", redactLog(error?.name || "error"));
    if (lead && db) {
      await expireUnsent(db, lead.id);
    }
    return jsonError("Something went wrong. Please try again.", 500);
  }
}
