import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 2_000_000;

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
// IPv4-mapped, IPv4-translated, and NAT64 — are rejected by the allowlist
// rather than by a denylist alone.
const ipv6GlobalUnicast = new net.BlockList();
ipv6GlobalUnicast.addSubnet("2000::", 3, "ipv6");

// Non-globally-reachable or unsafe special-purpose ranges inside 2000::/3,
// plus the explicit ranges required even when they sit outside that prefix.
// 2001::/23 is rejected as a whole. That also blocks more-specific IANA
// assignments inside it (Teredo, benchmarking, ORCHIDv1, AMT, AS112-v6, and
// other special-purpose prefixes) instead of trying to except them.
const ipv6Unsafe = new net.BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:20::", 28], // ORCHIDv2, outside 2001::/23 and not globally reachable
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

async function resolvePublicAddress(hostname, lookupFn = dns.lookup) {
  const normalizedHost =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  if (net.isIP(normalizedHost)) {
    if (!isPublicIp(normalizedHost)) {
      throw new Error("Private or reserved network addresses are not allowed.");
    }
    return {
      address: normalizedHost,
      family: net.isIP(normalizedHost),
    };
  }

  const records = await lookupFn(normalizedHost, {
    all: true,
    verbatim: true,
  });

  if (!records?.length) {
    throw new Error("Hostname did not resolve.");
  }

  for (const record of records) {
    if (!isPublicIp(record.address)) {
      throw new Error("Hostname resolves to a private or reserved network address.");
    }
  }

  return records[0];
}

function headerValue(headers, name) {
  if (!headers) return "";
  const key = String(name).toLowerCase();
  if (typeof headers.get === "function") {
    const value = headers.get(name) ?? headers.get(key);
    if (Array.isArray(value)) return value.join(", ");
    return value == null ? "" : String(value);
  }
  for (const [headerName, headerVal] of Object.entries(headers)) {
    if (String(headerName).toLowerCase() !== key) continue;
    if (Array.isArray(headerVal)) return headerVal.join(", ");
    return headerVal == null ? "" : String(headerVal);
  }
  return "";
}

function contentEncodingTokens(headers) {
  return headerValue(headers, "content-encoding")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

function mergeRequestHeaders(headers) {
  const src = headers && typeof headers === "object" ? headers : {};
  const hasAcceptEncoding = Object.keys(src).some(
    (key) => String(key).toLowerCase() === "accept-encoding"
  );
  const defaults = { Accept: "*/*" };
  if (!hasAcceptEncoding) defaults["Accept-Encoding"] = "gzip, deflate, br";
  return { ...defaults, ...src };
}

function decodeHttpBody(buffer, headers, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes < 1) {
    throw new Error("Invalid response size limit.");
  }

  const source = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (source.length > maxBytes) {
    throw new Error("Response body too large.");
  }

  const tokens = contentEncodingTokens(headers);
  if (tokens.length === 0 || (tokens.length === 1 && tokens[0] === "identity")) {
    return source.toString("utf8");
  }

  if (tokens.length !== 1) {
    throw new Error("Unsupported content encoding.");
  }

  const encoding = tokens[0];
  const opts = { maxOutputLength: maxBytes + 1 };
  let decoded;

  try {
    if (encoding === "br") {
      decoded = zlib.brotliDecompressSync(source, opts);
    } else if (encoding === "gzip" || encoding === "x-gzip") {
      decoded = zlib.gunzipSync(source, opts);
    } else if (encoding === "deflate") {
      try {
        decoded = zlib.inflateSync(source, opts);
      } catch (error) {
        if (error?.code === "ERR_BUFFER_TOO_LARGE") throw error;
        decoded = zlib.inflateRawSync(source, opts);
      }
    } else {
      throw new Error("Unsupported content encoding.");
    }
  } catch (error) {
    if (error?.message === "Unsupported content encoding.") throw error;
    if (error?.message === "Response body too large.") throw error;
    if (error?.code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error("Response body too large.");
    }
    throw new Error("Response body could not be decoded.");
  }

  if (decoded.length > maxBytes) {
    throw new Error("Response body too large.");
  }

  return decoded.toString("utf8");
}

