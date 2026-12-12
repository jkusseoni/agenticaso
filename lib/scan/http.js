import { getPrisma } from "../db/prisma.js";
import { PUBLIC_SCAN_PER_HOUR, consumeRequestRateLimit } from "../api/request-rate-limit.js";
import { parseScanBody, readCappedJson, PUBLIC_BODY_MAX_BYTES } from "../http/read-json.js";
import { scanStore } from "./scan.js";

export async function handlePublicScan(req, deps = {}) {
  const read = deps.readCappedJson || readCappedJson;
  const parse = deps.parseScanBody || parseScanBody;
  const limit = deps.consumeRequestRateLimit || consumeRequestRateLimit;
  const resolveDb = deps.getPrisma || getPrisma;
  const scan = deps.scanStore || scanStore;

  const capped = await read(req, PUBLIC_BODY_MAX_BYTES);
  if (capped.error === "too_large") {
    return Response.json({ error: "Request body too large." }, { status: 413 });
  }
  if (capped.error) {
    return Response.json({ error: "Provide a valid website URL." }, { status: 422 });
  }
  const parsed = parse(capped.text);
  if (parsed.error) {
    return Response.json({ error: "Provide a valid website URL." }, { status: 422 });
  }

  const db = resolveDb();
  const rate = await limit(db, {
    request: req,
    action: "public_scan",
    limit: deps.limit || PUBLIC_SCAN_PER_HOUR,
  });
  if (!rate.ok) {
    return Response.json(
      { error: rate.unavailable ? "Scan is temporarily unavailable." : "Too many scans. Please try again later." },
      { status: rate.unavailable ? 503 : 429, headers: rate.limited ? { "retry-after": "3600" } : undefined }
    );
  }

  try {
    const result = await scan(parsed.body.url);
    return Response.json(result, { status: result?.error ? 422 : 200 });
  } catch {
    return Response.json({ error: "Scan failed. Please try again." }, { status: 500 });
  }
}
