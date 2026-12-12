export const PUBLIC_BODY_MAX_BYTES = 4096;
export const BRAND_MAX_CHARS = 80;
export const URL_MAX_CHARS = 2048;

export function clipText(value, max) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export async function readCappedJson(request, maxBytes = PUBLIC_BODY_MAX_BYTES) {
  const declared = request?.headers?.get?.("content-length");
  if (declared !== null && declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    return { error: "too_large" };
  }
  const reader = request.body?.getReader?.();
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
    try {
      reader.releaseLock();
    } catch {
      /* already released or cancelled */
    }
  }
}

export function parseScanBody(text) {
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "invalid" };
    if (typeof body.url !== "string" || body.url.length > URL_MAX_CHARS || !body.url.trim()) {
      return { error: "invalid" };
    }
    return { body: { url: body.url.trim() } };
  } catch {
    return { error: "invalid" };
  }
}

export function parseVisibilityBody(text) {
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "invalid" };
    if (typeof body.url !== "string" || body.url.length > URL_MAX_CHARS || !body.url.trim()) {
      return { error: "invalid" };
    }
    if (body.brand != null && typeof body.brand !== "string" && typeof body.brand !== "number") {
      return { error: "invalid" };
    }
    return { body: { url: body.url.trim(), brand: clipText(body.brand, BRAND_MAX_CHARS) } };
  } catch {
    return { error: "invalid" };
  }
}