function requestOnce(url, addressRecord, { timeoutMs, headers, maxBytes = MAX_BODY_BYTES }) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    let settled = false;
    let stopped = false;
    let destroyInitiated = false;
    let deadlineTimer;
    const limit = Number.isFinite(maxBytes) && maxBytes >= 1 ? maxBytes : MAX_BODY_BYTES;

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
        headers,
        servername: url.protocol === "https:" ? url.hostname : undefined,
        lookup(_hostname, options, callback) {
          const record = {
            address: addressRecord.address,
            family: addressRecord.family,
          };

          if (options?.all) {
            callback(null, [record]);
            return;
          }

          callback(null, record.address, record.family);
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = headerValue(res.headers, "location");
        if (status >= 300 && status < 400 && location) {
          const snapshot = {
            status,
            headers: res.headers,
            body: Buffer.alloc(0),
          };

          let resClosed = false;
          let reqClosed = false;
          let redirectFailure = null;
          const failRedirect = (error) => {
            if (settled) return;
            if (!redirectFailure) redirectFailure = error;
            finish(() => reject(redirectFailure));
          };
          const maybeSettleRedirect = () => {
            if (settled) return;
            if (redirectFailure) {
              finish(() => reject(redirectFailure));
              return;
            }
            if (resClosed && reqClosed) {
              finish(() => resolve(snapshot));
            }
          };

          const watchClose = (stream, mark) => {
            if (!stream) {
              mark();
              maybeSettleRedirect();
              return;
            }
            const onClose = () => {
              mark();
              maybeSettleRedirect();
            };
            stream.once("close", onClose);
            if (stream.closed === true) onClose();
          };

          res.on("error", (error) => {
            if (settled) return;
            failRedirect(error);
          });
          watchClose(res, () => { resClosed = true; });
          watchClose(req, () => { reqClosed = true; });
          destroyInitiated = true;
          if (typeof res.destroy === "function") res.destroy();
          req.destroy();
          return;
        }

        const chunks = [];
        let size = 0;

        res.on("data", (chunk) => {
          if (stopped) return;

          size += chunk.length;

          if (size > limit) {
            stopped = true;
            req.destroy(new Error("Response body too large."));
            return;
          }

          chunks.push(chunk);
        });

        res.on("end", () => {
          if (stopped) return;
          finish(() => resolve({
            status,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }));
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
          if (!res.complete && !stopped) {
            stopped = true;
            finish(() => reject(new Error("Response closed before completion.")));
          }
        });
      }
    );

    deadlineTimer = setTimeout(() => {
      const timeoutError = new Error("Request timed out.");
      req.destroy(timeoutError);
      finish(() => reject(timeoutError));
    }, timeoutMs);
    if (typeof deadlineTimer.unref === "function") deadlineTimer.unref();

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("Request timed out."));
    });

    req.on("error", (error) => {
      if (settled) return;
      finish(() => reject(error));
    });
    req.end();
  });
}

function headersObject(headers) {
  return {
    get(name) {
      const value = headerValue(headers, name);
      return value === "" ? null : value;
    },
  };
}

function responseTextFromAdapter(response, maxBytes) {
  if (Buffer.isBuffer(response?.body)) {
    return decodeHttpBody(response.body, response.headers, maxBytes);
  }

  const text = response?.text;
  if (typeof text === "string") {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxBytes) {
      throw new Error("Response body too large.");
    }
    return text;
  }

  return decodeHttpBody(Buffer.alloc(0), response?.headers, maxBytes);
}

async function withDeadline(promise, deadline) {
  const remaining = deadline - Date.now();

  if (remaining <= 0) {
    throw new Error("Request timed out.");
  }

  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Request timed out."));
        }, remaining);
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

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Invalid request timeout.");
  }

  if (!Number.isFinite(maxBytes) || maxBytes < 1) {
    throw new Error("Invalid response size limit.");
  }

  const requestHeaders = mergeRequestHeaders(headers);
  const deadline = Date.now() + timeoutMs;

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    if (deadline - Date.now() <= 0) {
      throw new Error("Request timed out.");
    }

    const literalHost = current.hostname.startsWith("[") && current.hostname.endsWith("]")
      ? current.hostname.slice(1, -1)
      : current.hostname;
    if (net.isIP(literalHost) && !isPublicIp(literalHost)) {
      throw new Error("Private or reserved network addresses are not allowed.");
    }

    if (current.port && !["80", "443"].includes(current.port)) {
      throw new Error("Only standard web ports are allowed.");
    }

    const address = await withDeadline(
      resolvePublicAddress(current.hostname, lookupFn),
      deadline
    );

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error("Request timed out.");
    }

    const response = await withDeadline(
      requestFn(current, address, {
        timeoutMs: remaining,
        headers: requestHeaders,
        maxBytes,
      }),
      deadline
    );

    const status = response.status;
    const location = headerValue(response.headers, "location");

    if (status >= 300 && status < 400 && location) {
      if (redirectCount >= maxRedirects) {
        throw new Error("Too many redirects.");
      }

      const next = validateHttpUrl(new URL(location, current));
      if (current.protocol === "https:" && next.protocol !== "https:") {
        throw new Error("HTTPS downgrade is not allowed.");
      }
      current = next;
      continue;
    }

    const text = responseTextFromAdapter(response, maxBytes);
    if (deadline - Date.now() <= 0) {
      throw new Error("Request timed out.");
    }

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
