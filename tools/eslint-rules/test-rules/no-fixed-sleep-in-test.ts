import { AST_NODE_TYPES, type TSESTree } from "@typescript-eslint/utils";
import {
  GLOBAL_ROOTS,
  getStaticMemberName,
  hasStandaloneGuardReasonComment,
} from "../core/ast-nodes.ts";
import { createOrcaRule } from "../core/rule-creator.ts";

type MessageId = "noFixedSleep";

const TIMER_FUNCTIONS = new Set(["setTimeout", "setInterval"]);
const SLEEP_HELPER_NAMES = new Set(["sleep", "delay", "waitMs", "pause"]);
const TIMERS_PROMISES_SOURCES = new Set([
  "node:timers/promises",
  "timers/promises",
]);

function formatWaitForTimeoutName(object: TSESTree.Expression): string {
  if (object.type === AST_NODE_TYPES.Identifier) {
    return `${object.name}.waitForTimeout`;
  }
  if (object.type === AST_NODE_TYPES.MemberExpression) {
    return `${getStaticMemberName(object) ?? "page"}.waitForTimeout`;
  }
  return "page.waitForTimeout";
}

function getForbiddenCalleeName(node: TSESTree.CallExpression): string | null {
  const { callee } = node;
  if (callee.type === AST_NODE_TYPES.Identifier) {
    if (TIMER_FUNCTIONS.has(callee.name)) {
      return callee.name;
    }
    if (SLEEP_HELPER_NAMES.has(callee.name) && node.arguments.length > 0) {
      return callee.name;
    }
    return null;
  }
  if (callee.type !== AST_NODE_TYPES.MemberExpression) {
    return null;
  }
  const propName = getStaticMemberName(callee);
  if (propName === null) {
    return null;
  }
  if (propName === "waitForTimeout") {
    return formatWaitForTimeoutName(callee.object);
  }
  if (callee.object.type !== AST_NODE_TYPES.Identifier) {
    return null;
  }
  if (GLOBAL_ROOTS.has(callee.object.name) && TIMER_FUNCTIONS.has(propName)) {
    return `${callee.object.name}.${propName}`;
  }
  if (callee.object.name === "scheduler" && propName === "wait") {
    return "scheduler.wait";
  }
  return null;
}

export const noFixedSleepInTestRule = createOrcaRule<[], MessageId>({
  name: "no-fixed-sleep-in-test",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: {
      description: "禁止在测试中按固定毫秒等待，防止测试慢且不稳定",
    },
    schema: [],
    messages: {
      noFixedSleep:
        "测试中禁止按固定毫秒等待（{{name}}）。请改为等待具体事件或 Promise 条件就绪，或使用 vi.useFakeTimers() 配合 vi.advanceTimersByTime()；只有页面对象的 waitForTimeout 确实要按时长等时，可在其上一行单独写 `// test-guard-reason: <非空理由>` 留下，其余写法写了理由也不放行（见 docs/adr/0012-code-standards-layout-docs.md）。",
    },
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        if (TIMERS_PROMISES_SOURCES.has(node.source.value)) {
          context.report({
            node,
            messageId: "noFixedSleep",
            data: { name: node.source.value },
          });
        }
      },
      CallExpression(node) {
        const forbiddenName = getForbiddenCalleeName(node);
        if (forbiddenName === null) {
          return;
        }
        if (
          forbiddenName.endsWith("waitForTimeout") &&
          hasStandaloneGuardReasonComment(context.sourceCode, node.loc.start.line)
        ) {
          return;
        }
        context.report({
          node,
          messageId: "noFixedSleep",
          data: { name: forbiddenName },
        });
      },
    };
  },
});
