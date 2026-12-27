import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function aliasFile(specifier) {
  const base = path.join(root, specifier.slice(2));
  if (existsSync(base) && statSync(base).isDirectory()) return path.join(base, "index.js");
  if (!path.extname(base) && existsSync(`${base}.js`)) return `${base}.js`;
  return base;
}

export async function resolve(specifier, context, nextResolve) {
  if (process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production") {
    throw new Error("The Next.js route test loader cannot run in production.");
  }
  if (specifier === "@clerk/nextjs/server" || specifier.startsWith("@clerk/nextjs/")) {
    return {
      url: new URL("./clerk-test-stub.mjs", import.meta.url).href,
      shortCircuit: true,
    };
  }
  if (specifier === "next/headers") return nextResolve("next/headers.js", context);
  if (specifier.startsWith("@/")) {
    return nextResolve(pathToFileURL(aliasFile(specifier)).href, context);
  }
  return nextResolve(specifier, context);
}
