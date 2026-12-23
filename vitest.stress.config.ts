import { defineConfig } from "vitest/config";

/** `pnpm test:stress`: long-running cross-process tests (not part of `pnpm test`). */
export default defineConfig({
  test: {
    include: ["tests/stress/**/*.stress.ts"],
    environment: "node",
    testTimeout: 1_800_000,
  },
});
