import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// deploy.config.json is the one place that names the deployed backend origin.
// It feeds both the app.json network whitelist (scripts/sync-manifest.mjs) and
// the production default of the API base URL below. While it is empty, the
// build (and the .ehpk packed from it) is a simulator build that talks to a
// backend on http://localhost:3102.
const deploy = JSON.parse(
  readFileSync(new URL("./deploy.config.json", import.meta.url), "utf8"),
) as { apiOrigin?: string };
const deployed =
  deploy.apiOrigin && !deploy.apiOrigin.includes("example.com") ? deploy.apiOrigin : "";

export default defineConfig(({ mode }) => ({
  base: "./",
  define: {
    __DEFAULT_API_BASE__: JSON.stringify(
      mode === "production" && deployed ? deployed : "http://localhost:3102",
    ),
  },
  server: { port: 5174, strictPort: true, host: true },
  build: { target: "es2020", outDir: "dist" },
  test: { include: ["tests/**/*.test.ts"], environment: "node" },
}));
