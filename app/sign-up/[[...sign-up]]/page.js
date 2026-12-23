import { SignUp } from "@clerk/nextjs";

export const metadata = {
  title: "Create your account | Agenticaso",
  description: "Create an Agenticaso account to access your dashboard.",
  robots: { index: false, follow: false },
};

export default function SignUpPage() {
  return (
    <main style={{
      flex: 1, display: "flex", flexDirection: "column", alignItems: "center",
      gap: 24, padding: "clamp(24px, 6vh, 72px) 12px", background: "#f5f6fb",
      color: "#15152a", fontFamily: "var(--font-geist-sans), sans-serif",
    }}>
      <a href="/" aria-label="Agenticaso home" style={{
        display: "flex", alignItems: "center", gap: 10, textDecoration: "none",
        color: "inherit", fontWeight: 800, fontSize: 20,
      }}>
        <span aria-hidden="true" style={{
          display: "grid", placeItems: "center", width: 32, height: 32,
          borderRadius: 9, color: "white", background: "linear-gradient(135deg,#6351ef,#392ab6)",
        }}>a</span>
        Agenticaso
      </a>
      <SignUp
        routing="path"
        path="/sign-up"
        fallbackRedirectUrl="/dashboard"
        signInFallbackRedirectUrl="/dashboard"
        fallback={<p role="status">Loading registration…</p>}
      />
      <a href="/" style={{ color: "#4234ba", fontSize: 14 }}>Back to the free website scan</a>
    </main>
  );
}
