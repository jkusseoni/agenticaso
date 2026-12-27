import { LEGAL_NAV, PUBLIC_ORIGIN } from "../lib/site/public-config.js";

export default function sitemap() {
  return ["/", "/pricing", ...LEGAL_NAV.map(({ href }) => href)].map(
    (path) => ({ url: new URL(path, PUBLIC_ORIGIN).href }),
  );
}
