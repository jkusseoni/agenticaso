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

function checkDetail(issue) {
  const status = issue.evidence?.status;
  const result = Number.isInteger(status) && status >= 100 && status <= 599
    ? `HTTP ${status}` : "no confirmed HTTP status";
  if (issue.id === "sitemap_missing") {
    return `/sitemap.xml returned ${result}. The scan could not confirm a sitemap with an absolute URL in a loc element.`;
  }
  if (issue.id !== "robots_unverified") return "";
  const reason = new Map([
    ["html_response", "The response looked like HTML."],
    ["unexpected_redirect", "The redirect ended at an unexpected path."],
    ["robots_directives_not_verified", "The scan could not confirm crawler directives."],
    ["http_error", "The fetch failed."],
  ]).get(issue.evidence?.verificationReason);
  return `/robots.txt returned ${result}. ${reason || "Crawler permissions remain unknown."}`;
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
  const notes = [];
  if (findings.length === 4) notes.push("The overall score is the rounded average of the four areas.");
  const signals = report.evidence?.checks?.saasConversion;
  if (signals) {
    const found = Object.entries({
      pricingMention: "pricing text", pricingLink: "pricing link", trialMention: "trial text",
      signupLink: "signup link", softwareSchema: "software markup",
    }).filter(([key]) => signals[key] === true).map(([, label]) => label);
    notes.push("For SaaS, Bought measures visible signup and pricing signals and is capped at 55/100." +
      (found.length ? ` Detected ${found.join(", ")}.` : ""));
  }
  const subject = `Agenticaso technical readiness report - ${domain}`;

  const text = [
    "AGENTICASO - TECHNICAL READINESS REPORT",
    `Website: ${domain}`,
    `Overall score: ${score}/100`,
    "",
    ...notes,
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
          const detail = checkDetail(issue);
          if (detail) lines.push(detail);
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
  ${notes.map(note => `<p>${escapeHtml(note)}</p>`).join("")}
  <h3>Four Readiness Areas</h3>
  ${findings.map((finding) => `<div style="padding:12px 0;border-bottom:1px solid #ddd"><strong>${escapeHtml(finding.t)}: ${Math.round(finding.score)}/100</strong><p>${escapeHtml(finding.note)}</p></div>`).join("")}
  <h3>Issues and Recommended Fixes</h3>
  ${issues.length
    ? issues.map((issue) => `<div style="padding:12px 0;border-bottom:1px solid #ddd"><strong>${escapeHtml(issue.problem)}</strong><p>Severity: ${escapeHtml(issue.severity)}</p>${checkDetail(issue) ? `<p>${escapeHtml(checkDetail(issue))}</p>` : ""}${cleanText(issue.fix) ? `<p><strong>Fix:</strong> ${escapeHtml(issue.fix)}</p>` : ""}</div>`).join("")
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
