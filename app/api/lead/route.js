// Internal lead notification only. This route does not store a
// verification token and does not send a customer report.

import { rejectUntrustedSessionMutation } from "../../../lib/api/session-mutation.js";
import { Resend } from "resend";
import { getPrisma } from "../../../lib/db/prisma.js";
import { LEAD_NOTIFICATION_PER_HOUR, consumeRequestRateLimit } from "../../../lib/api/request-rate-limit.js";
import { normalizeEmail, optionalNotifyUrl, readLimitedBody, redactLog } from "../../../lib/lead/report-guards.js";

export const runtime = "nodejs";

const MAX_BODY_BYTES = 4096;
const SOURCES = new Set(["report", "landing"]);

export const leadNotifyDeps = {
  getPrisma,
  consumeRequestRateLimit,
  async send(payload) {
    const resend = new Resend(process.env.RESEND_API_KEY);
    return resend.emails.send(payload);
  },
};

function jsonError(message, status) {
  return Response.json({ error: message }, { status });
}

export async function POST(req) {
  try {
    const rejected = await rejectUntrustedSessionMutation(req);
    if (rejected) return rejected;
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
    if (!email) return jsonError("Please enter a valid email.", 422);
    if (body.source != null && !SOURCES.has(body.source)) return jsonError("Invalid request.", 422);
    const source = SOURCES.has(body.source) ? body.source : "report";
    const website = optionalNotifyUrl(body.url);
    if (!website.ok) return jsonError("Enter a valid website URL.", 422);
    const score = Number.isFinite(body.score) ? Math.round(body.score) : "—";

    const rate = await leadNotifyDeps.consumeRequestRateLimit(leadNotifyDeps.getPrisma(), {
      request: req,
      action: "lead_notification",
      limit: LEAD_NOTIFICATION_PER_HOUR,
    });
    if (!rate.ok) {
      return jsonError(
        rate.unavailable ? "Email service is temporarily unavailable." : "Too many requests. Try again later.",
        rate.unavailable ? 503 : 429
      );
    }

    if (!String(process.env.RESEND_API_KEY || "").trim() || !String(process.env.LEAD_NOTIFY_EMAIL || "").trim()) {
      console.error("Lead notification is not configured.");
      return jsonError("Email service is temporarily unavailable.", 503);
    }

    const { error } = await leadNotifyDeps.send({
      from: "Agenticaso Leads <onboarding@resend.dev>",
      to: [process.env.LEAD_NOTIFY_EMAIL],
      replyTo: email,
      subject: `New Agenticaso lead: ${email}`,
      text:
        `New lead captured on Agenticaso\n\n` +
        `Email:   ${email}\n` +
        `Scanned: ${website.url}\n` +
        `Score:   ${score}/100\n` +
        `Source:  ${source}\n` +
        `Time:    ${new Date().toISOString()}\n`,
    });

    if (error) {
      console.error("resend error:", redactLog(error?.name || "error"));
      return jsonError("Couldn't send right now. Try again.", 500);
    }

    return Response.json({ ok: true });
  } catch (error) {
    console.error("lead route error:", redactLog(error?.name || "error"));
    return jsonError("Something went wrong.", 500);
  }
}
