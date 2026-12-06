// Public scan endpoint: SSRF-guarded scanner with a durable per-IP limit.
import { scanStore } from "../../../lib/scan/scan.js";
import { readPublicScanBody } from "../../../lib/scan/public-guard.js";
import { getPrisma } from "../../../lib/db/prisma.js";
import { PUBLIC_SCAN_PER_HOUR, consumeRequestRateLimit } from "../../../lib/api/request-rate-limit.js";

export const runtime = "nodejs";
export const maxDuration = 30;

export const publicScanDeps = {
  getPrisma,
  consumeRequestRateLimit,
  scanStore,
};

export async function POST(req) {
  try {
    const rate = await publicScanDeps.consumeRequestRateLimit(publicScanDeps.getPrisma(), {
      request: req,
      action: "public_scan",
      limit: PUBLIC_SCAN_PER_HOUR,
    });
    if (!rate.ok) {
      return Response.json(
        { error: rate.unavailable ? "Scan is temporarily unavailable." : "Too many scans. Please try again later." },
        { status: rate.unavailable ? 503 : 429 }
      );
    }
    const parsed = await readPublicScanBody(req);
    if (parsed.error === "too_large") {
      return Response.json({ error: "Request body too large." }, { status: 413 });
    }
    if (parsed.error) {
      return Response.json({ error: "Provide a valid website URL." }, { status: 422 });
    }
    const result = await publicScanDeps.scanStore(parsed.body.url);
    return Response.json(result, { status: result?.error ? 422 : 200 });
  } catch {
    return Response.json({ error: "Scan failed. Please try again." }, { status: 500 });
  }
}
