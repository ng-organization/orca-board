import { AST_NODE_TYPES, type TSESLint, type TSESTree } from "@typescript-eslint/utils";
import { isDirectRejectedHandler } from "./no-swallowed-error-checks.ts";

type JumpNode = TSESTree.BreakStatement | TSESTree.ContinueStatement;
type FunctionNode = TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression | TSESTree.FunctionDeclaration;

const REASON_KEYS: ReadonlySet<string> = new Set(["reason", "kind", "code"]);
const LOOPS: ReadonlySet<AST_NODE_TYPES> = new Set([
  AST_NODE_TYPES.ForStatement,
  AST_NODE_TYPES.ForInStatement,
  AST_NODE_TYPES.ForOfStatement,
  AST_NODE_TYPES.WhileStatement,
  AST_NODE_TYPES.DoWhileStatement,
]);

function stmtHasUnnestedBreak(stmt: TSESTree.Statement): boolean {
  if (stmt.type === AST_NODE_TYPES.BreakStatement) return true;
  if (stmt.type === AST_NODE_TYPES.LabeledStatement) return stmtHasUnnestedBreak(stmt.body);
  if (stmt.type === AST_NODE_TYPES.BlockStatement) return stmt.body.some(stmtHasUnnestedBreak);
  if (stmt.type === AST_NODE_TYPES.IfStatement) {
    return (
      stmtHasUnnestedBreak(stmt.consequent) ||
      (stmt.alternate !== null && stmtHasUnnestedBreak(stmt.alternate))
    );
  }
  if (stmt.type === AST_NODE_TYPES.TryStatement) {
    return (
      stmtHasUnnestedBreak(stmt.block) ||
      (stmt.handler !== null && stmtHasUnnestedBreak(stmt.handler.body)) ||
      (stmt.finalizer !== null && stmtHasUnnestedBreak(stmt.finalizer))
    );
  }
  return false;
}

function switchAlwaysTerminates(stmt: TSESTree.SwitchStatement): boolean {
  if (!stmt.cases.some((switchCase) => switchCase.test === null)) return false;
  for (let idx = 0; idx < stmt.cases.length; idx += 1) {
    const switchCase = stmt.cases[idx];
    if (switchCase === undefined) return false;
    if (switchCase.consequent.length === 0) {
      if (idx === stmt.cases.length - 1) return false;
      continue;
    }
    if (
      switchCase.consequent.some(stmtHasUnnestedBreak) ||
      !switchCase.consequent.some(statementAlwaysTerminates)
    ) {
      return false;
    }
  }
  return true;
}

function statementAlwaysTerminates(stmt: TSESTree.Statement): boolean {
  if (
    stmt.type === AST_NODE_TYPES.ReturnStatement ||
    stmt.type === AST_NODE_TYPES.ThrowStatement
  ) {
    return true;
  }
  if (stmt.type === AST_NODE_TYPES.BlockStatement) {
    return stmt.body.some(statementAlwaysTerminates);
  }
  if (stmt.type === AST_NODE_TYPES.IfStatement) {
    return (
      stmt.alternate !== null &&
      statementAlwaysTerminates(stmt.consequent) &&
      statementAlwaysTerminates(stmt.alternate)
    );
  }
  if (stmt.type === AST_NODE_TYPES.SwitchStatement) return switchAlwaysTerminates(stmt);
  if (stmt.type === AST_NODE_TYPES.TryStatement) {
    if (stmt.finalizer !== null && statementAlwaysTerminates(stmt.finalizer)) return true;
    return (
      statementAlwaysTerminates(stmt.block) &&
      (stmt.handler === null || statementAlwaysTerminates(stmt.handler.body))
    );
  }
  return false;
}

function isFunctionNode(node: TSESTree.Node): node is FunctionNode {
  return (
    node.type === AST_NODE_TYPES.ArrowFunctionExpression ||
    node.type === AST_NODE_TYPES.FunctionExpression ||
    node.type === AST_NODE_TYPES.FunctionDeclaration
  );
}

