// Public scan. SSRF-guarded fetch, 4 KB body cap, durable per-IP limit.
// The limiter uses the existing Postgres database (RequestRateBucket) and
// fails closed when that table or DATABASE_URL is unavailable.

import { handlePublicScan } from "../../../lib/scan/http.js";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(req) {
  return handlePublicScan(req);
}
