import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // `.test.tsx` : tests de comportement du fournisseur d'authentification
  // (AUTH-REFRESH-ACCOUNT-SWITCH-01), opt-in jsdom via `// @vitest-environment jsdom`.
  esbuild: { jsx: "automatic" },
  test: {
    environment: "node",
    include: ["lib/**/*.test.ts", "lib/**/*.test.tsx"],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname),
    },
  },
});
