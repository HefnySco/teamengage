import { defaultExclude, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts", "scripts/**/*.test.mjs"],
    // test/e2e is its own runner (npm run test:e2e) — it spawns a real daemon
    exclude: [...defaultExclude, "test/e2e/**"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
