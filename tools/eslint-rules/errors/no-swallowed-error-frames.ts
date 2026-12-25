import { AST_NODE_TYPES, type TSESLint, type TSESTree } from "@typescript-eslint/utils";

export interface HandlerFrame {
  readonly kind: "handler";
  readonly node:
    | TSESTree.CatchClause
    | TSESTree.ArrowFunctionExpression
    | TSESTree.FunctionExpression;
  readonly isCallback: boolean;
  readonly hasParam: boolean;
  readonly allowReasonedExit: boolean;
  hasThrow: boolean;
  hasSwallowReturn: boolean;
  hasUnreasonedReturn: boolean;
  hasEscapeJump: boolean;
}

interface BarrierFrame {
  readonly kind: "barrier";
}

export type Frame = HandlerFrame | BarrierFrame;

export function createHandlerFrame(
  node: HandlerFrame["node"],
  isCallback: boolean,
  hasParam: boolean,
  allowReasonedExit = true,
): HandlerFrame {
  return {
    kind: "handler",
    node,
    isCallback,
    hasParam,
    allowReasonedExit,
    hasThrow: false,
    hasSwallowReturn: false,
    hasUnreasonedReturn: false,
    hasEscapeJump: false,
  };
}

export function topHandler(stack: readonly Frame[]): HandlerFrame | null {
  const top = stack[stack.length - 1];
  return top !== undefined && top.kind === "handler" ? top : null;
}

export function mergeExitFlagsToParent(parent: HandlerFrame, child: HandlerFrame): void {
  if (child.hasSwallowReturn) {
    parent.hasSwallowReturn = true;
  }
  if (child.hasUnreasonedReturn) {
    parent.hasUnreasonedReturn = true;
  }
}

function unwrapFinallyCall(
  current: TSESTree.Expression,
  parent: TSESTree.Node,
): TSESTree.CallExpression | null {
  if (
    parent.type === AST_NODE_TYPES.MemberExpression &&
    parent.object === current &&
    !parent.computed &&
    parent.property.type === AST_NODE_TYPES.Identifier &&
    parent.property.name === "finally" &&
    parent.parent.type === AST_NODE_TYPES.CallExpression &&
    parent.parent.callee === parent
  ) {
    return parent.parent;
  }
  return null;
}

function unwrapTransparentExprParent(
  current: TSESTree.Expression,
  parent: TSESTree.Node,
): TSESTree.Expression | null {
  if (
    parent.type === AST_NODE_TYPES.AwaitExpression ||
    parent.type === AST_NODE_TYPES.ChainExpression ||
    parent.type === AST_NODE_TYPES.TSAsExpression ||
    parent.type === AST_NODE_TYPES.TSSatisfiesExpression ||
    parent.type === AST_NODE_TYPES.TSNonNullExpression
  ) {
    return parent;
  }
  if (
    parent.type === AST_NODE_TYPES.SequenceExpression &&
    parent.expressions[parent.expressions.length - 1] === current
  ) {
    return parent;
  }
  return null;
}

function isDiscardedInParent(current: TSESTree.Expression, parent: TSESTree.Node): boolean {
  if (parent.type === AST_NODE_TYPES.ExpressionStatement) return true;
  if (parent.type === AST_NODE_TYPES.UnaryExpression && parent.operator === "void") return true;
  if (parent.type === AST_NODE_TYPES.ForStatement) {
    return parent.init === current || parent.update === current;
  }
  return (
    parent.type === AST_NODE_TYPES.SequenceExpression &&
    parent.expressions[parent.expressions.length - 1] !== current
  );
}

export function isRejectedCallResultDiscarded(expr: TSESTree.Expression): boolean {
  const { parent } = expr;
  if (isDiscardedInParent(expr, parent)) return true;
  const nextExpr =
    unwrapFinallyCall(expr, parent) ?? unwrapTransparentExprParent(expr, parent);
  return nextExpr !== null && isRejectedCallResultDiscarded(nextExpr);
}

function isLoopStatement(node: TSESTree.Node): boolean {
  return (
    node.type === AST_NODE_TYPES.ForStatement ||
    node.type === AST_NODE_TYPES.ForInStatement ||
    node.type === AST_NODE_TYPES.ForOfStatement ||
    node.type === AST_NODE_TYPES.WhileStatement ||
    node.type === AST_NODE_TYPES.DoWhileStatement
  );
}

function isFunctionBoundary(node: TSESTree.Node): boolean {
  return (
    node.type === AST_NODE_TYPES.FunctionDeclaration ||
    node.type === AST_NODE_TYPES.FunctionExpression ||
    node.type === AST_NODE_TYPES.ArrowFunctionExpression
  );
}

function findUnlabeledJumpTarget(
  node: TSESTree.BreakStatement | TSESTree.ContinueStatement,
): TSESTree.Node | null {
  const allowSwitch = node.type === AST_NODE_TYPES.BreakStatement;
  let current: TSESTree.Node = node.parent;
  while (current.type !== AST_NODE_TYPES.Program && !isFunctionBoundary(current)) {
    if (isLoopStatement(current)) {
      return current;
    }
    if (allowSwitch && current.type === AST_NODE_TYPES.SwitchStatement) {
      return current;
    }
    current = current.parent;
  }
  return null;
}

function isNodeContainedIn(container: TSESTree.Node, target: TSESTree.Node): boolean {
  let current: TSESTree.Node = target;
  while (current.type !== AST_NODE_TYPES.Program) {
    current = current.parent;
    if (current === container) {
      return true;
    }
  }
  return false;
}

function recordEscapeJump(
  stack: readonly Frame[],
  node: TSESTree.BreakStatement | TSESTree.ContinueStatement,
): void {
  const target = node.label === null ? findUnlabeledJumpTarget(node) : null;
  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const frame = stack[idx];
    if (frame === undefined || frame.kind === "barrier") {
      break;
    }
    if (target !== null && isNodeContainedIn(frame.node, target)) {
      break;
    }
    frame.hasEscapeJump = true;
    if (frame.isCallback) {
      break;
    }
  }
}

export function createJumpTrackingHooks(stack: readonly Frame[]): TSESLint.RuleListener {
  return {
    ContinueStatement(node) {
      recordEscapeJump(stack, node);
    },
    BreakStatement(node) {
      recordEscapeJump(stack, node);
    },
  };
}
