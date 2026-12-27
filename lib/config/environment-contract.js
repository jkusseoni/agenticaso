/**
 * Sanitized production environment contract.
 * Names and behavior only. This module does not read secret values into logs.
 */

export const ENVIRONMENT_CONTRACT = Object.freeze([
  { name: "DATABASE_URL", required: "production", exposure: "server", feature: "Prisma runtime", absent: "Database features return unavailable.", format: "postgresql URL with sslmode=require" },
  { name: "DIRECT_URL", required: "migrations", exposure: "server", feature: "Prisma migrate deploy", absent: "Migration deploy cannot run.", format: "postgresql direct URL" },
  { name: "STORE_RAW_ANSWERS", required: "optional", exposure: "server", feature: "AI answer retention", absent: "RC1 Preview suppresses raw answers. Other environments store them by default.", format: "true or false" },
  { name: "NEXT_PUBLIC_SITE_URL", required: "production", exposure: "browser", feature: "Trusted application origin, report links, robots", absent: "Session mutations fail closed in production. Report links stay unavailable.", format: "https origin, or http://localhost:3000 in development" },
  { name: "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", required: "production", exposure: "browser", feature: "Clerk browser SDK", absent: "Sign-in UI cannot load.", format: "Clerk publishable key" },
  { name: "CLERK_SECRET_KEY", required: "production", exposure: "server", feature: "Clerk server auth", absent: "Authenticated routes cannot resolve a session.", format: "Clerk secret key" },
  { name: "NEXT_PUBLIC_PADDLE_ENV", required: "checkout", exposure: "browser", feature: "Paddle.js environment", absent: "Browser checkout stays unavailable.", format: "sandbox or production, matching PADDLE_ENV" },
  { name: "NEXT_PUBLIC_PADDLE_CLIENT_TOKEN", required: "checkout", exposure: "browser", feature: "Paddle.js client token", absent: "Overlay checkout stays unavailable.", format: "Paddle client-side token" },
  { name: "PADDLE_ENV", required: "checkout", exposure: "server", feature: "Paddle server environment", absent: "Checkout and webhook verification stay unavailable.", format: "sandbox or production" },
  { name: "PADDLE_API_KEY", required: "checkout", exposure: "server", feature: "Paddle API", absent: "Checkout returns CHECKOUT_UNAVAILABLE.", format: "Paddle secret key" },
  { name: "PADDLE_WEBHOOK_SECRET", required: "checkout", exposure: "server", feature: "Paddle webhook signature", absent: "Paid activation cannot be verified.", format: "Paddle webhook secret" },
  { name: "PADDLE_PRICE_ID_PRO", required: "checkout", exposure: "server", feature: "Pro price id", absent: "Checkout returns PADDLE_PRICE_ID_MISSING.", format: "Paddle price id for the $19 Pro price" },
  { name: "RESEND_API_KEY", required: "email", exposure: "server", feature: "Resend", absent: "Lead and report email return unavailable.", format: "Resend API key" },
  { name: "REPORT_EMAIL_FROM", required: "email", exposure: "server", feature: "Report sender", absent: "Report email stays unavailable.", format: "Verified sender address" },
  { name: "LEAD_NOTIFY_EMAIL", required: "optional", exposure: "server", feature: "Internal lead notice", absent: "Internal lead notice stays unavailable.", format: "One mailbox" },
  { name: "CRON_SECRET", required: "scheduler", exposure: "server", feature: "POST /api/internal/monitoring/run", absent: "The route returns 503 and runs nothing.", format: "Long random bearer secret" },
  { name: "AI_PROVIDER_EXECUTION", required: "optional", exposure: "server", feature: "Provider kill switch gate", absent: "Paid provider execution stays disabled.", format: "enabled to allow calls" },
  { name: "AI_PROVIDER_KILL_SWITCH", required: "optional", exposure: "server", feature: "Immediate provider stop", absent: "The execution flag still defaults closed.", format: "on to stop calls" },
  { name: "AI_PROVIDER_MAX_CALLS_PER_SCAN", required: "optional", exposure: "server", feature: "Per-scan provider ceiling", absent: "Code default applies.", format: "positive integer" },
  { name: "AI_PROVIDER_ESTIMATED_CENTS_PER_CALL", required: "optional", exposure: "server", feature: "Estimated provider price", absent: "Code default applies.", format: "positive integer cents" },
  { name: "AI_PROVIDER_MAX_CENTS_PER_SCAN", required: "optional", exposure: "server", feature: "Per-scan spend ceiling", absent: "Code default applies.", format: "positive integer cents" },
  { name: "AI_PROVIDER_MAX_CENTS_PER_DAY", required: "optional", exposure: "server", feature: "Daily provider ceiling", absent: "Code default applies.", format: "positive integer cents" },
  { name: "AI_PROVIDER_TIMEOUT_MS", required: "optional", exposure: "server", feature: "Provider timeout", absent: "Code default applies.", format: "milliseconds" },
  { name: "AI_PROVIDER_MAX_RETRIES", required: "optional", exposure: "server", feature: "Charged retry count", absent: "Code default applies.", format: "integer" },
  { name: "AICREDITS_BASE_URL", required: "providers", exposure: "server", feature: "OpenAI-compatible gateway for OpenAI and Perplexity", absent: "Those two providers return not configured.", format: "https origin" },
  { name: "AICREDITS_API_KEY", required: "providers", exposure: "server", feature: "Gateway credential", absent: "OpenAI and Perplexity stay unavailable.", format: "bearer secret" },
  { name: "GEMINI_API_KEY", required: "providers", exposure: "server", feature: "Gemini API", absent: "Gemini returns Missing GEMINI_API_KEY.", format: "Google API key" },
  { name: "GEMINI_MODEL", required: "optional", exposure: "server", feature: "Gemini model allowlist", absent: "gemini-3.6-flash is used. Any other id except gemini-3.8-flash fails closed.", format: "gemini-3.6-flash or gemini-3.8-flash" },
  { name: "MCP_ENABLED", required: "optional", exposure: "server", feature: "MCP HTTP and key routes", absent: "MCP stays disabled unless the exact string true.", format: "true or false" },
  { name: "MCP_KEY_PEPPER", required: "mcp", exposure: "server", feature: "MCP key hashing", absent: "Key creation stays unavailable.", format: "long random server secret" },
  { name: "MCP_PUBLIC_URL", required: "optional", exposure: "server", feature: "MCP account URL override", absent: "NEXT_PUBLIC_SITE_URL is used.", format: "https origin" },
  { name: "GROWTH_ADMIN_CLERK_IDS", required: "optional", exposure: "server", feature: "Internal growth page", absent: "The admin page denies everyone.", format: "comma-separated Clerk user ids" },
  { name: "SUPPORT_EMAIL", required: "optional", exposure: "server", feature: "Support mailbox", absent: "The public default mailbox is shown.", format: "email" },
  { name: "NEXT_PUBLIC_SUPPORT_EMAIL", required: "optional", exposure: "browser", feature: "Public support mailbox", absent: "The public default mailbox is shown.", format: "email" },
  { name: "BILLING_PRO_CURRENCY", required: "optional", exposure: "server", feature: "Display currency override", absent: "USD is used. This does not change the Paddle price.", format: "ISO currency" },
  { name: "BILLING_PRO_MONTHLY_CENTS", required: "optional", exposure: "server", feature: "Display amount override", absent: "1900 is used.", format: "integer cents" },
  { name: "BILLING_PRO_MONTHLY_DISPLAY", required: "optional", exposure: "server", feature: "Display label override", absent: "19 is used.", format: "display number" },
]);

const PUBLIC_NAMES = new Set(
  ENVIRONMENT_CONTRACT.filter((item) => item.exposure === "browser").map((item) => item.name),
);

export function assertEnvironmentContract() {
  const violations = [];
  for (const item of ENVIRONMENT_CONTRACT) {
    if (item.name.startsWith("NEXT_PUBLIC_") && item.exposure !== "browser") {
      violations.push(`${item.name} is browser-exposed but classified as ${item.exposure}`);
    }
    if (!item.name.startsWith("NEXT_PUBLIC_") && item.exposure === "browser") {
      violations.push(`${item.name} is classified public without a NEXT_PUBLIC_ prefix`);
    }
    if (/SECRET|API_KEY|PEPPER|PASSWORD|TOKEN/.test(item.name) && item.name.startsWith("NEXT_PUBLIC_") && item.name !== "NEXT_PUBLIC_PADDLE_CLIENT_TOKEN" && item.name !== "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY") {
      violations.push(`${item.name} looks like a server secret in a public variable`);
    }
  }
  if (!PUBLIC_NAMES.has("NEXT_PUBLIC_SITE_URL")) violations.push("Trusted origin is missing.");
  return violations;
}
