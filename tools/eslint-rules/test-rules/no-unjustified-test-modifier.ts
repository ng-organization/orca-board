import { AST_NODE_TYPES, type TSESTree } from "@typescript-eslint/utils";
import {
  getObjectPropertyName,
  getStaticMemberName,
  hasStandaloneGuardReasonComment,
  isTestBlockCallee,
} from "../core/ast-nodes.ts";
import { createOrcaRule } from "../core/rule-creator.ts";

type MessageId = "noUnjustifiedTestModifier";

const GUARDED_MODIFIERS = new Set(["skipIf", "runIf", "todo", "fails"]);
const GUARDED_OPTION_MODIFIERS = new Set(["skip", "todo", "fails"]);

function checkModifierOptionObject(
  obj: TSESTree.ObjectExpression,
  callStartLine: number,
  sourceCode: Readonly<{
    readonly getAllComments: () => readonly TSESTree.Comment[];
    readonly lines: readonly string[];
  }>,
  report: (prop: TSESTree.Property, modifier: string) => void,
): void {
  for (const prop of obj.properties) {
    if (prop.type !== AST_NODE_TYPES.Property) {
      continue;
    }
    const modifier = getObjectPropertyName(prop);
    if (modifier === null || !GUARDED_OPTION_MODIFIERS.has(modifier)) {
      continue;
    }
    if (prop.value.type === AST_NODE_TYPES.Literal && prop.value.value === false) {
      continue;
    }
    const hasReason =
      hasStandaloneGuardReasonComment(sourceCode, callStartLine) ||
      (prop.loc.start.line !== callStartLine &&
        hasStandaloneGuardReasonComment(sourceCode, prop.loc.start.line));
    if (!hasReason) {
      report(prop, modifier);
    }
  }
}

export const noUnjustifiedTestModifierRule = createOrcaRule<[], MessageId>({
  name: "no-unjustified-test-modifier",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: {
      description:
        "禁止在 it/test/describe 上无理由使用 skipIf、runIf、todo、fails（含串接和选项写法）",
    },
    schema: [],
    messages: {
      noUnjustifiedTestModifier:
        "测试中禁止无理由使用 .{{modifier}}。若确有平台或环境限制，请在其上一行添加 `// test-guard-reason: <非空理由>`（见 docs/adr/0012-code-standards-layout-docs.md）。",
    },
  },
  create(context) {
    const reportModifier = (node: TSESTree.Node, modifier: string): void => {
      context.report({
        node,
        messageId: "noUnjustifiedTestModifier",
        data: { modifier },
      });
    };

    return {
      MemberExpression(node) {
        const modifier = getStaticMemberName(node);
        if (modifier === null || !GUARDED_MODIFIERS.has(modifier)) {
          return;
        }
        if (!isTestBlockCallee(node.object)) {
          return;
        }
        if (
          hasStandaloneGuardReasonComment(
            context.sourceCode,
            node.property.loc.start.line,
          )
        ) {
          return;
        }
        reportModifier(node, modifier);
      },
      CallExpression(node) {
        if (!isTestBlockCallee(node.callee)) {
          return;
        }
        for (const arg of node.arguments) {
          if (arg.type === AST_NODE_TYPES.ObjectExpression) {
            checkModifierOptionObject(
              arg,
              node.loc.start.line,
              context.sourceCode,
              reportModifier,
            );
          }
        }
      },
    };
  },
});
