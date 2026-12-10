import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

const MAX_REDIRECTS = 5;
export const MAX_BODY_BYTES = 2_000_000;

// IPv4 special-purpose ranges that are not globally routable public hosts.
const ipv4Block = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) {
  ipv4Block.addSubnet(address, prefix, "ipv4");
}

// Public IPv6 must be inside Global Unicast (2000::/3). Addresses outside
// that range — including loopback, link-local, multicast, unique-local,
// IPv4-mapped, IPv4-translated, and NAT64 — are rejected by the allowlist.
const ipv6GlobalUnicast = new net.BlockList();
ipv6GlobalUnicast.addSubnet("2000::", 3, "ipv6");

// Non-globally-reachable ranges inside 2000::/3. 2001::/23 is rejected as a
// whole (Teredo, benchmarking, ORCHIDv1, AMT, AS112-v6, and the rest).
const ipv6Unsafe = new net.BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:20::", 28],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["5f00::", 16],
]) {
  ipv6Unsafe.addSubnet(address, prefix, "ipv6");
}

export function isPublicIp(address) {
  const family = net.isIP(address);
  if (family === 4) return !ipv4Block.check(address, "ipv4");
  if (family === 6) {
    if (!ipv6GlobalUnicast.check(address, "ipv6")) return false;
    if (ipv6Unsafe.check(address, "ipv6")) return false;
    return true;
  }
  return false;
}

function hostLiteral(hostname) {
  if (hostname.startsWith("[") && hostname.endsWith("]")) return hostname.slice(1, -1);
  return hostname;
}

function validateHttpUrl(raw) {
  let url;
  try {
    url = raw instanceof URL ? new URL(raw.href) : new URL(String(raw));
  } catch {
    throw new Error("Invalid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http(s) URLs are allowed.");
  }
  if (url.username || url.password) {
    throw new Error("Credentials in URLs are not allowed.");
  }
  return url;
}

/**
 * Store and page URLs the scanner is willing to start from.
 * Returns null for private IPs, weird ports, credentials, and non-http schemes.
 * Redirect hops are checked again inside safeFetchText.
 * @returns {URL | null}
 */
export function parsePublicHttpUrl(raw) {
  try {
    let s = String(raw || "").trim();
    if (!s) return null;
    if (!/^https?:\/\//i.test(s)) s = "https://" + s;
    const url = validateHttpUrl(s);
    if (url.port && !["80", "443"].includes(url.port)) return null;
    const literal = hostLiteral(url.hostname);
    if (net.isIP(literal) && !isPublicIp(literal)) return null;
    if (!literal.includes(".")) return null;
    return url;
  } catch {
    return null;
  }
}

async function resolvePublicAddress(hostname, lookupFn) {
  const normalizedHost = hostLiteral(hostname);
  if (net.isIP(normalizedHost)) {
    if (!isPublicIp(normalizedHost)) {
      throw new Error("Private or reserved network addresses are not allowed.");
    }
    return { address: normalizedHost, family: net.isIP(normalizedHost) };
  }

  const records = await lookupFn(normalizedHost, { all: true, verbatim: true });
  if (!records?.length) throw new Error("Hostname did not resolve.");
  for (const record of records) {
    if (!isPublicIp(record.address)) {
      throw new Error("Hostname resolves to a private or reserved network address.");
    }
  }
  return records[0];
}

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return value == null ? "" : String(value);
  }
  const raw = headers[String(name).toLowerCase()] ?? headers[name];
  if (Array.isArray(raw)) return raw.join(", ");
  return raw == null ? "" : String(raw);
}

export function decodeHttpBody(buffer, headers, maxBytes = MAX_BODY_BYTES) {
  const source = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ""), "utf8");
  const encoding = headerValue(headers, "content-encoding").toLowerCase();
  const type = headerValue(headers, "content-type").toLowerCase();
  const gzipMagic = source.length >= 2 && source[0] === 0x1f && source[1] === 0x8b;
  const opts = { maxOutputLength: maxBytes + 1 };
  let decoded = source;
  try {
    if (/\bbr\b/.test(encoding)) decoded = zlib.brotliDecompressSync(source, opts);
    else if (encoding.includes("gzip") || encoding.includes("x-gzip") || type.includes("application/gzip") || gzipMagic) {
      decoded = zlib.gunzipSync(source, opts);
    } else if (encoding.includes("deflate")) {
      try {
        decoded = zlib.inflateSync(source, opts);
      } catch {
        decoded = zlib.inflateRawSync(source, opts);
      }
    }
  } catch (error) {
    if (error?.code === "ERR_BUFFER_TOO_LARGE") throw new Error("Response body too large.");
    if (!gzipMagic && !encoding) throw error;
    decoded = source;
  }
  if (decoded.length > maxBytes) throw new Error("Response body too large.");
  return decoded.toString("utf8");
}

