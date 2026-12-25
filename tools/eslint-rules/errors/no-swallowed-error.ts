import { AST_NODE_TYPES, type TSESLint, type TSESTree } from "@typescript-eslint/utils";
import {
  SWALLOW_CALLBACK_NAMES,
  getRejectedCallbackArg,
  hasMeaningfulErrorParamUsage,
  isConsoleCallStatement,
  isDirectRejectedHandler,
  isEmptyOrSwallowExpr,
  isFunctionPrototypeRef,
  isNoopStatement,
  isReasonedReturnExpr,
  statementAlwaysTerminates,
} from "./no-swallowed-error-checks.ts";
import { createOrcaRule } from "../core/rule-creator.ts";

type MessageId =
  | "emptyCatch"
  | "noopCatch"
  | "swallowReturn"
  | "discardedError"
  | "consoleOnlyCatch"
  | "emptyCatchCallback"
  | "swallowCallbackArg";

interface HandlerFrame {
  readonly kind: "handler";
  readonly node: TSESTree.CatchClause | TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression;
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

type Frame = HandlerFrame | BarrierFrame;

function createHandlerFrame(
  node: HandlerFrame["node"],
  isCallback: boolean,
  hasParam: boolean,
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
    loopDepth: 0,
    switchDepth: 0,
  };
}

function topHandler(stack: readonly Frame[]): HandlerFrame | null {
  const top = stack[stack.length - 1];
  return top !== undefined && top.kind === "handler" ? top : null;
}

function isReasonedHandlerExit(
  frame: HandlerFrame,
  body: TSESTree.BlockStatement,
): boolean {
  return (
    !frame.hasUnreasonedReturn &&
    !frame.hasEscapeJump &&
    statementAlwaysTerminates(body)
  );
}

function evaluateHandlerBlock(
  sourceCode: Readonly<TSESLint.SourceCode>,
  frame: HandlerFrame,
  body: TSESTree.BlockStatement,
): MessageId | null {
  if (body.body.length === 0) {
    return frame.isCallback ? "emptyCatchCallback" : "emptyCatch";
  }
  if (body.body.every(isNoopStatement)) {
    return "noopCatch";
  }
  const hasNonConsoleAction = body.body.some(
    (stmt) => !isNoopStatement(stmt) && !isConsoleCallStatement(stmt),
  );
  if (!frame.hasThrow && !hasNonConsoleAction) {
    return "consoleOnlyCatch";
  }
  if (!frame.hasThrow && frame.hasSwallowReturn) {
    return "swallowReturn";
  }
  const usesParam = frame.hasParam && hasMeaningfulErrorParamUsage(sourceCode, frame.node);
  if (!frame.hasThrow && !usesParam && !isReasonedHandlerExit(frame, body)) {
    return "discardedError";
  }
  return null;
}

function evaluateRejectedCall(
  context: Readonly<TSESLint.RuleContext<MessageId, []>>,
  node: TSESTree.CallExpression,
): void {
  const target = getRejectedCallbackArg(node);
  if (target === null) {
    return;
  }
  const { arg, kind } = target;
  if (arg === undefined) {
    if (kind === "catch") {
      context.report({ node, messageId: "emptyCatchCallback" });
    }
    return;
  }
  if (arg.type === AST_NODE_TYPES.Identifier && SWALLOW_CALLBACK_NAMES.has(arg.name)) {
    context.report({ node: arg, messageId: "swallowCallbackArg", data: { name: arg.name } });
    return;
  }
  if (isFunctionPrototypeRef(arg)) {
    context.report({
      node: arg,
      messageId: "swallowCallbackArg",
      data: { name: "Function.prototype" },
    });
    return;
  }
  if (
    arg.type === AST_NODE_TYPES.ArrowFunctionExpression &&
    arg.body.type !== AST_NODE_TYPES.BlockStatement
  ) {
    if (isEmptyOrSwallowExpr(arg.body)) {
      context.report({ node: arg, messageId: "swallowReturn" });
      return;
    }
    if (isReasonedReturnExpr(arg.body)) {
      return;
    }
    if (arg.params.length === 0 || !hasMeaningfulErrorParamUsage(context.sourceCode, arg)) {
      context.report({ node: arg, messageId: "discardedError" });
    }
  }
}

function createFunctionFrameHooks(
  context: Readonly<TSESLint.RuleContext<MessageId, []>>,
  stack: Frame[],
): {
  readonly enter: (node: TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression) => void;
  readonly exit: (node: TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression) => void;
} {
  return {
    enter(node) {
      if (isDirectRejectedHandler(node) && node.body.type === AST_NODE_TYPES.BlockStatement) {
        stack.push(createHandlerFrame(node, true, node.params.length > 0));
      } else {
        stack.push({ kind: "barrier" });
      }
    },
    exit(node) {
      const frame = stack.pop();
      if (
        frame !== undefined &&
        frame.kind === "handler" &&
        node.body.type === AST_NODE_TYPES.BlockStatement
      ) {
        const messageId = evaluateHandlerBlock(context.sourceCode, frame, node.body);
        if (messageId !== null) {
          context.report({ node, messageId });
        }
      }
    },
  };
}

