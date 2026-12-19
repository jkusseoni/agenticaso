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
  const priority = new Map([["high", 0], ["medium", 1], ["low", 2]]);
  const rank = issue => priority.get(cleanText(issue.severity).toLowerCase()) ?? 3;
  const issues = report.issues.filter((issue) => issue && cleanText(issue.problem))
    .sort((a, b) => rank(a) - rank(b)).slice(0, 15);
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

  const heading = "font-size:20px;line-height:1.3;margin:0 0 14px;color:#191838";
  const label = "font-size:12px;font-weight:bold;letter-spacing:1px;text-transform:uppercase";
  const frame = 'role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';
  const cards = issues.map((issue, index) => {
    const detail = checkDetail(issue);
    return `<div style="margin:0 0 14px;border:1px solid #dfdfec;border-radius:10px;padding:16px">
      <div style="${label};color:#814312">${index + 1} &nbsp; / &nbsp; Severity: ${escapeHtml(issue.severity)}</div>
      <h3 style="font-size:17px;margin:6px 0;color:#191838">${escapeHtml(issue.problem)}</h3>
      ${detail ? `<p style="font-size:14px;color:#53536d;margin:6px 0">${escapeHtml(detail)}</p>` : ""}
      ${cleanText(issue.fix) ? `<p style="margin:10px 0 0"><strong style="color:#4432b0">Fix:</strong> ${escapeHtml(issue.fix)}</p>` : ""}
    </div>`;
  }).join("");
  const areas = findings.map(finding => {
    const points = Math.round(finding.score);
    return `<div style="margin:0 0 20px">
      <strong>${escapeHtml(finding.t)}: ${points}/100</strong>
      <table ${frame} aria-hidden="true" style="background:#e9e8f6;margin:6px 0;border-collapse:collapse;table-layout:fixed"><tr>
        ${points ? `<td width="${points}%" style="background:#5140ce;height:6px;line-height:6px;font-size:1px">&nbsp;</td>` : ""}
        ${points < 100 ? `<td width="${100 - points}%" style="height:6px;line-height:6px;font-size:1px">&nbsp;</td>` : ""}
      </tr></table>
      <p style="margin:0;color:#484861;font-size:15px">${escapeHtml(finding.note)}</p>
    </div>`;
  }).join("");
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;background:#f2f3fa;color:#23223e;font:16px/1.5 Arial,sans-serif">
<table ${frame}><tr><td align="center" style="padding:16px 8px">
<table ${frame} align="center" style="text-align:left;max-width:620px;table-layout:fixed;background:#ffffff;overflow-wrap:anywhere;word-break:break-word">
<tr><td bgcolor="#191838" style="padding:24px 20px;color:#ffffff;border-top:5px solid #7965ff">
  <strong style="font-size:21px">Agenticaso</strong>
  <h1 style="${label};color:#d3ccff;margin:22px 0 5px">Technical Readiness Report</h1>
  <div style="font-size:22px;font-weight:bold">${escapeHtml(domain)}</div>
  <p style="font-size:46px;line-height:1.2;margin:12px 0;font-weight:bold">${score}<span style="font-size:20px;color:#d3ccff">/100</span></p>
  <p style="margin:0">${escapeHtml(verdict)}</p>
</td></tr>
<tr><td style="padding:24px 20px 8px">
  <h2 style="${heading}">Issues and Recommended Fixes</h2>
  ${cards || "<p>No specific issues were present in this limited scan.</p>"}
</td></tr>
<tr><td style="padding:12px 20px 20px">
  <h2 style="${heading}">Four Readiness Areas</h2>
  ${areas}
  ${notes.map(note => `<p style="color:#53536d;font-size:14px;margin:6px 0">${escapeHtml(note)}</p>`).join("")}
</td></tr>
<tr><td bgcolor="#eaeaf6" style="padding:20px;font-size:14px;color:#43435b">
  <h2 style="${label};margin:0">Scan Limitations</h2>
  <p>${escapeHtml(scanScope)}</p><p>${escapeHtml(DISCLAIMER)}</p>
  <a style="color:#3929a8;font-weight:bold" href="https://agenticaso.com">Agenticaso</a>
</td></tr></table>
</td></tr></table>
</body></html>`;

  return { subject, text, html };
}
