import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      reportsDirectory: "coverage/unit",
      reporter: ["text", "json-summary"],
      include: ["src/**/*.ts", "scripts/**/*.ts"],
      exclude: [
        "**/*.test.ts",
        "src/adapters/**/*.ts",
        "src/index.ts",
        "scripts/build.ts",
        "scripts/check/architecture.ts",
      ],
      thresholds: {
        lines: 90,
        branches: 90,
        functions: 90,
      },
    },
  },
});
