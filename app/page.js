'use client';
import { NEW_SUBSCRIPTIONS_OPEN } from "@/lib/billing/release.js";
import { topFixes } from "@/lib/scan/top-fixes.js";
import React, { useState, useEffect, useRef, useSyncExternalStore } from "react";
import { SignInButton, UserButton, useAuth, useUser } from "@clerk/nextjs";
import { billingRequestKey, deriveBillingView, ownedRunView, parseBillingStatus } from "@/lib/billing/client-view.js";
import {
  resolveVisibilityResponse,
  classifyVisibilityResponse,
  classifyVisibilityTransportFailure,
  finishVisibilityAttempt,
  loadPendingVisibilityAttempt,
  startVisibilityAttempt,
  visibilityCustomerStatus,
} from "@/lib/billing/visibility-attempt";
import { SiteFooter } from "@/components/site-footer";
import { track } from "@vercel/analytics";
import { notifyChatgptPluginClick } from "@/lib/growth/homepage-click";
import { markTechnicalRequest, renewTechnicalRequest, startTechnicalRequest } from "@/lib/technical-report/client-key";

/*
  Agenticaso — launch-ready single-page app (landing + live agent checker)
  ------------------------------------------------------------------------
  ASO = Agentic Search Optimization. Positioning: everyone optimizes to be the
  ANSWER; Agenticaso makes you the PURCHASE — found, recommended and bought by
  the AI agents your customers now shop with.

  The free scan calls the server-side /api/scan route. Paid AI
  visibility checks use /api/visibility/v2 with a stored idempotency key.
  The legacy /api/visibility route stays closed.
    Found        -> robots.txt (GPTBot/ClaudeBot/PerplexityBot allowed?), feed, sitemap
    Understood   -> schema.org Product/Offer, llms.txt, clean (non-JS-locked) HTML
    Recommended  -> reviews/ratings, entity clarity, comparison-ready copy
    Bought       -> checkout-readiness signals, which are not a completed purchase
*/

