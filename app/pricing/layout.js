import { PUBLIC_ORIGIN } from "../../lib/site/public-config.js";

export const metadata = {
  title: "Pricing | Agenticaso Free and Pro",
  description: "Compare the free website readiness scan with Agenticaso Pro. Review planned monthly pricing, AI visibility features and subscription availability.",
  alternates: { canonical: new URL("/pricing", PUBLIC_ORIGIN) },
};

export default function PricingLayout({ children }) {
  return children;
}
