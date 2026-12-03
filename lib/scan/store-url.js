/**
 * Pure public-store URL validation. Fetch-free and Node-free.
 *
 * @param {string} raw
 * @returns {{ ok: true, href: string, domain: string } | { ok: false, error: string }}
 */
export function validateStoreUrl(raw) {
  let s = String(raw || "").trim();
  if (!s) return { ok: false, error: "Send a valid store URL." };
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, error: "Send a valid store URL." };
  }
  if (!/^https?:$/i.test(u.protocol)) return { ok: false, error: "Only http(s) URLs are allowed." };
  if (u.username || u.password) return { ok: false, error: "Send a valid public store URL." };
  const host = u.hostname.replace(/^www\./, "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(".") || host === "localhost" || host.endsWith(".localhost") || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) {
    return { ok: false, error: "Send a valid public store URL." };
  }
  // Block obvious private/link-local hosts
  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal" ||
    host.startsWith("127.") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return { ok: false, error: "Send a valid public store URL." };
  }
  return { ok: true, href: `${u.protocol}//${u.host}${u.pathname}`.replace(/\/$/, "") || u.origin, domain: host };
}
