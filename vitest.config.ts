import { configDefaults, defineConfig } from "vitest/config";
import E2eDurationSequencer from "./tools/testing/test-concurrency/e2e-duration-sequencer.ts";
import { resolveVitestConcurrencyTestConfig } from "./tools/testing/test-concurrency/test-concurrency-config.ts";

const concurrencyTestConfig = resolveVitestConcurrencyTestConfig();

export default defineConfig({
  test: {
    ...concurrencyTestConfig,
    sequence: {
      sequencer: E2eDurationSequencer,
    },
    globalSetup: [
      "tools/testing/test-concurrency/test-concurrency-global-setup.ts",
      "tools/testing/runner-isolation/test-runner-isolation-global-setup.ts",
      "tools/testing/real-program-guard/real-program-guard-global-setup.ts",
    ],
    setupFiles: [
      "tools/testing/runner-isolation/test-runner-isolation-setup.ts",
      "tools/testing/real-program-guard/real-program-guard-setup.ts",
    ],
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
          include: [
            "apps/**/*.e2e.test.{ts,tsx}",
            "packages/**/*.e2e.test.{ts,tsx}",
            "tools/**/*.e2e.test.ts",
          ],
          testTimeout: 20_000,
          globalSetup: [
            "tools/testing/test-concurrency/test-concurrency-global-setup.ts",
            "tools/testing/runner-isolation/test-runner-isolation-global-setup.ts",
            "tools/testing/real-program-guard/real-program-guard-global-setup.ts",
            "tools/testing/headless-browser/board-prebuilt-global-setup.ts",
          ],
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
