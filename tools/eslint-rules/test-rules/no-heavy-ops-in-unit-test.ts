import { AST_NODE_TYPES, type TSESTree } from "@typescript-eslint/utils";
import { extractStaticString } from "../core/ast-nodes.ts";
import { createOrcaRule } from "../core/rule-creator.ts";

type MessageId = "noHeavyOpsInUnitTest";

const FORBIDDEN_EXACT_MODULES: ReadonlySet<string> = new Set([
  "node:child_process",
  "child_process",
  "node:worker_threads",
  "worker_threads",
]);

const FORBIDDEN_PACKAGE_PREFIXES: readonly string[] = [
  "eslint",
  "typescript",
  "dependency-cruiser",
];

const NON_UNIT_TEST_FILE_PATTERN = /\.(?:integration|e2e)\.test\.tsx?$/u;

function isNonUnitTestFile(filename: string): boolean {
  return NON_UNIT_TEST_FILE_PATTERN.test(filename.replaceAll("\\", "/"));
}

function isForbiddenHeavyModule(specifier: string): boolean {
  if (FORBIDDEN_EXACT_MODULES.has(specifier)) {
    return true;
  }
  return FORBIDDEN_PACKAGE_PREFIXES.some(
    (prefix) => specifier === prefix || specifier.startsWith(`${prefix}/`),
  );
}

function isRequireCall(node: TSESTree.CallExpression): boolean {
  return (
    node.callee.type === AST_NODE_TYPES.Identifier &&
    node.callee.name === "require"
  );
}

export const noHeavyOpsInUnitTestRule = createOrcaRule<[], MessageId>({
  name: "no-heavy-ops-in-unit-test",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: {
      description: "禁止在纯单元测试中引入子进程、线程或完整编译器/检查器模块",
    },
    schema: [],
    messages: {
      noHeavyOpsInUnitTest:
        '单元测试（*.test.ts）禁止引入重型或进程类模块 "{{source}}"。单元测试应保持纯内存运行（3 秒限时），请改为测试纯函数或注入轻量内存替身；确需起子进程或调用真实 ESLint/TypeScript/CLI 的测试请移入 *.integration.test.ts（5 秒限时）或 *.e2e.test.ts（20 秒限时）（见 Issue #59）。',
    },
  },
  create(context) {
    if (isNonUnitTestFile(context.filename)) {
      return {};
    }

    const checkSpecifier = (node: TSESTree.Node, specifier: string | null): void => {
      if (specifier !== null && isForbiddenHeavyModule(specifier)) {
        context.report({
          node,
          messageId: "noHeavyOpsInUnitTest",
          data: { source: specifier },
        });
      }
    };

    return {
      ImportDeclaration(node) {
        checkSpecifier(node.source, node.source.value);
      },
      ImportExpression(node) {
        checkSpecifier(node.source, extractStaticString(node.source));
      },
      CallExpression(node) {
        if (!isRequireCall(node)) {
          return;
        }
        const firstArg = node.arguments[0];
        if (firstArg !== undefined) {
          checkSpecifier(firstArg, extractStaticString(firstArg));
        }
      },
    };
  },
});
