import { register } from "node:module";

if (process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production") {
  throw new Error("The Next.js route test loader cannot run in production.");
}

register("./next-route-loader.mjs", import.meta.url);
