import { AST_NODE_TYPES, type TSESTree } from "@typescript-eslint/utils";
import { getObjectPropertyName, getStaticMemberName } from "../core/ast-nodes.ts";
import { createOrcaRule } from "../core/rule-creator.ts";

type MessageId = "noUnboundedEslint" | "noFullProjectCreateProgram";

function isNamedCallee(callee: TSESTree.Expression, targetName: string): boolean {
  if (callee.type === AST_NODE_TYPES.Identifier) {
    return callee.name === targetName;
  }
  if (callee.type === AST_NODE_TYPES.MemberExpression) {
    return getStaticMemberName(callee) === targetName;
  }
  return false;
}

function getPropertyValue(
  obj: TSESTree.ObjectExpression,
  propName: string,
): TSESTree.Node | null {
  for (const prop of obj.properties) {
    if (prop.type !== AST_NODE_TYPES.Property) {
      continue;
    }
    if (getObjectPropertyName(prop) === propName) {
      return prop.value;
    }
  }
  return null;
}

function isDisableTypeCheckedNode(node: TSESTree.Node): boolean {
  if (node.type === AST_NODE_TYPES.MemberExpression) {
    const memberName = getStaticMemberName(node);
    return memberName === "disableTypeChecked" || memberName === "disable-type-checked";
  }
  if (node.type === AST_NODE_TYPES.Property) {
    return (
      getObjectPropertyName(node) === "projectService" &&
      node.value.type === AST_NODE_TYPES.Literal &&
      node.value.value === false
    );
  }
  return false;
}

function isAstNode(value: unknown): value is TSESTree.Node {
  return (
    value !== null &&
    typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string"
  );
}

function appendAstNodes(target: TSESTree.Node[], value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isAstNode(item)) {
        target.push(item);
      }
    }
    return;
  }
  if (isAstNode(value)) {
    target.push(value);
  }
}

function collectChildNodes(node: TSESTree.Node): readonly TSESTree.Node[] {
  const children: TSESTree.Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") {
      continue;
    }
    appendAstNodes(children, value);
  }
  return children;
}

function someNodeInSubtree(
  root: TSESTree.Node,
  predicate: (node: TSESTree.Node) => boolean,
): boolean {
  const stack: TSESTree.Node[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      continue;
    }
    if (predicate(current)) {
      return true;
    }
    stack.push(...collectChildNodes(current));
  }
  return false;
}

function isBoundedEslintConfig(optionsArg: TSESTree.CallExpressionArgument | undefined): boolean {
  if (optionsArg === undefined || optionsArg.type !== AST_NODE_TYPES.ObjectExpression) {
    return false;
  }
  const overrideConfigFile = getPropertyValue(optionsArg, "overrideConfigFile");
  if (
    overrideConfigFile !== null &&
    overrideConfigFile.type === AST_NODE_TYPES.Literal &&
    overrideConfigFile.value === true
  ) {
    return true;
  }
  const overrideConfig = getPropertyValue(optionsArg, "overrideConfig");
  if (overrideConfig === null) {
    return false;
  }
  return someNodeInSubtree(overrideConfig, isDisableTypeCheckedNode);
}

function referencesFileNamesProperty(node: TSESTree.Node): boolean {
  return (
    node.type === AST_NODE_TYPES.MemberExpression &&
    getStaticMemberName(node) === "fileNames"
  );
}

export const noUnboundedTestCompileRule = createOrcaRule<[], MessageId>({
  name: "no-unbounded-test-compile",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: {
      description: "禁止在测试或测试辅助代码中冷启动整仓 ESLint 类型服务或全仓 ts.createProgram",
    },
    schema: [],
    messages: {
      noUnboundedEslint:
        "测试或辅助代码中禁止直接启动带整仓 TypeScript projectService 的 new ESLint(...)（冷启动全仓类型服务在 CI 上会导致超时）。请改用 tools/testing/fixtures/eslint-runner.ts 的 createSyntaxOnlyRepoEslint()（关闭类型服务）或 lintMinimalTypedSamples()（最小临时 tsconfig + projectService: false），或显式设置 overrideConfigFile: true（见 Issue #59）。",
      noFullProjectCreateProgram:
        "测试或辅助代码中禁止把 tsconfig 解析出的整仓 fileNames 传给 ts.createProgram(...)（全仓编译在 CI 上会导致超时）。请只传入最小虚拟样例文件路径数组，并仅对样例文件调用 ts.getPreEmitDiagnostics(program, sourceFile)（见 Issue #59）。",
    },
  },
  create(context) {
    return {
      NewExpression(node) {
        if (!isNamedCallee(node.callee, "ESLint")) {
          return;
        }
        if (!isBoundedEslintConfig(node.arguments[0])) {
          context.report({ node, messageId: "noUnboundedEslint" });
        }
      },
      CallExpression(node) {
        if (!isNamedCallee(node.callee, "createProgram")) {
          return;
        }
        const rootNamesArg = node.arguments[0];
        if (
          rootNamesArg !== undefined &&
          someNodeInSubtree(rootNamesArg, referencesFileNamesProperty)
        ) {
          context.report({
            node: rootNamesArg,
            messageId: "noFullProjectCreateProgram",
          });
        }
      },
    };
  },
});