const C = {
  paper: "#F5F6FB", ink: "#15152B", muted: "#5B5B78",
  violet: "#5A47F5", violetDeep: "#3A2AC0", teal: "#12B886",
  coral: "#FF6A5A", amber: "#F5A623", card: "#FFFFFF",
  border: "#E7E8F3", dark: "#111024",
};
const DISPLAY = "'Bricolage Grotesque', system-ui, sans-serif";
const BODY = "'Inter', system-ui, sans-serif";
const CHATGPT_PLUGIN_URL = "https://chatgpt.com/plugins/plugin_asdk_app_6aa78c2ecb7c8191b1830cbf6cadbb16";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(onChange) {
  const media = window.matchMedia(REDUCED_MOTION_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function getReducedMotionSnapshot() {
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

function getReducedMotionServerSnapshot() {
  return false;
}

const LADDER = [
  { k: "SEO", d: "Search visibility", old: true },
  { k: "GEO", d: "Citations in AI answers", old: true },
  { k: "AEO", d: "Answer visibility", old: true },
  { k: "ASO", d: "Technical readiness", old: false },
];
const STATS = [
  { n: "Found", l: "Check whether AI crawlers can discover your store" },
  { n: "Understood", l: "Inspect product information and structured data" },
  { n: "Recommended", l: "Identify signals that help agents evaluate products" },
  { n: "Bought", l: "Review purchase-path and checkout-readiness signals" },
];
const PILLARS = [
  { key: "discover", i: "🔍", t: "Found", q: "Can agents crawl & index you?", d: "We check robots.txt, sitemap format and public discovery signals. Actual indexing can vary." },
  { key: "understand", i: "🧩", t: "Understood", q: "Do agents understand your products?", d: "We look for page descriptions and structured data that explain your software or products." },
  { key: "recommend", i: "⭐", t: "Recommended", q: "What comparison signals are visible?", d: "We look for reviews, specifications and other comparison signals. We do not test actual AI recommendations." },
  { key: "transact", i: "🛒", t: "Bought", q: "Are signup or checkout paths visible?", d: "Checkout-readiness signals are inspected. A signal is not proof that an agent completed a purchase." },
];
const STEPS = [
  { n: "01", t: "Audit", d: "Enter a public website URL to get a technical readiness score and a list of issues. No payment is required." },
  { n: "02", t: "Optimize", d: "Review evidence-backed suggestions for feeds, schema, llms.txt, and comparison copy. Nothing is applied to your site automatically." },
  { n: "03", t: "Recheck", d: "Request your report by email, then run another free check after you make changes." },
];
const SCAN_STEPS = [
  "Checking whether the site can be fetched…",
  "Reading public technical signals…",
  "Looking for structured product information…",
  "Recording readiness signals. This is not an AI recommendation test.",
];

function scoreColor(s){return s>=70?C.teal:s>=45?C.amber:C.coral;}


function readReturnedSite() {
  const token = new URLSearchParams(window.location.search).get("url") || "";
  const clean = token.trim().replace(/^https?:\/\//i, "").split("/")[0].slice(0, 200);
  return /^[A-Za-z0-9._:-]+$/.test(clean) ? clean : "";
}

export default function Agenticaso() {
  const [view, setView] = useState("landing");
  const returnedSite = useSyncExternalStore(() => () => {}, readReturnedSite, () => "");
  const [typedUrl, setTypedUrl] = useState(null);
  const url = typedUrl == null ? returnedSite : typedUrl;
  const setUrl = setTypedUrl;
  const [step, setStep] = useState(0);
  const [report, setReport] = useState(null);
  const reduce = useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    getReducedMotionServerSnapshot,
  );
  const [err, setErr] = useState(null);
  const inputRef = useRef(null);
  const timers = useRef([]);

  const run = async () => {
    if (!url.trim()) { focusInput(); return; }
    timers.current.forEach(clearTimeout);
    setErr(null); setView("scanning"); setStep(0);
    window.scrollTo({ top: 0, behavior: "smooth" });
    const per = reduce ? 250 : 850;
    SCAN_STEPS.forEach((_, i) => timers.current.push(setTimeout(() => setStep(i), i * per)));
    const minWait = new Promise((r) => setTimeout(r, reduce ? 500 : SCAN_STEPS.length * per));
    try {
      const res = await fetch("/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = await res.json();
      await minWait;
      if (!res.ok || data.error) { setErr(data.error || "Couldn't scan that site."); setView("error"); return; }
      setReport(data); setView("report");
    } catch (e) {
      await minWait;
      setErr("We couldn't reach that site. Check the URL and try again.");
      setView("error");
    }
  };
  const focusInput = () => { window.scrollTo({ top: 0, behavior: "smooth" }); setTimeout(() => inputRef.current?.focus(), 300); };
  const reset = () => { setView("landing"); setReport(null); setStep(0); };

  return (
    <div style={{ background: C.paper, color: C.ink, fontFamily: BODY, overflowX: "hidden" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400;12..96,600;12..96,800&family=Inter:wght@400;500;600&display=swap');
        * { box-sizing: border-box; margin: 0; }
        html { scroll-behavior: smooth; }
        .wrap { max-width: 1120px; margin: 0 auto; padding: 0 24px; }
        .btn:focus-visible, a:focus-visible, input:focus-visible { outline: 3px solid ${C.violet}; outline-offset: 3px; border-radius: 8px; }
        .hero-grid { display: grid; grid-template-columns: 1.02fr .98fr; gap: 44px; align-items: center; }
        .stats-grid { display: grid; grid-template-columns: repeat(4,1fr); gap: 20px; }
        .pill-grid, .rep-pill { display: grid; grid-template-columns: repeat(4,1fr); gap: 14px; }
        .rep-pill { grid-template-columns: 1fr 1fr; }
        .step-grid { display: grid; grid-template-columns: repeat(3,1fr); gap: 20px; }
        .ladder { display: flex; align-items: stretch; gap: 10px; }
        @keyframes rise { from{opacity:0;transform:translateY(16px)} to{opacity:1;transform:translateY(0)} }
        @keyframes glow { 0%,100%{box-shadow:0 0 0 0 rgba(90,71,245,0)} 50%{box-shadow:0 0 0 6px rgba(90,71,245,.12)} }
        @keyframes check { from{stroke-dashoffset:24} to{stroke-dashoffset:0} }
        @keyframes beam { 0%{transform:translateY(-100%)} 100%{transform:translateY(400%)} }
        @keyframes dash { to { stroke-dashoffset: var(--off); } }
        .rise { animation: rise .6s ease both; }
        @media (max-width: 860px){
          .hero-grid{grid-template-columns:1fr;gap:30px}
          .stats-grid{grid-template-columns:repeat(2,1fr)}
          .pill-grid,.rep-pill{grid-template-columns:1fr 1fr}
          .step-grid{grid-template-columns:1fr}
          .ladder{flex-wrap:wrap}
          nav .wrap{flex-wrap:wrap;height:auto!important;min-height:66px;justify-content:center!important;gap:8px;padding-block:8px}
          .nav-links{display:none!important}
          .h1{font-size:38px!important}
          .score-row{grid-template-columns:1fr!important;text-align:center}
        }
        @media (prefers-reduced-motion: reduce){ .rise{animation:none} }
      `}</style>

      <link rel="canonical" href={appSchema.url} />
      <meta property="og:url" content={appSchema.url} />
      <meta property="og:type" content="website" />
      <meta property="og:title" content="Free AI Agent Readiness Check | Agenticaso" />
      <meta property="og:description" content="Check crawler access, structured data and website navigation. Get a score and practical fixes without signing in." />
      <Nav onCTA={focusInput} />

      {view === "landing" && (
        <>
          <Hero url={url} setUrl={setUrl} run={run} inputRef={inputRef} />
          <Ladder />
          <Stats />
          <Pillars />
          <Steps />
          <Proof />
          <ScanQuestions />
          <FinalCTA onCTA={focusInput} />
        </>
      )}
      {view === "scanning" && <Scanning step={step} clean={report?.clean} />}
      {view === "report" && report && <Report report={report} reset={reset} />}
      {view === "error" && (
        <section className="wrap" style={{ padding: "80px 24px", textAlign: "center", minHeight: "50vh" }}>
          <div style={{ fontSize: 40, marginBottom: 16 }}>🤔</div>
          <h2 style={{ fontFamily: "'Bricolage Grotesque',sans-serif", fontWeight: 800, fontSize: 26, marginBottom: 10 }}>Couldn&apos;t scan that</h2>
          <p style={{ color: "#5B5B78", maxWidth: 420, margin: "0 auto 22px" }}>{err}</p>
          <button onClick={reset} className="btn" style={{ padding: "11px 18px", borderRadius: 11, border: "1.5px solid #E7E8F3", background: "#fff", cursor: "pointer", fontWeight: 600 }}>← Try another store</button>
        </section>
      )}

      <Footer />
    </div>
  );
}

function Logo() {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
      <div style={{ width: 32, height: 32, borderRadius: 9, background: `linear-gradient(135deg,${C.violet},${C.violetDeep})`, display: "grid", placeItems: "center", color: "#fff", fontWeight: 800, fontFamily: DISPLAY, fontSize: 17 }}>a</div>
      <span style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 19, letterSpacing: -0.3 }}>Agenticaso</span>
    </div>
  );
}
function Nav({ onCTA }) {
  const { isSignedIn } = useAuth();
  const linkBtn = { fontSize: 14.5, color: C.ink, background: "none", border: "none", cursor: "pointer", fontFamily: BODY, padding: 0 };
  return (
    <nav style={{ borderBottom: `1px solid ${C.border}`, background: "rgba(245,246,251,.85)", backdropFilter: "blur(8px)", position: "sticky", top: 0, zIndex: 50 }}>
      <div className="wrap" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", height: 66 }}>
        <Logo />
        <div className="nav-links" style={{ display: "flex", alignItems: "center", gap: 26, fontSize: 14.5, color: C.muted }}>
          <a href="/pricing" style={{ color: C.muted, textDecoration: "none" }}>Pricing</a>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          {isSignedIn ? (
            <>
              <a href="/dashboard" style={linkBtn}>Dashboard</a>
              <UserButton />
            </>
          ) : (
            <>
              <SignInButton mode="modal">
                <button type="button" style={linkBtn}>Login</button>
              </SignInButton>
              <a href="/sign-up" style={{ ...linkBtn, textDecoration: "none" }}>Sign up</a>
            </>
          )}
          <button className="btn" onClick={onCTA} style={btn(true)}>Free agent report</button>
        </div>
      </div>
    </nav>
  );
}

const appSchema = {
  "@context": "https://schema.org",
  "@type": "WebApplication",
  name: "Agenticaso",
  url: "https://agenticaso.com/",
  applicationCategory: "BusinessApplication",
  operatingSystem: "Web browser",
  description: "Check a public website for AI crawler access, structured data and purchase paths. Get a free technical readiness report.",
  publisher: { "@type": "Organization", name: "Agenticaso", url: "https://agenticaso.com/" },
};

function Hero({ url, setUrl, run, inputRef }) {
  return (
    <header className="wrap" style={{ padding: "64px 24px 56px" }}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(appSchema).replace(/</g, "\\u003c") }} />
      <div className="hero-grid">
        <div className="rise">
          <Chip>Free AI readiness check</Chip>
          <h1 className="h1" style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 50, lineHeight: 1.03, letterSpacing: -1.5, margin: "20px 0 16px" }}>
            Can AI agents read<br />
            <span style={{ background: `linear-gradient(115deg,${C.violet},${C.teal})`, WebkitBackgroundClip: "text", WebkitTextFillColor: "transparent" }}>your store?</span>
          </h1>
          <p style={{ fontSize: 16.5, color: C.muted, lineHeight: 1.55, maxWidth: 460, marginBottom: 22 }}>
            Enter a public website or store URL. Get a score out of 100, see what the scan found and find out what to fix first.
          </p>
          <form aria-label="Free website scan" onSubmit={(event) => { event.preventDefault(); run(); }} style={{ display: "flex", gap: 10, flexWrap: "wrap", maxWidth: 470, marginBottom: 12 }}>
            <input ref={inputRef} value={url} onChange={(e) => setUrl(e.target.value)} required title="Enter a website address, such as example.com" pattern=".*\S.*" inputMode="url" enterKeyHint="go" autoCapitalize="none" spellCheck={false} placeholder="example.com" aria-label="Your store URL" aria-describedby="scan-info"
              style={{ flex: "1 1 210px", minWidth: 0, padding: "13px 16px", borderRadius: 12, border: `1.5px solid ${C.border}`, fontSize: 15, fontFamily: BODY, background: "#fff", color: C.ink }} />
            <button type="submit" className="btn" style={{ ...btn(true), whiteSpace: "nowrap", padding: "13px 20px" }}>Run free scan</button>
          </form>
          <div id="scan-info" style={{ fontSize: 12.5, color: C.muted }}>No login or email required. Get your technical report on this page.</div>
          <div style={{ marginTop: 14 }}>
            <div style={{ fontSize: 12.5, color: C.muted, marginBottom: 7 }}>
              Agenticaso is now available in ChatGPT
            </div>
            <a
              href={CHATGPT_PLUGIN_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => {
                track("chatgpt_plugin_cta_click", {
                  location: "homepage_hero",
                  destination: "chatgpt_plugin",
                });
                notifyChatgptPluginClick();
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                color: C.violetDeep,
                fontSize: 14,
                fontWeight: 700,
                textDecoration: "none",
                padding: "8px 0"
              }}
            >
              Scan Free in ChatGPT ↗
            </a>
          </div>
        </div>
        <AgentActionCard />
      </div>
    </header>
  );
}

function AgentActionCard() {
  const [bought, setBought] = useState(false);
  useEffect(() => { const t = setTimeout(() => setBought(true), 1400); return () => clearTimeout(t); }, []);
  return (
    <div className="rise" style={{ background: C.dark, borderRadius: 22, padding: 24, color: "#EDEDF6", boxShadow: "0 30px 70px -40px rgba(58,42,192,.8)", animation: "rise .6s ease both, glow 3.5s ease-in-out infinite 1s" }}>
      <div style={{ fontSize: 11, letterSpacing: 1, color: "#8A8AB0", fontFamily: "ui-monospace, monospace", marginBottom: 14 }}>SAMPLE TECHNICAL REPORT</div>
      <div style={{ fontSize: 15.5, fontWeight: 600, marginBottom: 16, lineHeight: 1.4 }}>Can crawlers find the pages on this store?</div>
      <div style={{ background: "#1B1A38", borderRadius: 14, padding: 16, fontSize: 14, lineHeight: 1.5, marginBottom: 16 }}>
        The sitemap URL returned a web page instead of XML. Publish a valid sitemap and link to it from robots.txt.
        <div style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
          <span style={{ display: "inline-flex", width: 20, height: 20, borderRadius: 6, background: bought ? C.teal : "#2C2B4E", alignItems: "center", justifyContent: "center", transition: "background .4s" }}>
            {bought && <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" strokeDasharray="24" style={{ animation: "check .5s ease both" }} /></svg>}
          </span>
          <span style={{ color: bought ? C.teal : "#8A8AB0" }}>{bought ? "Issue found: sitemap format" : "Checking sitemap format…"}</span>
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {["FOUND", "SITEMAP.XML", "MEDIUM PRIORITY"].map((t) => <span key={t} style={{ fontSize: 10.5, fontFamily: "ui-monospace, monospace", color: "#B9B9DD", border: "1px solid #33325A", borderRadius: 7, padding: "5px 9px" }}>{t}</span>)}
      </div>
      <div style={{ fontSize: 10, color: "#6A6A92", fontFamily: "ui-monospace, monospace", marginTop: 14 }}>EXAMPLE ONLY · NO LIVE SCAN</div>
    </div>
  );
}

function Scanning({ step, clean }) {
  return (
    <section className="wrap" style={{ padding: "70px 24px", textAlign: "center", minHeight: "60vh" }}>
      <div style={{ position: "relative", width: 130, height: 130, margin: "0 auto 28px", borderRadius: 24, overflow: "hidden", border: `1px solid ${C.border}`, background: "#fff" }}>
        <div style={{ position: "absolute", inset: 0, background: `linear-gradient(180deg, transparent, ${C.violet}22, transparent)`, height: "40%", animation: "beam 1.4s linear infinite" }} />
        <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", fontSize: 40 }}>🤖</div>
      </div>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 8 }}>Scanning {clean}</div>
      <h2 style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 24, letterSpacing: -0.5, margin: "0 auto", maxWidth: 460, minHeight: 60 }}>{SCAN_STEPS[step]}</h2>
      <div style={{ display: "flex", gap: 6, justifyContent: "center", marginTop: 16 }}>
        {SCAN_STEPS.map((_, i) => <div key={i} style={{ width: 34, height: 5, borderRadius: 3, background: i <= step ? C.violet : C.border, transition: "background .3s" }} />)}
      </div>
    </section>
  );
}

function Report({ report, reset }) {
  const { total, findings, verdict, clean, evidence, issues = [] } = report;
  const fixes = topFixes(issues);
  return (
    <section className="wrap rise" style={{ padding: "40px 24px 20px" }}>
      <div className="score-row" style={{ display: "grid", gridTemplateColumns: "220px 1fr", gap: 28, alignItems: "center", background: "#fff", border: `1px solid ${C.border}`, borderRadius: 20, padding: 24, marginBottom: 20 }}>
        <ScoreRing score={total} />
        <div>
          <div style={{ fontSize: 12, fontWeight: 600, color: C.muted, letterSpacing: 0.4, marginBottom: 6 }}>AGENT-READINESS · {clean}</div>
          <p style={{ fontFamily: DISPLAY, fontWeight: 600, fontSize: 20, lineHeight: 1.3, margin: "0 0 14px", letterSpacing: -0.3 }}>{verdict}</p>
          <div style={{ fontSize: 12, color: C.muted }}>Technical signals only · No competitor benchmark, revenue estimate, AI recommendation or checkout test performed.</div>
        </div>
      </div>

      <div style={{ fontSize: 12, fontWeight: 600, color: C.muted, letterSpacing: 0.4, margin: "4px 2px 12px" }}>FOUND → UNDERSTOOD → RECOMMENDED → BOUGHT</div>
      <div className="rep-pill" style={{ marginBottom: 20 }}>
        {findings.map((f, i) => (
          <div key={f.key} className="rise" style={{ animationDelay: `${i * 70}ms`, background: "#fff", border: `1px solid ${C.border}`, borderRadius: 16, padding: 18 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 9 }}><span style={{ fontSize: 18 }}>{f.i}</span><span style={{ fontFamily: DISPLAY, fontWeight: 600, fontSize: 16 }}>{f.t}</span></div>
              <span style={{ fontSize: 13, fontWeight: 700, color: scoreColor(f.score), background: scoreColor(f.score) + "1A", padding: "3px 9px", borderRadius: 999 }}>{f.score}</span>
            </div>
            <div style={{ fontSize: 12.5, color: C.muted, marginBottom: 8 }}>{f.q}</div>
            <div style={{ display: "flex", gap: 7, alignItems: "flex-start", fontSize: 13.5, lineHeight: 1.4 }}>
              <span style={{ color: f.ok ? C.teal : C.coral, fontWeight: 800 }}>{f.ok ? "✓" : "!"}</span><span>{f.note}</span>
            </div>
          </div>
        ))}
      </div>

      <div style={{ background: "#fff", border: `1px solid ${C.border}`, borderRadius: 16, padding: 20, marginBottom: 18 }}>
        <h3 style={{ marginTop: 0 }}>Observed issues and evidence</h3>
        <div style={{ fontSize: 12, color: C.muted, marginBottom: 12 }}>{report.scanScope || "Limited public website scan"} · {evidence?.checkedAt ? new Date(evidence.checkedAt).toLocaleString() : ""}</div>
        {issues.length ? issues.map((issue) => <div key={issue.id} style={{ padding: "12px 0", borderTop: `1px solid ${C.border}` }}><strong>{issue.problem}</strong> · {issue.severity}<div style={{ fontSize: 13, marginTop: 5 }}>{issue.fix}</div><div style={{ fontSize: 12, color: C.muted, marginTop: 5 }}>Evidence: {issue.evidence?.url || evidence?.scannedUrl || clean} {issue.evidence?.status != null ? `(HTTP ${issue.evidence.status})` : ""}</div></div>) : <div>No issues detected by the limited checks; catalog pages and checkout were not verified.</div>}
      </div>
      <div style={{ background: `linear-gradient(135deg,${C.violetDeep},${C.violet})`, borderRadius: 20, padding: 26, color: "#fff", marginBottom: 18 }}>
        <div style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 22, letterSpacing: -0.4, marginBottom: 14 }}>Your top fixes</div>
        {fixes.map((issue, i) => (
          <div key={issue.id} style={{ display: "flex", gap: 12, padding: "11px 0", borderTop: i ? "1px solid rgba(255,255,255,.15)" : "none" }}>
            <span style={{ fontFamily: DISPLAY, fontWeight: 800, opacity: 0.5 }}>{i + 1}</span><span style={{ fontSize: 14.5, lineHeight: 1.4 }}>{issue.fix}</span>
          </div>
        ))}
        {fixes.length === 0 && <div style={{ fontSize: 14.5 }}>No specific fixes were identified in the pages checked.</div>}
        <button className="btn" style={{ marginTop: 18, padding: "12px 20px", borderRadius: 11, border: "none", cursor: "pointer", fontWeight: 600, fontSize: 14.5, color: C.violetDeep, background: "#fff" }} onClick={() => window.location.assign("/dashboard")}>Review detailed fixes in dashboard →</button>
      </div>

      <SaveTechnicalReport report={report} />

      {NEW_SUBSCRIPTIONS_OPEN && <AIVisibility report={report} />}

      <div style={{ marginBottom: 18 }}><EmailCapture source="report" report={report} /></div>
      <div style={{ marginBottom: 18 }}><ReportEmailRequest report={report} /></div>
      <button onClick={reset} className="btn" style={{ ...btn(false), marginBottom: 10 }}>← Check another store</button>
    </section>
  );
}

function SaveTechnicalReport({ report }) {
  const { isSignedIn, userId } = useAuth();
  const [state, setState] = useState("idle");
  const [message, setMessage] = useState("");
  const inFlight = useRef(false);
  const sourceUrl = /^https?:\/\//i.test(report?.clean || "") ? report.clean : `https://${report?.clean || ""}`;
  const returnPath = `/?url=${encodeURIComponent(report?.clean || "")}`;
  const submit = async (request) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setState("saving");
    setMessage("Saving runs a fresh technical scan. This on-screen result is not stored as-is.");
    try {
      const res = await fetch("/api/technical-reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: sourceUrl, idempotencyKey: request.idempotencyKey }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 201 || data.replay) {
        markTechnicalRequest(window.sessionStorage, userId, sourceUrl, "saved");
        setState("saved");
        setMessage("The fresh technical scan was saved. Open Technical Readiness in the dashboard to see it again.");
      } else if (res.status === 202 || data.pending) {
        markTechnicalRequest(window.sessionStorage, userId, sourceUrl, "pending");
        setState("pending");
        setMessage("This save is already running. Keep this request; do not start another one.");
      } else if (data.code === "retry_exhausted") {
        markTechnicalRequest(window.sessionStorage, userId, sourceUrl, "exhausted");
        setState("exhausted");
        setMessage("This request cannot be retried. Start a new technical scan when you want another report.");
      } else if (res.status === 402 || data.upgrade || data.code === "ENTITLEMENT_REQUIRED") {
        markTechnicalRequest(window.sessionStorage, userId, sourceUrl, "capacity");
        setState("capacity");
        const limit = typeof data.message === "string" ? data.message.replace(/\s*Upgrade to add more\.$/, "").trim() : "";
        setMessage((limit || "You've reached your website limit.") + " You can still scan this site without saving it.");
      } else if (res.status === 503) {
        markTechnicalRequest(window.sessionStorage, userId, sourceUrl, "unavailable");
        setState("unavailable");
        setMessage(data.error || "Saved reports are temporarily unavailable. Retry this same request.");
      } else {
        markTechnicalRequest(window.sessionStorage, userId, sourceUrl, "failed");
        setState("failed");
        setMessage(data.error || "The technical report was not saved. Retry this same request.");
      }
    } catch {
      markTechnicalRequest(window.sessionStorage, userId, sourceUrl, "unavailable");
      setState("unavailable");
      setMessage("The save did not finish. Retry this same request.");
    } finally {
      inFlight.current = false;
    }
  };
  const save = () => submit(startTechnicalRequest(window.sessionStorage, userId, sourceUrl, () => crypto.randomUUID()));
  const scanAgain = () => {
    const request = renewTechnicalRequest(window.sessionStorage, userId, sourceUrl, () => crypto.randomUUID());
    if (request.replaced) submit(request);
  };
  return (
    <div style={{ background: "#fff", border: `1px solid ${C.border}`, borderRadius: 16, padding: 20, marginBottom: 18 }}>
      <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: 0.4, color: C.violetDeep, marginBottom: 8 }}>TECHNICAL READINESS</div>
      <p style={{ fontSize: 14.5, lineHeight: 1.5, marginBottom: 12 }}>Saving performs a fresh server-side technical scan of {report?.clean}. It does not start an AI visibility audit.</p>
      {isSignedIn ? (
        <>
          <button className="btn" type="button" onClick={save} disabled={state === "saving"} style={{ ...btn(true) }}>{state === "saved" ? "Saved" : "Save technical report"}</button>
          {(state === "saved" || state === "exhausted") && (
            <button className="btn" type="button" onClick={scanAgain} disabled={state === "saving"} style={{ ...btn(false), marginLeft: 8 }}>Scan this website again</button>
          )}
        </>
      ) : (
        <SignInButton mode="modal" forceRedirectUrl={returnPath} fallbackRedirectUrl={returnPath}>
          <button className="btn" type="button" style={{ ...btn(true) }}>Sign in to save this report</button>
        </SignInButton>
      )}
      {message && <div role="status" style={{ marginTop: 10, fontSize: 13.5, color: state === "failed" ? C.coral : C.muted }}>{message}</div>}
      {isSignedIn && state === "capacity" && (
        <a className="btn" href="/pricing#pro-heading" target="_blank" rel="noopener noreferrer"
          style={{ ...btn(false), display: "inline-block", marginTop: 12, textDecoration: "none" }}>
          View Pro Plan <span aria-hidden="true">↗</span>
        </a>
      )}
    </div>
  );
}

function Ladder() {
  return (
    <section className="wrap" style={{ padding: "22px 24px 18px" }}>
      <div style={{ background: "#fff", border: `1px solid ${C.border}`, borderRadius: 20, padding: 24 }}>
        <div style={{ fontSize: 12.5, fontWeight: 600, color: C.muted, letterSpacing: 0.4, marginBottom: 16, textAlign: "center" }}>WHAT DOES EACH CHECK LOOK FOR?</div>
        <div className="ladder">
          {LADDER.map((s, i) => (
            <React.Fragment key={s.k}>
              <div style={{ flex: 1, minWidth: 130, borderRadius: 14, padding: "16px 14px", textAlign: "center", background: s.old ? "#F3F3FA" : `linear-gradient(135deg,${C.violet},${C.violetDeep})`, border: s.old ? `1px solid ${C.border}` : "none", color: s.old ? C.ink : "#fff" }}>
                <div style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 22, letterSpacing: -0.5 }}>{s.k}</div>
                <div style={{ fontSize: 12.5, marginTop: 4, color: s.old ? C.muted : "rgba(255,255,255,.85)" }}>{s.d}</div>
                {!s.old && <div style={{ fontSize: 10.5, fontWeight: 700, marginTop: 8, letterSpacing: 0.5 }}>FREE SCAN</div>}
              </div>
              {i < LADDER.length - 1 && <div style={{ display: "flex", alignItems: "center", color: C.muted, fontSize: 18 }}>→</div>}
            </React.Fragment>
          ))}
        </div>
      </div>
    </section>
  );
}
function Stats() {
  return (
    <section className="wrap" style={{ padding: "42px 24px" }}>
      <div className="stats-grid">
        {STATS.map((s) => (
          <div key={s.n} style={{ textAlign: "center", padding: "8px 6px" }}>
            <div style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 38, letterSpacing: -1, color: C.violetDeep, lineHeight: 1 }}>{s.n}</div>
            <div style={{ fontSize: 12.5, color: C.muted, marginTop: 8, lineHeight: 1.4 }}>{s.l}</div>
          </div>
        ))}
      </div>
    </section>
  );
}
function Pillars() {
  return (
    <section className="wrap" style={{ padding: "42px 24px" }}>
      <SectionHead eyebrow="FOUR AREAS IN YOUR REPORT" title="Found → Understood → Recommended → Bought" sub="Each score reflects signals on sampled pages. The scan cannot predict a recommendation or a sale." />
      <div className="pill-grid">
        {PILLARS.map((p, i) => (
          <div key={p.t} className="rise" style={{ animationDelay: `${i * 70}ms`, background: "#fff", border: `1px solid ${C.border}`, borderRadius: 16, padding: 20 }}>
            <div style={{ fontSize: 24, marginBottom: 12 }}>{p.i}</div>
            <div style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: 18, marginBottom: 8 }}>{p.t}</div>
            <div style={{ fontSize: 13.5, color: C.muted, lineHeight: 1.5 }}>{p.d}</div>
          </div>
        ))}
      </div>
    </section>
  );
}
function Steps() {
  return (
    <section className="wrap" style={{ padding: "42px 24px" }}>
      <SectionHead eyebrow="HOW AGENTICASO WORKS" title="Scan, review and recheck" sub="You decide which changes to make on your site." />
      <div className="step-grid">
        {STEPS.map((s) => (
          <div key={s.n} style={{ background: "#fff", border: `1px solid ${C.border}`, borderRadius: 16, padding: 24 }}>
            <div style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 30, color: C.violet, letterSpacing: -1, marginBottom: 10 }}>{s.n}</div>
            <div style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: 20, marginBottom: 8 }}>{s.t}</div>
            <div style={{ fontSize: 14, color: C.muted, lineHeight: 1.55 }}>{s.d}</div>
          </div>
        ))}
      </div>
    </section>
  );
}
function Proof() {
  return (
    <section className="wrap" style={{ padding: "42px 24px" }}>
      <div style={{ background: `linear-gradient(135deg,${C.dark},#211F45)`, borderRadius: 24, padding: "42px 40px", color: "#fff", textAlign: "center" }}>
        <div style={{ fontFamily: DISPLAY, fontWeight: 600, fontSize: 25, lineHeight: 1.4, maxWidth: 720, margin: "0 auto 18px", letterSpacing: -0.4 }}>What does the free report measure?</div>
        <div style={{ fontSize: 13, color: "#B9B9DD" }}>The score covers public pages and technical signals. It cannot predict AI recommendations or confirm a completed purchase.</div>
      </div>
    </section>
  );
}
function ScanQuestions() {
  const questions = [
    ["Which URL should I scan?", "Start with your public homepage. For a store, use the storefront URL. For a SaaS product, use the page that explains your service. Leave out private links and sign-in tokens."],
    ["What should I fix first?", "Start with the highest-severity finding and check its evidence. For example, if the scanner cannot verify your sitemap, open sitemap.xml and check that it returns XML instead of your homepage. Scan again after making changes."],
    ["Does a high score mean AI assistants will recommend my site?", "The score measures technical signals on a sample of pages. The free scan does not ask AI assistants for recommendations, place orders or test payments."],
  ];
  return (
    <section aria-labelledby="scan-questions" style={{ maxWidth: 760, margin: "0 auto", padding: "40px 24px" }}>
      <h2 id="scan-questions" style={{ fontFamily: DISPLAY, fontSize: 28 }}>Using the free AI readiness scan</h2>
      {questions.map(([question, answer]) => (
        <details key={question} style={{ borderBottom: "1px solid " + C.border }}>
          <summary style={{ cursor: "pointer", fontWeight: 700, padding: "18px 0" }}>{question}</summary>
          <p style={{ margin: "0 0 18px", color: C.muted, lineHeight: 1.65 }}>{answer}</p>
        </details>
      ))}
    </section>
  );
}

