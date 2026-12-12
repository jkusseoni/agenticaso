// app/api/visibility/route.js
// Thin Node.js route. Production POST never accepts crawl/chat overrides.

import { handleVisibilityPost } from "../../../lib/visibility/handler.js";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req) {
  return handleVisibilityPost(req);
}
