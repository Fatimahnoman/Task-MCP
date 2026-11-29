import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The deprecated pool ships an older workerd; this affects tests only.
      miniflare: { compatibilityDate: "2026-08-22" },
    }),
  ],
});
