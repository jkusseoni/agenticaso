import { mapTechnicalReadinessReport } from "./transform.js";

export async function readDashboardReports({ id, signal, request = fetch } = {}) {
  const detail = id !== undefined;
  const path = detail ? "/" + encodeURIComponent(id) : "?limit=20";
  try {
    const response = await request("/api/technical-reports" + path, { signal, cache: "no-store" });
    if (response.status === 401) return { status: "expired" };
    if (!response.ok) return { status: "unavailable" };
    const data = await response.json();
    const rows = detail ? [data.report] : data.reports;
    if (!Array.isArray(rows) || rows.some(row => !row?.id || (detail && row.id !== id))) {
      return { status: "unavailable" };
    }
    return { status: "ready", reports: rows.map(mapTechnicalReadinessReport) };
  } catch {
    return { status: "unavailable" };
  }
}
