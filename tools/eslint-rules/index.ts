import { noChineseInSourceRule } from "./i18n/no-chinese-in-source.ts";
import { noCoverageIgnoreCommentRule } from "./comments/no-coverage-ignore-comment.ts";
import { noDirectJsonParseRule } from "./errors/no-direct-json-parse.ts";
import { noDuplicatedConventionsRule } from "./conventions-single-source/no-duplicated-conventions.ts";
import { noFixedSleepInTestRule } from "./test-rules/no-fixed-sleep-in-test.ts";
import { noHardcodedJsxTextRule } from "./i18n/no-hardcoded-jsx-text.ts";
import { noHeavyOpsInUnitTestRule } from "./test-rules/no-heavy-ops-in-unit-test.ts";
import { noMockOwnModulesRule } from "./test-rules/no-mock-own-modules.ts";
import { noSourceTextReadInTestRule } from "./test-rules/no-source-text-read-in-test.ts";
import { noSwallowedErrorRule } from "./errors/no-swallowed-error.ts";
import { noTestRetryRule } from "./test-rules/no-test-retry.ts";
import { noTestTimeoutOverrideRule } from "./test-rules/no-test-timeout-override.ts";
import { noTodoCommentRule } from "./comments/no-todo-comment.ts";
import { noUnboundedTestCompileRule } from "./test-rules/no-unbounded-test-compile.ts";
import { noUnjustifiedTestModifierRule } from "./test-rules/no-unjustified-test-modifier.ts";

/**
 * 与 typescript-eslint 的 CompatiblePlugin 保持一致：
 * ESLint 10 defineConfig 的通用 Plugin.rules 类型与 @typescript-eslint/utils 的
 * TSESLint.RuleModule 存在逆变差异，因此对外暴露结构兼容的插件元数据接口。
 */
export interface LocalEslintPlugin {
  readonly meta: {
    readonly name: string;
    readonly version: string;
  };
}

const localPlugin = {
  meta: {
    name: "@orca-board/eslint-plugin-local",
    version: "0.0.0",
  },
  rules: {
    "no-chinese-in-source": noChineseInSourceRule,
    "no-coverage-ignore-comment": noCoverageIgnoreCommentRule,
    "no-direct-json-parse": noDirectJsonParseRule,
    "no-duplicated-conventions": noDuplicatedConventionsRule,
    "no-fixed-sleep-in-test": noFixedSleepInTestRule,
    "no-hardcoded-jsx-text": noHardcodedJsxTextRule,
    "no-heavy-ops-in-unit-test": noHeavyOpsInUnitTestRule,
    "no-mock-own-modules": noMockOwnModulesRule,
    "no-source-text-read-in-test": noSourceTextReadInTestRule,
    "no-swallowed-error": noSwallowedErrorRule,
    "no-test-retry": noTestRetryRule,
    "no-test-timeout-override": noTestTimeoutOverrideRule,
    "no-todo-comment": noTodoCommentRule,
    "no-unbounded-test-compile": noUnboundedTestCompileRule,
    "no-unjustified-test-modifier": noUnjustifiedTestModifierRule,
  },
};

export const orcaPlugin: LocalEslintPlugin = localPlugin;