function unwrapType(node: TSESTree.Node): TSESTree.Node {
  return node.type === AST_NODE_TYPES.TSAsExpression || node.type === AST_NODE_TYPES.TSSatisfiesExpression
    ? unwrapType(node.expression)
    : node;
}

function staticKey(prop: TSESTree.ObjectLiteralElement): string | null {
  if (prop.type === AST_NODE_TYPES.SpreadElement || prop.computed) return null;
  return prop.key.type === AST_NODE_TYPES.Identifier ? prop.key.name : String(prop.key.value);
}

function isReasonProperty(prop: TSESTree.ObjectLiteralElement): boolean {
  const key = staticKey(prop);
  if (key === null || !REASON_KEYS.has(key) || prop.type !== AST_NODE_TYPES.Property) return false;
  const value = unwrapType(prop.value);
  if (value.type === AST_NODE_TYPES.Literal) return typeof value.value === "string" && value.value !== "";
  if (value.type === AST_NODE_TYPES.Identifier) return value.name !== "undefined";
  return value.type === AST_NODE_TYPES.MemberExpression;
}

function isReasonedObject(expr: TSESTree.Expression | null): boolean {
  const object = expr === null ? null : unwrapType(expr);
  if (object?.type !== AST_NODE_TYPES.ObjectExpression) return false;
  const { properties } = object;
  return properties.some(
    (prop, index) =>
      isReasonProperty(prop) &&
      properties.slice(index + 1).every((later) => {
        const key = staticKey(later);
        return key !== null && key !== staticKey(prop);
      }),
  );
}

function jumpsOutOf(jump: JumpNode, body: TSESTree.BlockStatement): boolean {
  if (jump.label !== null) return true;
  let node: TSESTree.Node = jump.parent;
  while (node !== body && node.type !== AST_NODE_TYPES.Program) {
    if (LOOPS.has(node.type)) return false;
    if (jump.type === AST_NODE_TYPES.BreakStatement && node.type === AST_NODE_TYPES.SwitchStatement) return false;
    node = node.parent;
  }
  return true;
}

function isInsideRejectedCallback(node: TSESTree.CatchClause): boolean {
  let current: TSESTree.Node = node.parent;
  while (current.type !== AST_NODE_TYPES.Program && !isFunctionNode(current)) current = current.parent;
  return (
    (current.type === AST_NODE_TYPES.ArrowFunctionExpression || current.type === AST_NODE_TYPES.FunctionExpression) &&
    isDirectRejectedHandler(current)
  );
}

/** 只在改前要报 discardedError 时才问：这个 catch 的每条出路都写明了原因，返回值又不归失败回调，就放过。 */
export function isReasonedCatch(
  sourceCode: Readonly<TSESLint.SourceCode>,
  node: TSESTree.CatchClause,
): boolean {
  const { body } = node;
  const hasUnreasonedExit = (current: TSESTree.Node): boolean => {
    if (isFunctionNode(current)) return false;
    if (current.type === AST_NODE_TYPES.ReturnStatement) return !isReasonedObject(current.argument);
    if (current.type === AST_NODE_TYPES.BreakStatement || current.type === AST_NODE_TYPES.ContinueStatement) {
      return jumpsOutOf(current, body);
    }
    return (sourceCode.visitorKeys[current.type] ?? []).some((key) => {
      const child: unknown = Reflect.get(current, key);
      return (Array.isArray(child) ? child : [child]).some((item) => isNode(item) && hasUnreasonedExit(item));
    });
  };
  return !isInsideRejectedCallback(node) && statementAlwaysTerminates(body) && !hasUnreasonedExit(body);
}

function isNode(value: unknown): value is TSESTree.Node {
  return typeof value === "object" && value !== null && "type" in value;
}
