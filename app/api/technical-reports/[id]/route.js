import { isDatabaseConfigured } from "@/lib/db";
import { requireClerkUser } from "@/lib/db/auth-gate";
import { handleTechnicalReportRead } from "@/lib/technical-report/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const technicalReportReadDeps = {
  requireClerkUser,
  isDatabaseConfigured,
};

export async function GET(request, ctx) {
  const { id } = await ctx.params;
  return handleTechnicalReportRead(request, technicalReportReadDeps, id);
}