function requestOnce(url, addressRecord, { timeoutMs, headers, maxBytes }) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    let settled = false;
    let stopped = false;
    let deadlineTimer;

    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      fn();
    };

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: {
          "Accept-Encoding": "gzip, deflate, br",
          Accept: "*/*",
          ...headers,
        },
        servername: url.protocol === "https:" ? url.hostname : undefined,
        lookup(_hostname, options, callback) {
          const record = { address: addressRecord.address, family: addressRecord.family };
          if (options?.all) {
            callback(null, [record]);
            return;
          }
          callback(null, record.address, record.family);
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish(() => resolve({ status, headers: res.headers, body: Buffer.alloc(0) }));
          return;
        }

        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          if (stopped) return;
          size += chunk.length;
          if (size > maxBytes) {
            stopped = true;
            req.destroy(new Error("Response body too large."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (stopped) return;
          finish(() => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        res.on("error", (error) => {
          stopped = true;
          finish(() => reject(error));
        });
        res.on("aborted", () => {
          stopped = true;
          finish(() => reject(new Error("Response aborted before completion.")));
        });
        res.on("close", () => {
          if (!res.complete) {
            stopped = true;
            finish(() => reject(new Error("Response closed before completion.")));
          }
        });
      }
    );

    deadlineTimer = setTimeout(() => req.destroy(new Error("Request timed out.")), timeoutMs);
    if (typeof deadlineTimer.unref === "function") deadlineTimer.unref();
    req.setTimeout(timeoutMs, () => req.destroy(new Error("Request timed out.")));
    req.on("error", (error) => finish(() => reject(error)));
    req.end();
  });
}

function headersObject(headers) {
  return {
    get(name) {
      return headerValue(headers, name) || null;
    },
  };
}

function responseBody(response) {
  if (Buffer.isBuffer(response?.body)) return response.body;
  if (Buffer.isBuffer(response?.text)) return response.text;
  return Buffer.from(String(response?.text ?? ""), "utf8");
}

function locationHeader(headers) {
  if (!headers) return "";
  const raw = typeof headers.get === "function"
    ? headers.get("location")
    : headers.location ?? headers.Location;
  if (Array.isArray(raw)) return raw[0] ? String(raw[0]) : "";
  return raw == null ? "" : String(raw);
}

async function withDeadline(promise, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Request timed out.");
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Request timed out.")), remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function safeFetchText(
  rawUrl,
  {
    timeoutMs = 7000,
    headers = {},
    maxRedirects = MAX_REDIRECTS,
    maxBytes = MAX_BODY_BYTES,
    lookupFn = dns.lookup,
    requestFn = requestOnce,
  } = {}
) {
  let current = validateHttpUrl(rawUrl);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Invalid request timeout.");
  if (!Number.isFinite(maxBytes) || maxBytes < 1) throw new Error("Invalid response size limit.");
  const deadline = Date.now() + timeoutMs;

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    if (deadline - Date.now() <= 0) throw new Error("Request timed out.");

    const literal = hostLiteral(current.hostname);
    if (net.isIP(literal) && !isPublicIp(literal)) {
      throw new Error("Private or reserved network addresses are not allowed.");
    }
    if (current.port && !["80", "443"].includes(current.port)) {
      throw new Error("Only standard web ports are allowed.");
    }

    const address = await withDeadline(resolvePublicAddress(current.hostname, lookupFn), deadline);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Request timed out.");

    const response = await withDeadline(
      requestFn(current, address, { timeoutMs: remaining, headers, maxBytes }),
      deadline
    );

    const status = response.status;
    const location = locationHeader(response.headers);
    if (status >= 300 && status < 400 && location) {
      if (redirectCount >= maxRedirects) throw new Error("Too many redirects.");
      const next = validateHttpUrl(new URL(location, current));
      if (current.protocol === "https:" && next.protocol !== "https:") {
        throw new Error("HTTPS downgrade is not allowed.");
      }
      current = next;
      continue;
    }

    const text = decodeHttpBody(responseBody(response), response.headers, maxBytes);
    return {
      ok: status >= 200 && status < 300,
      status,
      text,
      headers: headersObject(response.headers),
      finalUrl: current.href,
    };
  }

  throw new Error("Too many redirects.");
}
