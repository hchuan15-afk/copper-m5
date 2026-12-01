// The golden-set eval (Module 5): `npm run eval`. Kept apart from `npm test`
// because it calls Gemini for real and takes a few minutes.
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    environment: "node",
    include: ["evals/**/*.eval.ts"],
    testTimeout: 30 * 60_000,
    hookTimeout: 60_000,
    // Show the per-question lines and the summary table as they happen.
    silent: false,
  },
});
