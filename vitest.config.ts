import { defaultExclude, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts", "scripts/**/*.test.mjs"],
    // test/e2e is its own runner (npm run test:e2e) — it spawns a real daemon.
    // Its *.test.ts files are pure-helper unit tests and still run here.
    exclude: [...defaultExclude],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