function FinalCTA({ onCTA }) {
  return (
    <section className="wrap" style={{ padding: "34px 24px 56px" }}>
      <div style={{ background: `linear-gradient(135deg,${C.violet},${C.violetDeep})`, borderRadius: 24, padding: "46px 40px", textAlign: "center", color: "#fff" }}>
        <h2 style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 32, letterSpacing: -0.8, marginBottom: 12 }}>Check your website’s technical readiness</h2>
        <p style={{ fontSize: 16, color: "rgba(255,255,255,.85)", maxWidth: 470, margin: "0 auto 24px", lineHeight: 1.5 }}>Free agent-readiness report in minutes — your score, observed readiness signals, and prioritized fixes.</p>
        <button className="btn" onClick={onCTA} style={{ ...btn(false), background: "#fff", color: C.violetDeep, border: "none" }}>Run your free report</button>
        <div style={{ maxWidth: 460, margin: "20px auto 0" }}><EmailCapture source="landing" report={null} /></div>
      </div>
    </section>
  );
}
function Footer() {
  return <SiteFooter extra={<span style={{ color: C.muted, fontSize: 13 }}>Agenticaso · Website readiness reports</span>} />;
}

function safeSiteToken(value) {
  const text = String(value || "").trim().replace(/^https?:\/\//i, "").split("/")[0].slice(0, 200);
  return /^[A-Za-z0-9._:-]+$/.test(text) ? text : "";
}

/* shared bits */
function AIVisibility({ report }) {
  const { isLoaded, isSignedIn, user } = useUser();
  const userId = isLoaded && isSignedIn ? user?.id || null : null;
  const [billingAttempt, setBillingAttempt] = React.useState(0);
  const [billingResult, setBillingResult] = React.useState(null);

  React.useEffect(() => {
    const key = billingRequestKey(userId, billingAttempt);
    if (!key) return;
    const ctrl = new AbortController();
    fetch("/api/billing/status", { cache: "no-store", signal: ctrl.signal })
      .then((res) => {
        if (!res.ok) throw new Error("Billing status failed");
        return res.json();
      })
      .then((body) => {
        if (!ctrl.signal.aborted) setBillingResult({ key, error: false, ...parseBillingStatus(body) });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setBillingResult({ key, error: true, isPaid: false, priceLabel: null });
      });
    return () => ctrl.abort();
  }, [userId, billingAttempt]);

  const billing = deriveBillingView({ isLoaded, isSignedIn, userId, attempt: billingAttempt, result: billingResult });

  // idle | running | done | error — scoped to the user who started the run
  const [runState, setRunState] = React.useState({ owner: null, status: "idle", data: null, err: "" });
  const { status, data, err } = ownedRunView(runState, userId);
  const [tick, setTick] = React.useState(0);

  const V = { violet: "#5A47F5", violetDeep: "#3A2AC0", teal: "#0FB88E", amber: "#F5A623", coral: "#FF6A5A", ink: "#15152B", muted: "#5B5B78", border: "#E7E8F3", dark: "#111024" };
  const DISPLAY = "'Bricolage Grotesque', system-ui, sans-serif";
  const sovColor = (s) => (s >= 60 ? V.teal : s >= 25 ? V.amber : V.coral);

  const attemptRef = React.useRef(null);
  const inFlight = React.useRef(false);
  const inputs = { url: report?.clean ? `https://${safeSiteToken(report.clean)}` : "" };
  const returnPath = safeSiteToken(report?.clean) ? `/?url=${encodeURIComponent(safeSiteToken(report.clean))}` : "/";
  const pendingKey = useSyncExternalStore(
    () => () => {},
    () => (userId ? loadPendingVisibilityAttempt(window.sessionStorage, userId, inputs)?.attemptKey || null : null),
    () => null,
  );

  React.useEffect(() => {
    if (status !== "running") return;
    const id = setInterval(() => setTick((t) => t + 1), 2600);
    return () => clearInterval(id);
  }, [status]);

  const steps = [
    "Preparing the saved website and request key…",
    "Checking allowance before any new provider call…",
    "Asking the configured AI providers…",
    "Saving the audit only after the result is stored…",
  ];

  const run = async () => {
    const owner = userId;
    if (!owner || !inputs.url) return;
    const settle = (next) => setRunState((cur) => (cur.owner === owner ? { owner, ...next } : cur));
    const started = startVisibilityAttempt({
      storage: window.sessionStorage,
      accountId: owner,
      inputs,
      inFlight,
      memory: attemptRef.current,
      mint: () => crypto.randomUUID(),
    });
    if (!started.accepted) return;
    attemptRef.current = started.record;
    setRunState({ owner, status: "running", data: null, err: "" });
    setTick(0);
    let settled = false;
    try {
      const { res, body: d } = await resolveVisibilityResponse(() => fetch("/api/visibility/v2", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: inputs.url, idempotencyKey: started.attemptKey }),
      }), { url: inputs.url, idempotencyKey: started.attemptKey });
      const outcome = classifyVisibilityResponse({
        status: res.status,
        ambiguousBefore: started.ambiguous === true,
        body: d,
      });
      attemptRef.current = finishVisibilityAttempt({
        storage: window.sessionStorage,
        accountId: owner,
        inputs,
        record: attemptRef.current,
        outcome,
      });
      settled = true;
      if (res.status === 401 || res.status === 402) setBillingAttempt((a) => a + 1);
      const customer = visibilityCustomerStatus(d);
      if (!outcome.clear) {
        settle({ status: "error", data: null, err: customer.notice });
        return;
      }
      if (!res.ok || d.error) {
        settle({ status: "error", data: null, err: d.message || d.error || "Check failed." });
        return;
      }
      settle({ status: "done", data: d, err: "" });
    } catch (error) {
      if (!settled && attemptRef.current) {
        attemptRef.current = finishVisibilityAttempt({
          storage: window.sessionStorage,
          accountId: owner,
          inputs,
          record: attemptRef.current,
          outcome: classifyVisibilityTransportFailure(error),
        });
      }
      settle({ status: "error", data: null, err: "The check did not finish. Continue the same request. Do not start a new one." });
    } finally {
      inFlight.current = false;
    }
  };

  const shell = { borderRadius: 20, padding: 26, marginBottom: 18, border: `1px solid ${V.border}` };

  if (status === "idle" || status === "error") {
    return (
      <div style={{ ...shell, background: `linear-gradient(135deg, ${V.dark}, #211F45)`, color: "#fff", border: "none" }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 11.5, fontWeight: 600, letterSpacing: 0.5, background: "rgba(255,255,255,.12)", padding: "5px 11px", borderRadius: 999, marginBottom: 14 }}>
          PRO · AI VISIBILITY
        </div>
        <div style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 24, letterSpacing: -0.5, marginBottom: 8, lineHeight: 1.2 }}>
          Do AI assistants mention this site?
        </div>
        <p style={{ fontSize: 14.5, color: "rgba(255,255,255,.8)", lineHeight: 1.5, maxWidth: 520, marginBottom: 18 }}>
          This is separate from the technical readiness score. A Pro check asks the configured AI providers about <b>{report?.clean}</b> and saves the audit. It does not promise sales or checkout completion.
        </p>

        {billing.state === "signed_out" ? (
          <SignInButton mode="modal" forceRedirectUrl={returnPath} fallbackRedirectUrl={returnPath}>
            <button style={ctaBtn(V)}>Sign in to continue →</button>
          </SignInButton>
        ) : billing.state === "loading" ? (
          <button disabled style={ctaBtn(V)}>Checking subscription…</button>
        ) : billing.state === "error" ? (
          <button onClick={() => setBillingAttempt((a) => a + 1)} style={ctaBtn(V)}>Retry subscription check</button>
        ) : !billing.isPaid ? (
          <a href="/pricing" style={{ ...ctaBtn(V), display: "inline-block", textDecoration: "none" }}>
            {billing.priceLabel ? `Upgrade to Pro — ${billing.priceLabel} →` : "Upgrade to Pro →"}
          </a>
        ) : (
          <button onClick={run} style={ctaBtn(V)}>{pendingKey ? "Continue the same visibility check →" : "Run AI visibility check →"}</button>
        )}

        {pendingKey && <div style={{ color: "#D9FFF4", fontSize: 13, marginTop: 10 }}>An earlier check for this site is still unresolved. The next attempt reuses that request.</div>}
        {err && <div style={{ color: "#FFB4AC", fontSize: 13, marginTop: 10 }}>{err}</div>}
      </div>
    );
  }

  if (status === "running") {
    return (
      <div style={{ ...shell, background: "#fff", textAlign: "center" }}>
        <div style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: 18, marginBottom: 6 }}>Checking AI visibility…</div>
        <div style={{ fontSize: 14, color: V.muted, minHeight: 22 }}>{steps[tick % steps.length]}</div>
        <div style={{ fontSize: 12, color: V.muted, marginTop: 14 }}>Provider calls run only after the request is authorized. A saved audit can be opened later without running them again.</div>
      </div>
    );
  }

  const d = data || {};
  if (d.persistence?.saved && d.usage?.billingStatus === "confirmed" && !d.intelligence) {
    return <div style={shell}>AI visibility audit saved. <a href="/dashboard">View saved report →</a></div>;
  }
  const share = d.intelligence?.shareOfVoice?.overall || d.intelligence?.shareOfVoice || {};
  const mention = share.mentionShare;
  const recommended = share.recommendationShare;
  const top3 = share.top3Share;
  const questions = Array.isArray(d.byQuestion) ? d.byQuestion : [];
  const competitors = d.intelligence?.competitors?.top || d.intelligence?.competitors?.list || [];
  const confirmed = d.usage?.billingStatus === "confirmed";
  const bar = (label, val, sub) => (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 5 }}>
        <span style={{ color: V.ink, fontWeight: 500 }}>{label}</span>
        <span style={{ fontWeight: 700, color: val == null ? V.muted : sovColor(val) }}>{val == null ? "—" : `${val}%`}</span>
      </div>
      <div style={{ height: 8, borderRadius: 5, background: V.border, overflow: "hidden" }}>
        <div style={{ width: `${Number(val) || 0}%`, height: "100%", background: sovColor(Number(val) || 0), borderRadius: 5 }} />
      </div>
      {sub && <div style={{ fontSize: 11.5, color: V.muted, marginTop: 4 }}>{sub}</div>}
    </div>
  );

  return (
    <div style={{ ...shell, background: "#fff" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10, marginBottom: 16 }}>
        <div>
          <div style={{ fontSize: 11.5, fontWeight: 600, color: V.violet, letterSpacing: 0.5 }}>AI VISIBILITY · {d.category || "saved audit"}</div>
          <div style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 22, letterSpacing: -0.4 }}>{d.brand || report?.clean}</div>
        </div>
      </div>
      {bar("Mention share", mention, "Share of successful provider answers that mention the brand.")}
      {bar("Recommendation share", recommended, "Share of successful answers that recommend the brand.")}
      {bar("Top-3 share", top3, "Share of successful answers that place the brand in the top 3.")}
      <div style={{ fontSize: 13, color: confirmed ? V.teal : V.amber, marginTop: 8 }}>
        {confirmed ? "Charge confirmed and the audit is saved." : (d.usage?.notice || "Open the dashboard to review the saved audit. Do not start a new request if this one is unresolved.")}
      </div>
      {questions.length > 0 && (
        <div style={{ display: "grid", gap: 8, margin: "16px 0" }}>
          {questions.map((q) => (
            <div key={q.query} style={{ fontSize: 13.5, color: V.ink, background: "#F7F7FC", borderRadius: 11, padding: "10px 13px" }}>&quot;{q.query}&quot;</div>
          ))}
        </div>
      )}
      {competitors.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {competitors.slice(0, 5).map((c) => (
            <span key={c.name} style={{ fontSize: 13, background: "#F3F3FA", border: `1px solid ${V.border}`, borderRadius: 999, padding: "6px 12px", color: V.ink }}>{c.name}</span>
          ))}
        </div>
      )}
      {d.persistence?.auditId && (
        <a href="/dashboard" style={{ display: "inline-block", marginTop: 16, fontWeight: 700, color: V.violetDeep }}>Open the saved audit</a>
      )}
    </div>
  );
}

