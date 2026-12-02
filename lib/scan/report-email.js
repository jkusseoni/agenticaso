const DISCLAIMER =
  "This report checks selected public technical signals. It does not verify AI recommendations, purchases, sales or checkout success.";

function cleanText(value) {
  return String(value ?? "").replace(/[\r\n\t]+/g, " ").trim();
}

function escapeHtml(value) {
  return cleanText(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function finiteScore(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

export function buildScanReportEmail(report) {
  if (!report || report.error || !finiteScore(report.total) || !Array.isArray(report.findings) || !Array.isArray(report.issues)) {
    throw new Error("Invalid scan report");
  }

  const domain = cleanText(report.clean).slice(0, 253);
  const score = Math.round(report.total);
  const findings = report.findings.filter((finding) => finding && finiteScore(finding.score) && cleanText(finding.t)).slice(0, 4);
  const issues = report.issues.filter((issue) => issue && cleanText(issue.problem)).slice(0, 15);
  const verdict = cleanText(report.verdict);
  const scanScope = cleanText(report.scanScope);
  const subject = `Agenticaso technical readiness report - ${domain}`;

  const text = [
    "AGENTICASO - TECHNICAL READINESS REPORT",
    `Website: ${domain}`,
    `Overall score: ${score}/100`,
    "",
    "FOUR READINESS AREAS",
    ...findings.map((finding) => `${cleanText(finding.t)}: ${Math.round(finding.score)}/100\n${cleanText(finding.note)}`),
    "",
    "ISSUES AND RECOMMENDED FIXES",
    ...(issues.length
      ? issues.map((issue, index) => {
          const lines = [
            `${index + 1}. ${cleanText(issue.problem)}`,
            `Severity: ${cleanText(issue.severity)}`,
          ];
          const fix = cleanText(issue.fix);
          if (fix) lines.push(`Fix: ${fix}`);
          return lines.join("\n");
        })
      : ["No specific issues were present in this limited scan."]),
    "",
    "VERDICT",
    verdict,
    "",
    "SCAN LIMITATIONS",
    scanScope,
    "",
    DISCLAIMER,
    "",
    "Agenticaso - https://agenticaso.com",
  ].join("\n");

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8"></head>
<body style="font-family:Arial,sans-serif;color:#20243A;line-height:1.6;max-width:640px;margin:auto;padding:24px">
  <h1>Agenticaso</h1>
  <h2>Technical Readiness Report</h2>
  <p><strong>Website:</strong> ${escapeHtml(domain)}</p>
  <p style="font-size:28px;font-weight:bold">${score}/100</p>
  <h3>Four Readiness Areas</h3>
  ${findings.map((finding) => `<div style="padding:12px 0;border-bottom:1px solid #ddd"><strong>${escapeHtml(finding.t)}: ${Math.round(finding.score)}/100</strong><p>${escapeHtml(finding.note)}</p></div>`).join("")}
  <h3>Issues and Recommended Fixes</h3>
  ${issues.length
    ? issues.map((issue) => `<div style="padding:12px 0;border-bottom:1px solid #ddd"><strong>${escapeHtml(issue.problem)}</strong><p>Severity: ${escapeHtml(issue.severity)}</p>${cleanText(issue.fix) ? `<p><strong>Fix:</strong> ${escapeHtml(issue.fix)}</p>` : ""}</div>`).join("")
    : "<p>No specific issues were present in this limited scan.</p>"}
  <h3>Verdict</h3>
  <p>${escapeHtml(verdict)}</p>
  <h3>Scan Limitations</h3>
  <p>${escapeHtml(scanScope)}</p>
  <p style="font-size:12px;color:#666">${escapeHtml(DISCLAIMER)}</p>
  <p><a href="https://agenticaso.com">Agenticaso</a></p>
</body>
</html>`;

  return { subject, text, html };
}
