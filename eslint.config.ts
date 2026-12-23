import { join } from "node:path";
import eslint from "@eslint/js";
import eslintReact from "@eslint-react/eslint-plugin";
import vitest from "@vitest/eslint-plugin";
import { defineConfig } from "eslint/config";
import betterTailwindcss from "eslint-plugin-better-tailwindcss";
import reactHooks from "eslint-plugin-react-hooks";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";
import { orcaPlugin } from "./tools/eslint-rules/index.ts";
import { createSourceTextReadConfig } from "./tools/quality/legacy-tests/source-text-read-config.ts";
import { createBoardStorageRestrictionConfig } from "./tools/quality/lint/board-storage-rule.ts";

const reactRecommended = eslintReact.configs["recommended-type-checked"];
const BOARD_TAILWIND_ENTRY_POINT = join(
  import.meta.dirname,
  "apps/board/src/styles.css",
);
const RESTRICTED_NETWORK_GLOBALS = ["fetch", "WebSocket"] as const;
const GLOBAL_NETWORK_CONTAINERS = ["globalThis", "global", "window", "self"] as const;
const RESTRICTED_NETWORK_GLOBAL_MESSAGE =
  "能力边界违规（ADR 0018 / 0022）：禁止直接调用全局 fetch / WebSocket 发外网请求，请走受控前台适配层。";
const SINGLE_SOURCE_TEST_AND_FIXTURE_IGNORES = [
  "**/*.test.{ts,tsx}",
  "**/*-test-fixture.{ts,tsx}",
  "**/test-fixture.{ts,tsx}",
  "**/*-test-helper.{ts,tsx}",
  "**/*-test-helpers.{ts,tsx}",
  "**/test-helper.{ts,tsx}",
  "**/test-helpers.{ts,tsx}",
  "**/*-test-utils.{ts,tsx}",
  "**/test-utils.{ts,tsx}",
  "**/*.integration-helper.{ts,tsx}",
  "**/*.e2e-helper.{ts,tsx}",
  "tools/testing/fixtures/rule-tester.ts",
  "**/testing/**",
] as const;

