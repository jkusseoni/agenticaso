import { readSiteOrigin } from "../lead/report-guards.js";

export const SESSION_MUTATION_MAX_BYTES = 32768;

function json(body, status) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function localDevelopmentOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

/**
 * Trusted browser origin. Uses the configured site URL only.
 * Forwarded host headers are ignored.
 */
export function trustedApplicationOrigin(env = process.env) {
  return readSiteOrigin(env);
}

/**
 * Reject a browser session mutation that is cross-site, too large,
 * or not JSON. Non-browser calls without Origin or Sec-Fetch-Site
 * remain available outside production so server tests can call the handler.
 */
export async function rejectUntrustedSessionMutation(request, { allowEmpty = false, env = process.env } = {}) {
  if (!request?.headers) {
    return json({ error: "Request rejected.", code: "origin_required" }, 400);
  }
  const site = String(request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (site === "cross-site" || site === "same-site") {
    return json({ error: "Cross-site request rejected.", code: "cross_site_rejected" }, 403);
  }

  const trusted = trustedApplicationOrigin(env);
  const production = env.NODE_ENV === "production";
  if (production && !trusted) {
    return json({ error: "This action is temporarily unavailable.", code: "origin_not_configured" }, 503);
  }

  const originHeader = request.headers.get("origin");
  if (originHeader) {
    let origin = null;
    try {
      origin = new URL(originHeader).origin;
    } catch {
      origin = null;
    }
    const allowed = Boolean(origin) && (trusted ? origin === trusted : localDevelopmentOrigin(origin));
    if (!allowed) return json({ error: "Cross-site request rejected.", code: "cross_site_rejected" }, 403);
  } else if (production || site === "same-origin") {
    return json({ error: "Cross-site request rejected.", code: "origin_required" }, 403);
  }

  const type = String(request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const declared = request.headers.get("content-length");
  const declaredBytes = declared == null ? null : Number(declared);
  if (declared != null && (!Number.isInteger(declaredBytes) || declaredBytes < 0)) {
    return json({ error: "Request body could not be read.", code: "payload_unreadable" }, 400);
  }
  if (declaredBytes != null && declaredBytes > SESSION_MUTATION_MAX_BYTES) {
    return json({ error: "Request body is too large.", code: "payload_too_large" }, 413);
  }
  if (type !== "application/json") {
    if (!(allowEmpty && (declaredBytes == null || declaredBytes === 0) && type === "")) {
      return json({ error: "Content-Type must be application/json.", code: "unsupported_media_type" }, 415);
    }
  }

  let text = "";
  try {
    text = await request.clone().text();
  } catch {
    return json({ error: "Request body could not be read.", code: "payload_unreadable" }, 400);
  }
  if (Buffer.byteLength(text) > SESSION_MUTATION_MAX_BYTES) {
    return json({ error: "Request body is too large.", code: "payload_too_large" }, 413);
  }
  return null;
}
