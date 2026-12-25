import { AST_NODE_TYPES, AST_TOKEN_TYPES, type TSESTree } from "@typescript-eslint/utils";
import { getStaticMemberName, isTestBlockCallee } from "../core/ast-nodes.ts";
import { createOrcaRule } from "../core/rule-creator.ts";

type MessageId = "noUnjustifiedTestModifier";

const GUARDED_MODIFIERS = new Set(["skipIf", "runIf", "todo", "fails"]);
const REASON_COMMENT_RE = /^\s*test-guard-reason:\s*\S/u;

function findStatementStartLine(node: TSESTree.Node): number {
  let current: TSESTree.Node = node;
  while (
    current.parent !== undefined &&
    current.parent.type !== AST_NODE_TYPES.Program &&
    current.parent.type !== AST_NODE_TYPES.BlockStatement
  ) {
    current = current.parent;
  }
  return current.loc.start.line;
}

function hasGuardReasonComment(
  node: TSESTree.Node,
  comments: readonly TSESTree.Comment[],
): boolean {
  const targetLine = findStatementStartLine(node);
  return comments.some(
    (comment) =>
      comment.type === AST_TOKEN_TYPES.Line &&
      comment.loc.end.line === targetLine - 1 &&
      REASON_COMMENT_RE.test(comment.value),
  );
}

export const noUnjustifiedTestModifierRule = createOrcaRule<[], MessageId>({
  name: "no-unjustified-test-modifier",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: {
      description:
        "禁止在 it/test/describe 上无理由使用 skipIf、runIf、todo、fails（含串接写法）",
    },
    schema: [],
    messages: {
      noUnjustifiedTestModifier:
        "测试中禁止无理由使用 .{{modifier}}。若确有平台或环境限制，请在其上一行添加 `// test-guard-reason: <非空理由>`（见 docs/adr/0012-code-standards-layout-docs.md）。",
    },
  },
  create(context) {
    const comments = context.sourceCode.getAllComments();
    return {
      MemberExpression(node) {
        const modifier = getStaticMemberName(node);
        if (modifier === null || !GUARDED_MODIFIERS.has(modifier)) {
          return;
        }
        if (!isTestBlockCallee(node.object)) {
          return;
        }
        if (hasGuardReasonComment(node, comments)) {
          return;
        }
        context.report({
          node,
          messageId: "noUnjustifiedTestModifier",
          data: { modifier },
        });
      },
    };
  },
});
