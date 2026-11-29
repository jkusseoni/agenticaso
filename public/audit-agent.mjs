const form = document.querySelector("form");
const input = document.querySelector("#url");
const button = form.querySelector("button");
const status = document.querySelector("#status");
const report = document.querySelector("#report");
const history = new Map();
const rank = { high: 0, medium: 1, low: 2 };

function line(parent, tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  parent.append(element);
  return element;
}

function verified(issue, scan) {
  const checks = scan.evidence.checks;
  if (issue.id === "robots_unverified") return checks.robots?.verificationReason === "verified";
  if (issue.id === "sitemap_missing") return checks.sitemap?.validXmlSignals === true;
  if (!issue.evidence?.scannedUrls) return false;
  const signal = { product_schema_missing: "product", offer_schema_missing: "offer", rating_schema_missing: "rating" }[issue.id];
  return checks.productPages?.some(page => page.reachable && issue.evidence.scannedUrls.includes(page.url) && page.schema?.[signal]);
}

function render(scan, previous) {
  report.replaceChildren();
  line(report, "h2", scan.clean + " · " + scan.total + "/100");
  line(report, "p", scan.scanScope);
  line(report, "p", scan.findings.map(item => item.t + " " + item.score).join(" · "));
  if (previous) {
    line(report, "h2", "Changes since the previous audit");
    const before = new Set(previous.issues.map(issue => issue.id));
    const after = new Set(scan.issues.map(issue => issue.id));
    for (const issue of previous.issues) {
      const result = after.has(issue.id) ? "Still observed" : verified(issue, scan) ? "Fix verified" : "No longer reported · verify manually";
      line(report, "p", result + " — " + issue.id);
    }
    for (const issue of scan.issues.filter(issue => !before.has(issue.id))) line(report, "p", "New finding — " + issue.id);
    if (!before.size && !after.size) line(report, "p", "Neither sample produced findings.");
  }
  line(report, "h2", "Prioritized fixes");
  if (!scan.issues.length) line(report, "p", "No issues flagged in this sample.");
  for (const issue of [...scan.issues].sort((a,b) => rank[a.severity] - rank[b.severity])) {
    const card = line(report, "article", "");
    line(card, "h3", issue.problem);
    line(card, "p", issue.severity.toUpperCase() + " · " + issue.pillar);
    line(card, "p", issue.fix);
    const detail = line(card, "details", "");
    line(detail, "summary", "Inspect evidence");
    line(detail, "pre", JSON.stringify(issue.evidence, null, 2));
  }
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (button.disabled) return;
  const url = new URL(input.value);
  if (!["https:", "http:"].includes(url.protocol)) {
    status.textContent = "Enter an HTTP or HTTPS website URL.";
    return;
  }
  url.hash = "";
  button.disabled = true;
  report.replaceChildren();
  status.textContent = "Checking public pages and discovery signals…";
  try {
    const response = await fetch("/api/scan", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({url: url.href})
    });
    if (response.status === 429) throw new Error("Scan limit reached. Try again later.");
    const scan = await response.json();
    if (!response.ok || !Array.isArray(scan.issues) || !Array.isArray(scan.findings) || !scan.evidence?.checks) {
      throw new Error(typeof scan.error === "string" ? scan.error : "Could not complete this audit.");
    }
    render(scan, history.get(url.href));
    history.set(url.href, scan);
    status.textContent = "Audit complete. Run again in this tab to compare the same URL.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
