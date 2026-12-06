import net from "node:net";
import { isPublicIp } from "../scan/safe-fetch.js";

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const REPORT_EMAIL_LIMIT = 3;
export const REPORT_EMAIL_WINDOW_MS = 60 * 60 * 1000;
export const REPORT_TOKEN_TTL_MS = 30 * 60 * 1000;

export function normalizeEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return null;
  return email;
}

export function readSiteOrigin(env = process.env) {
  const configured = String(env.NEXT_PUBLIC_SITE_URL || "").trim();
  if (!configured) return null;
  let parsed;
  try {
    parsed = new URL(configured);
  } catch {
    return null;
  }
  const localDev = env.NODE_ENV === "development"
    && parsed.protocol === "http:"
    && parsed.hostname === "localhost"
    && parsed.port === "3000";
  if ((!localDev && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  return parsed.origin;
}

export function senderAddress(value) {
  const from = String(value || "").trim();
  if (!from || from.length > 200 || /[\r\n]/.test(from) || !from.includes("@")) return null;
  return from;
}

export function parseCustomerWebsite(raw) {
  const input = String(raw || "").trim();
  if (!input || input.length > 2048) return null;
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  if (url.port && url.port !== "80" && url.port !== "443") return null;
  const host = url.hostname.startsWith("[") && url.hostname.endsWith("]")
    ? url.hostname.slice(1, -1)
    : url.hostname;
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local")) return null;
  if (net.isIP(host) && !isPublicIp(host)) return null;
  if (!host.includes(".") && !net.isIP(host)) return null;
  return url;
}

export function optionalNotifyUrl(value) {
  if (value == null) return { ok: true, url: "—" };
  const text = String(value).trim();
  if (!text || text === "—") return { ok: true, url: "—" };
  const parsed = parseCustomerWebsite(text);
  if (!parsed) return { ok: false, url: "" };
  return { ok: true, url: parsed.toString() };
}

export async function readLimitedBody(request, maxBytes) {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    return { error: "too_large" };
  }
  const reader = request.body?.getReader();
  if (!reader) return { error: "invalid" };
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return { error: "too_large" };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { text };
  } catch {
    return { error: "invalid" };
  } finally {
    reader.releaseLock?.();
  }
}

export function redactLog(value) {
  return String(value || "")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted]")
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted]")
    .replace(/https?:\/\/\S+/gi, "[redacted]")
    .replace(/\b[a-f0-9]{64}\b/gi, "[redacted]")
    .slice(0, 300);
}
