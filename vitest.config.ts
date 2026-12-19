import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["tools/testing/runner-isolation/test-runner-isolation-global-setup.ts"],
    setupFiles: ["tools/testing/runner-isolation/test-runner-isolation-setup.ts"],
    retry: 0,
    allowOnly: false,
    slowTestThreshold: 300,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: [
            "apps/**/*.test.{ts,tsx}",
            "packages/**/*.test.{ts,tsx}",
            "tools/**/*.test.ts",
          ],
          exclude: [
            ...configDefaults.exclude,
            "**/*.integration.test.{ts,tsx}",
            "**/*.e2e.test.{ts,tsx}",
          ],
          testTimeout: 3_000,
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: [
            "apps/**/*.integration.test.{ts,tsx}",
            "packages/**/*.integration.test.{ts,tsx}",
            "tools/**/*.integration.test.ts",
          ],
          testTimeout: 5_000,
        },
      },
      {
        extends: true,
        test: {
          name: "e2e",
          globalSetup: ["tools/testing/headless-browser/board-prebuilt-global-setup.ts"],
          include: [
            "apps/**/*.e2e.test.{ts,tsx}",
            "packages/**/*.e2e.test.{ts,tsx}",
            "tools/**/*.e2e.test.ts",
          ],
          testTimeout: 20_000,
        },
      },
    ],
    coverage: {
      provider: "v8",
      include: [
        "apps/*/src/**/*.{ts,tsx}",
        "packages/*/src/**/*.{ts,tsx}",
        "tools/**/*.ts",
      ],
      exclude: [
        "**/*.test.{ts,tsx}",
        "**/testing/**",
        "tools/testing/fixtures/rule-tester.ts",
      ],
      reporter: ["text", "json-summary"],
    },
  },
});
