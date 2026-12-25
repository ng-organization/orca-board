import type { TSESLint, TSESTree } from "@typescript-eslint/utils";

export interface HandlerFrame {
  readonly kind: "handler";
  readonly node:
    | TSESTree.CatchClause
    | TSESTree.ArrowFunctionExpression
    | TSESTree.FunctionExpression;
  readonly isCallback: boolean;
  readonly hasParam: boolean;
  hasThrow: boolean;
  hasSwallowReturn: boolean;
  hasUnreasonedReturn: boolean;
  hasEscapeJump: boolean;
  loopDepth: number;
  switchDepth: number;
}

interface BarrierFrame {
  readonly kind: "barrier";
}

export type Frame = HandlerFrame | BarrierFrame;

export function createHandlerFrame(
  node: HandlerFrame["node"],
  isCallback: boolean,
  hasParam: boolean,
  parent: HandlerFrame | null,
): HandlerFrame {
  return {
    kind: "handler",
    node,
    isCallback,
    hasParam,
    hasThrow: false,
    hasSwallowReturn: false,
    hasUnreasonedReturn: false,
    hasEscapeJump: false,
    loopDepth: parent?.loopDepth ?? 0,
    switchDepth: parent?.switchDepth ?? 0,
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
  if (child.hasEscapeJump) {
    parent.hasEscapeJump = true;
  }
}

export function createJumpTrackingHooks(stack: readonly Frame[]): TSESLint.RuleListener {
  const enterLoop = (): void => {
    const current = topHandler(stack);
    if (current !== null) {
      current.loopDepth += 1;
    }
  };
  const exitLoop = (): void => {
    const current = topHandler(stack);
    if (current !== null) {
      current.loopDepth -= 1;
    }
  };
  return {
    ForStatement: enterLoop,
    "ForStatement:exit": exitLoop,
    ForInStatement: enterLoop,
    "ForInStatement:exit": exitLoop,
    ForOfStatement: enterLoop,
    "ForOfStatement:exit": exitLoop,
    WhileStatement: enterLoop,
    "WhileStatement:exit": exitLoop,
    DoWhileStatement: enterLoop,
    "DoWhileStatement:exit": exitLoop,
    SwitchStatement() {
      const current = topHandler(stack);
      if (current !== null) {
        current.switchDepth += 1;
      }
    },
    "SwitchStatement:exit"() {
      const current = topHandler(stack);
      if (current !== null) {
        current.switchDepth -= 1;
      }
    },
    ContinueStatement(node) {
      const current = topHandler(stack);
      if (current !== null && (current.loopDepth === 0 || node.label !== null)) {
        current.hasEscapeJump = true;
      }
    },
    BreakStatement(node) {
      const current = topHandler(stack);
      if (
        current !== null &&
        ((current.loopDepth === 0 && current.switchDepth === 0) || node.label !== null)
      ) {
        current.hasEscapeJump = true;
      }
    },
  };
}
