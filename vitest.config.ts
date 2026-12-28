import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**"],
      exclude: ["src/index.ts"],
      reporter: ["text-summary", "text"],
      // Floor, not a goal: raise it as coverage grows so it never silently drops.
      thresholds: { lines: 65, branches: 50, functions: 60 },
    },
  },
});