const BASE_REPO_ESLINT_CONFIG = defineConfig(
  {
    ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**"],
  },
  {
    linterOptions: {
      noInlineConfig: true,
      reportUnusedDisableDirectives: "error",
    },
  },
  eslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    plugins: {
      orca: orcaPlugin,
      sonarjs,
    },
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-assertions": [
        "error",
        { assertionStyle: "never" },
      ],
      "@typescript-eslint/no-floating-promises": [
        "error",
        { ignoreVoid: false },
      ],
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-expect-error": true,
          "ts-ignore": true,
          "ts-nocheck": true,
          "ts-check": false,
        },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          args: "all",
          caughtErrors: "all",
          ignoreRestSiblings: false,
        },
      ],
      "@typescript-eslint/switch-exhaustiveness-check": [
        "error",
        { considerDefaultExhaustiveForUnions: false },
      ],
      "@typescript-eslint/strict-boolean-expressions": [
        "error",
        {
          allowString: false,
          allowNumber: false,
          allowNullableObject: false,
          allowNullableBoolean: false,
          allowNullableString: false,
          allowNullableNumber: false,
          allowAny: false,
        },
      ],
      "no-shadow": "off",
      "@typescript-eslint/no-shadow": "error",
      eqeqeq: ["error", "always"],
      "@typescript-eslint/explicit-module-boundary-types": "error",
      "sonarjs/cognitive-complexity": ["error", 15],
      "max-depth": ["error", 3],
      "max-lines-per-function": [
        "error",
        { max: 60, skipBlankLines: true, skipComments: true },
      ],
      "max-lines": [
        "error",
        { max: 300, skipBlankLines: true, skipComments: true },
      ],
      "orca/no-swallowed-error": "error",
      "orca/no-direct-json-parse": "error",
      "orca/no-coverage-ignore-comment": "error",
      "orca/no-todo-comment": "error",
    },
  },
  {
    files: ["apps/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}"],
    ignores: ["packages/i18n/zh-CN/**", "**/*.test.{ts,tsx}"],
    rules: {
      "orca/no-chinese-in-source": "error",
    },
  },
  {
    files: ["apps/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}"],
    ignores: ["**/*.test.{ts,tsx}"],
    rules: {
      "orca/no-hardcoded-jsx-text": "error",
    },
  },
  {
    files: ["apps/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}", "tools/**/*.{ts,tsx}"],
    ignores: [
      // ADR 0012「程序内部」单独登记：防泄露替身 tools/guard/ 是单独安装的快照，不走本检查。
      "tools/guard/**",
      ...SINGLE_SOURCE_TEST_AND_FIXTURE_IGNORES,
    ],
    rules: {
      "orca/no-duplicated-conventions": "error",
    },
  },
  {
    files: [
      "packages/contract/src/api-definition/parse-json.ts",
      "packages/host-runtime/src/claude-statusline/bridge-quota-dump.ts",
    ],
    rules: {
      "orca/no-direct-json-parse": "off",
    },
  },
  {
    files: ["apps/server/src/**/*.ts", "packages/**/*.ts"],
    ignores: [
      "**/*.test.ts",
      "**/*-test-fixture.ts",
      "**/*.integration-helper.ts",
      "**/*.e2e-helper.ts",
      "apps/server/src/adapters/claude-permission-hook.ts",
      "apps/server/src/adapters/front-gate/research-http-adapter.ts",
    ],
    rules: {
      "no-restricted-globals": [
        "error",
        ...RESTRICTED_NETWORK_GLOBALS.map((name) => ({
          name,
          message: RESTRICTED_NETWORK_GLOBAL_MESSAGE,
        })),
      ],
      "no-restricted-properties": [
        "error",
        ...GLOBAL_NETWORK_CONTAINERS.flatMap((object) =>
          RESTRICTED_NETWORK_GLOBALS.map((property) => ({
            object,
            property,
            message: RESTRICTED_NETWORK_GLOBAL_MESSAGE,
          })),
        ),
      ],
    },
  },
  createBoardStorageRestrictionConfig(SINGLE_SOURCE_TEST_AND_FIXTURE_IGNORES),
  {
    files: ["vitest.config.ts"],
    rules: {
      "orca/no-test-retry": "error",
    },
  },
  {
    files: ["tools/**/*.ts"],
    rules: {
      "orca/no-unbounded-test-compile": "error",
    },
  },
  {
    files: [
      "**/*.test.{ts,tsx}",
      "**/testing/**/*.{ts,tsx}",
    ],
    plugins: {
      vitest,
    },
    rules: {
      "vitest/no-disabled-tests": "error",
      "vitest/no-focused-tests": "error",
      "vitest/expect-expect": "error",
      "vitest/no-conditional-expect": "error",
      "orca/no-fixed-sleep-in-test": "error",
      "orca/no-mock-own-modules": "error",
      "orca/no-test-retry": "error",
      "orca/no-test-timeout-override": "error",
      "orca/no-unbounded-test-compile": "error",
    },
  },
  {
    // 假 herdr-core 要像真的一样定时给订阅者发心跳：定时发送本身就是要模仿、要测的行为，不是测试在干等（#1719）。
    // 只放行这一个文件，别改成通配。
    files: ["apps/server/src/testing/fake-herdr-heartbeat.ts"],
    rules: {
      "orca/no-fixed-sleep-in-test": "off",
    },
  },
  {
    // verify:ios 进程树清理与本机测试并发跨进程互斥锁（非测试代码），需要定时器作轮询/兜底唤醒
    files: [
      "tools/testing/ios-sim-check/process-tree.ts",
      "tools/testing/test-concurrency/test-concurrency-mutex.ts",
    ],
    rules: {
      "orca/no-fixed-sleep-in-test": "off",
    },
  },
  {
    // 测试文件放宽到 500 行，让同一功能的用例并进一个文件；夹具和业务源码仍是 300 行。
    files: ["**/*.test.{ts,tsx}"],
    rules: {
      "max-lines": [
        "error",
        { max: 500, skipBlankLines: true, skipComments: true },
      ],
    },
  },
  createSourceTextReadConfig(import.meta.dirname),
  {
    files: ["**/*.test.{ts,tsx}"],
    ignores: [
      "**/*.integration.test.{ts,tsx}",
      "**/*.e2e.test.{ts,tsx}",
    ],
    rules: {
      "orca/no-heavy-ops-in-unit-test": "error",
    },
  },
  {
    ...reactRecommended,
    files: ["apps/board/**/*.{ts,tsx}"],
  },
  {
    files: ["apps/board/**/*.{ts,tsx}"],
    plugins: reactHooks.configs.flat.recommended.plugins,
    rules: {
      ...reactHooks.configs.flat.recommended.rules,
      "react-hooks/exhaustive-deps": "error",
      "react-hooks/incompatible-library": "error",
      "react-hooks/unsupported-syntax": "error",
      "@eslint-react/rules-of-hooks": "off",
      "@eslint-react/exhaustive-deps": "off",
      "@eslint-react/error-boundaries": "off",
      "@eslint-react/purity": "off",
      "@eslint-react/set-state-in-effect": "off",
      "@eslint-react/set-state-in-render": "off",
      "@eslint-react/static-components": "off",
      "@eslint-react/unsupported-syntax": "off",
      "@eslint-react/use-memo": "off",
    },
  },
  {
    files: [".dependency-cruiser.mjs"],
    ...tseslint.configs.disableTypeChecked,
    rules: {
      ...tseslint.configs.disableTypeChecked.rules,
      "@typescript-eslint/explicit-module-boundary-types": "off",
    },
  },
);

export function createRepoEslintConfig(): ReturnType<typeof defineConfig> {
  return defineConfig(BASE_REPO_ESLINT_CONFIG, {
    files: ["apps/board/src/**/*.{ts,tsx}"],
    plugins: {
      "better-tailwindcss": betterTailwindcss,
    },
    settings: {
      "better-tailwindcss": {
        entryPoint: BOARD_TAILWIND_ENTRY_POINT,
      },
    },
    rules: {
      "better-tailwindcss/no-unknown-classes": "error",
    },
  });
}

export default createRepoEslintConfig();
