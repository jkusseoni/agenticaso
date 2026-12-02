import { rejectUntrustedSessionMutation } from "@/lib/api/session-mutation";
import { consumeHashedRateLimit } from "@/lib/api/request-rate-limit";
import { validateStoreUrl } from "@/lib/ai/audit";
import { isDatabaseConfigured } from "@/lib/db";
import { requireClerkUser } from "@/lib/db/auth-gate";
import { scanStore } from "@/lib/scan/scan";
import { handleTechnicalReportList, handleTechnicalReportPost } from "@/lib/technical-report/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const technicalReportDeps = {
  requireClerkUser,
  isDatabaseConfigured,
  validateStoreUrl,
  consumeHashedRateLimit,
  scanStore,
  rejectUntrustedSessionMutation,
};

export async function GET(request) {
  return handleTechnicalReportList(request, technicalReportDeps);
}

export async function POST(request) {
  return handleTechnicalReportPost(request, technicalReportDeps);
}