function ctaBtn(V) {
  return { padding: "12px 20px", borderRadius: 11, border: "none", cursor: "pointer", fontWeight: 600, fontSize: 14.5, color: V.violetDeep, background: "#fff" };
}
function ReportEmailRequest({ report }) {
  const [email, setEmail] = useState("");
  const [state, setState] = useState("idle");
  const submit = async () => {
    if (!email.trim()) return;
    setState("saving");
    try {
      const res = await fetch("/api/lead/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          url: report?.evidence?.scannedUrl || (report?.clean ? `https://${report.clean}` : ""),
        }),
      });
      const data = await res.json().catch(() => ({}));
      setState(res.ok && data.ok ? "done" : res.status === 429 ? "limited" : res.status === 422 ? "invalid" : "error");
    } catch {
      setState("error");
    }
  };
  if (state === "done") {
    return (
      <div style={{ background: "#EAFBF4", border: "1px solid #CFF3E6", borderRadius: 16, padding: 20, textAlign: "center", color: "#0FB88E", fontWeight: 600 }}>
        Check your inbox for a verification link. The technical report is emailed only after you confirm.
      </div>
    );
  }
  return (
    <div style={{ background: "#fff", border: "1px solid #E7E8F3", borderRadius: 16, padding: 20 }}>
      <div style={{ fontFamily: "'Bricolage Grotesque',sans-serif", fontWeight: 700, fontSize: 17, marginBottom: 10 }}>Email me this technical report</div>
      <div style={{ fontSize: 13, color: "#5B5B78", marginBottom: 10 }}>We send a confirmation link first. The report stays on this page either way.</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submit()} placeholder="you@email.com" aria-label="Email for the technical report" style={{ flex: 1, minWidth: 200, padding: "12px 14px", borderRadius: 11, border: "1.5px solid #E7E8F3", fontSize: 15 }} />
        <button onClick={submit} disabled={state === "saving"} style={{ padding: "12px 20px", borderRadius: 11, border: "none", cursor: "pointer", fontWeight: 600, color: "#fff", background: "linear-gradient(135deg,#5A47F5,#3A2AC0)" }}>{state === "saving" ? "…" : "Email me this technical report"}</button>
      </div>
      {state === "limited" && <div role="alert">Too many requests. Please wait an hour before trying again.</div>}
      {state === "invalid" && <div role="alert">Check your email address and website URL.</div>}
      {state === "error" && <div role="alert" style={{ color: "#FF6A5A", fontSize: 13, marginTop: 8 }}>Email delivery is unavailable. Your report is still on this page.</div>}
    </div>
  );
}
function EmailCapture({ source, report }) {
  const [email, setEmail] = useState("");
  const [state, setState] = useState("idle");
  const submit = async () => {
    if (!email.trim()) return;
    setState("saving");
    try {
      const res = await fetch("/api/lead", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, url: report?.clean || null, score: report?.total ?? null, source }),
      });
      const data = await res.json();
      setState(res.ok && data.ok ? "done" : "error");
    } catch { setState("error"); }
  };
  if (state === "done") {
    return (
      <div style={{ background: "#EAFBF4", border: "1px solid #CFF3E6", borderRadius: 16, padding: 20, textAlign: "center", color: "#0FB88E", fontWeight: 600 }}>
        Thanks, we received your contact request.
      </div>
    );
  }
  return (
    <div style={{ background: "#fff", border: "1px solid #E7E8F3", borderRadius: 16, padding: 20 }}>
      <div style={{ fontFamily: "'Bricolage Grotesque',sans-serif", fontWeight: 700, fontSize: 17, marginBottom: 10 }}>{report ? "Request a follow-up about your scan" : "Contact the Agenticaso team"}</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submit()} placeholder="you@email.com" aria-label="Email for a follow-up" style={{ flex: 1, minWidth: 200, padding: "12px 14px", borderRadius: 11, border: "1.5px solid #E7E8F3", fontSize: 15 }} />
        <button onClick={submit} disabled={state === "saving"} style={{ padding: "12px 20px", borderRadius: 11, border: "none", cursor: "pointer", fontWeight: 600, color: "#fff", background: "linear-gradient(135deg,#5A47F5,#3A2AC0)" }}>{state === "saving" ? "…" : "Send it"}</button>
      </div>
      {state === "error" && <div style={{ color: "#FF6A5A", fontSize: 13, marginTop: 8 }}>Couldn&apos;t save — check the email and retry.</div>}
    </div>
  );
}
function Chip({ children }) { return <span style={{ display: "inline-block", fontSize: 12.5, fontWeight: 600, color: C.violetDeep, background: "#ECEAFE", padding: "6px 13px", borderRadius: 999 }}>{children}</span>; }
function SectionHead({ eyebrow, title, sub }) {
  return (
    <div style={{ textAlign: "center", marginBottom: 26, maxWidth: 640, marginLeft: "auto", marginRight: "auto" }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: C.violet, letterSpacing: 0.6, marginBottom: 10 }}>{eyebrow}</div>
      <h2 style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 30, letterSpacing: -0.8, marginBottom: 10 }}>{title}</h2>
      <p style={{ fontSize: 15, color: C.muted, lineHeight: 1.5 }}>{sub}</p>
    </div>
  );
}
function Stat({ label, value, color }) {
  return (<div><div style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 26, color, letterSpacing: -0.5 }}>{value}</div><div style={{ fontSize: 11.5, color: C.muted }}>{label}</div></div>);
}
function ScoreRing({ score }) {
  const r = 62, circ = 2 * Math.PI * r, off = circ - (score / 100) * circ, col = scoreColor(score);
  return (
    <div style={{ position: "relative", width: 160, height: 160, margin: "0 auto" }}>
      <svg width="160" height="160" style={{ transform: "rotate(-90deg)" }}>
        <circle cx="80" cy="80" r={r} fill="none" stroke={C.border} strokeWidth="12" />
        <circle cx="80" cy="80" r={r} fill="none" stroke={col} strokeWidth="12" strokeLinecap="round" strokeDasharray={circ} strokeDashoffset={off} style={{ "--off": off, animation: "dash 1.1s ease both" }} />
      </svg>
      <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>
        <div style={{ textAlign: "center" }}>
          <div style={{ fontFamily: DISPLAY, fontWeight: 800, fontSize: 44, color: C.ink, lineHeight: 1 }}>{score}</div>
          <div style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>/ 100 ready</div>
        </div>
      </div>
    </div>
  );
}
function btn(primary) {
  return primary
    ? { padding: "11px 18px", borderRadius: 11, border: "none", cursor: "pointer", fontWeight: 600, fontSize: 14.5, color: "#fff", background: `linear-gradient(135deg,${C.violet},${C.violetDeep})`, fontFamily: BODY }
    : { padding: "11px 18px", borderRadius: 11, cursor: "pointer", fontWeight: 600, fontSize: 14.5, color: C.ink, background: "#fff", border: `1.5px solid ${C.border}`, fontFamily: BODY };
}