function createJumpTrackingHooks(stack: readonly Frame[]): TSESLint.RuleListener {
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

export const noSwallowedErrorRule = createOrcaRule<[], MessageId>({
  name: "no-swallowed-error",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: {
      description:
        "禁止吞掉错误的 catch 块、.catch(...) 与 .then(..., onRejected) 回调，要求重抛或显式返回/上报错误",
    },
    schema: [],
    messages: {
      emptyCatch:
        "禁止空的 catch 块（只写注释也算吞错）。请返回写明原因的结果对象（含 reason / kind / code，值写成非空字符串、变量或 A.B 取值，如 { kind: \"unreachable\" } 或 { ok: false, reason: \"not_installed\" }）、捕获 err: unknown 后重抛，或仅对明确识别的预期错误做分支处理并重抛其余错误（见 docs/adr/0012-code-standards-layout-docs.md）。",
      noopCatch:
        "禁止只含 void / 空语句 / break / continue 的 catch 处理（属于吞掉错误）。请返回写明原因的结果对象（含 reason / kind / code，值写成非空字符串、变量或 A.B 取值，如 { kind: \"unreachable\" }），或捕获 err: unknown 后重抛（见 docs/adr/0012-code-standards-layout-docs.md）。",
      swallowReturn:
        "禁止在错误处理中吞掉错误并返回空值或默认字面量（如 undefined / null / false / 0 / \"\" / [] / {}）。请改用 throw err 重抛、返回写明原因的结果对象（含 reason / kind / code，值写成非空字符串、变量或 A.B 取值，如 { ok: false, reason } 或 { kind: \"unreachable\" }），或仅在检查特定预期错误后对其余错误执行 throw err（见 docs/adr/0012-code-standards-layout-docs.md）。",
      discardedError:
        "禁止丢弃捕获的错误且未在每条路径上重抛或返回写明原因的结果对象。请绑定 catch (err: unknown) 并重抛、把错误信息传递给返回结果/错误上报逻辑，或在每条出路返回含 reason / kind / code（值写成非空字符串、变量或 A.B 取值）的结果对象（如 { kind: \"unreachable\" }、{ ok: false, reason: \"not_installed\" }）（见 docs/adr/0012-code-standards-layout-docs.md）。",
      consoleOnlyCatch:
        "禁止在 catch 中只调用 console.* 打日志就继续执行（属于吞掉错误）。请同时重抛错误、返回写明原因的结果对象（含 reason / kind / code，值写成非空字符串、变量或 A.B 取值），或在顶层入口用 catch (err: unknown) 接住、把 err 写入 stderr 并设置非零 process.exitCode（见 docs/adr/0012-code-standards-layout-docs.md）。",
      emptyCatchCallback:
        "禁止空的 .catch() / onRejected 回调（只写注释也算吞错）。请在回调中重抛错误、返回写明原因的结果对象（含 reason / kind / code，值写成非空字符串、变量或 A.B 取值，如 () => ({ ok: false, reason: \"timeout\" })），或在顶层入口用 (err: unknown) => ... 接住、把 err 写入 stderr 并设置非零退出码（见 docs/adr/0012-code-standards-layout-docs.md）。",
      swallowCallbackArg:
        "禁止把 {{name}} 作为错误处理回调（会吞掉异常并转为普通值）。请传入显式处理错误的回调，重抛或返回写明原因的结果对象（含 reason / kind / code，值写成非空字符串、变量或 A.B 取值）（见 docs/adr/0012-code-standards-layout-docs.md）。",
    },
  },
  create(context) {
    const stack: Frame[] = [];
    const fnHooks = createFunctionFrameHooks(context, stack);

    return {
      ...createJumpTrackingHooks(stack),
      CatchClause(node) {
        stack.push(createHandlerFrame(node, false, node.param !== null));
      },
      "CatchClause:exit"(node) {
        const frame = stack.pop();
        if (frame !== undefined && frame.kind === "handler") {
          const messageId = evaluateHandlerBlock(context.sourceCode, frame, node.body);
          if (messageId !== null) {
            context.report({ node, messageId });
          }
        }
      },
      FunctionDeclaration() {
        stack.push({ kind: "barrier" });
      },
      "FunctionDeclaration:exit"() {
        stack.pop();
      },
      FunctionExpression: fnHooks.enter,
      "FunctionExpression:exit": fnHooks.exit,
      ArrowFunctionExpression: fnHooks.enter,
      "ArrowFunctionExpression:exit": fnHooks.exit,
      ThrowStatement() {
        const current = topHandler(stack);
        if (current !== null) {
          current.hasThrow = true;
        }
      },
      ReturnStatement(node) {
        const current = topHandler(stack);
        if (current === null) {
          return;
        }
        if (isEmptyOrSwallowExpr(node.argument)) {
          current.hasSwallowReturn = true;
        }
        if (!isReasonedReturnExpr(node.argument)) {
          current.hasUnreasonedReturn = true;
        }
      },
      CallExpression(node) {
        evaluateRejectedCall(context, node);
      },
    };
  },
});
