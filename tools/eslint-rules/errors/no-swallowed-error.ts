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
} from "./no-swallowed-error-checks.ts";
import { isReasonedCatch } from "./no-swallowed-error-reasoned.ts";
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
}

interface BarrierFrame {
  readonly kind: "barrier";
}

type Frame = HandlerFrame | BarrierFrame;

function topHandler(stack: readonly Frame[]): HandlerFrame | null {
  const top = stack[stack.length - 1];
  return top !== undefined && top.kind === "handler" ? top : null;
}

function isInsideCaughtTryBlock(node: TSESTree.Node, handlerNode: TSESTree.Node): boolean {
  let current: TSESTree.Node | undefined = node.parent;
  while (current !== undefined && current !== handlerNode) {
    if (
      current.type === AST_NODE_TYPES.BlockStatement &&
      current.parent.type === AST_NODE_TYPES.TryStatement &&
      current.parent.block === current &&
      current.parent.handler !== null
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function isSwallowExprOrConditional(expr: TSESTree.Expression | null): boolean {
  if (expr === null) {
    return true;
  }
  if (expr.type === AST_NODE_TYPES.ConditionalExpression) {
    return (
      isSwallowExprOrConditional(expr.consequent) &&
      isSwallowExprOrConditional(expr.alternate)
    );
  }
  return isEmptyOrSwallowExpr(expr);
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
  if (!frame.hasThrow && !usesParam) {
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
    if (isSwallowExprOrConditional(arg.body)) {
      context.report({ node: arg, messageId: "swallowReturn" });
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
        stack.push({
          kind: "handler",
          node,
          isCallback: true,
          hasParam: node.params.length > 0,
          hasThrow: false,
          hasSwallowReturn: false,
        });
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
        "禁止空的 catch 块（只写注释也算吞错）。在 try/catch 里，请改用：(1) 每条出路都返回写明原因代号的对象（键用 reason / kind / code，值写成非空字符串、变量或 A.B，切勿把报错原文放进返回值），如 return { kind: \"unreachable\" };、return { ok: false, reason: \"not_installed\" };、return { ok: false, reason };、return { ok: false, code: Codes.NOT_INSTALLED };；(2) 重抛：catch (err: unknown) { throw err; }；(3) 只认预期错误并重抛其余错误：if (isEnoent(err)) { return null; } throw err;；(4) 仅限顶层入口才能往 stderr 写 String(err) 并设非零退出码：catch (err: unknown) { process.stderr.write(String(err)); process.exitCode = 1; }（见 docs/adr/0012-code-standards-layout-docs.md）。",
      noopCatch:
        "禁止只含 void / 空语句 / break / continue 的 catch 处理（属于吞掉错误）。在 try/catch 里，请改用：(1) 每条出路都返回写明原因代号的对象（键用 reason / kind / code，值写成非空字符串、变量或 A.B，切勿把报错原文放进返回值），如 return { kind: \"unreachable\" };、return { ok: false, reason: \"not_installed\" };、return { ok: false, reason };、return { ok: false, code: Codes.NOT_INSTALLED };；(2) 重抛：catch (err: unknown) { throw err; }；(3) 只认预期错误并重抛其余错误：if (isEnoent(err)) { return null; } throw err;；(4) 仅限顶层入口才能往 stderr 写 String(err) 并设非零退出码：catch (err: unknown) { process.stderr.write(String(err)); process.exitCode = 1; }。在 .catch() / onRejected 回调里，只写原因代号不算，必须用上 err：(1) 结果有人接时先把 err 归成原因代号再返回（切勿把报错原文放进返回值）：(err: unknown) => ({ ok: false, reason: toReason(err) })（toReason 是你自己的归类函数，后台现成的是 apps/server/src/adapters/failure-code.ts 的 failureCode）；(2) 结果没人接时记录日志：(err: unknown) => { logger.warn(\"save_failed\", { error: err }); }；(3) 重抛：(err: unknown) => { throw new Error(\"load_failed\", { cause: err }); }；(4) 仅限顶层入口才能往 stderr 写 String(err) 并设非零退出码：(err: unknown) => { process.stderr.write(String(err)); process.exitCode = 1; }；(5) 只想返回固定的原因代号时，改写成 try { return await run(); } catch { return { ok: false, reason: \"timeout\" }; }（见 docs/adr/0012-code-standards-layout-docs.md）。",
      swallowReturn:
        "禁止在错误处理中吞掉错误并返回空值或默认字面量（如 undefined / null / false / 0 / \"\" / [] / {}）。在 try/catch 里，请改用：(1) 每条出路都返回写明原因代号的对象（键用 reason / kind / code，值写成非空字符串、变量或 A.B，切勿把报错原文放进返回值），如 return { kind: \"unreachable\" };、return { ok: false, reason: \"not_installed\" };、return { ok: false, reason };、return { ok: false, code: Codes.NOT_INSTALLED };；(2) 重抛：catch (err: unknown) { throw err; }；(3) 只认预期错误并重抛其余错误：if (isEnoent(err)) { return null; } throw err;；(4) 仅限顶层入口才能往 stderr 写 String(err) 并设非零退出码：catch (err: unknown) { process.stderr.write(String(err)); process.exitCode = 1; }。在 .catch() / onRejected 回调里，只写原因代号不算，必须用上 err：(1) 结果有人接时先把 err 归成原因代号再返回（切勿把报错原文放进返回值）：(err: unknown) => ({ ok: false, reason: toReason(err) })（toReason 是你自己的归类函数，后台现成的是 apps/server/src/adapters/failure-code.ts 的 failureCode）；(2) 结果没人接时记录日志：(err: unknown) => { logger.warn(\"save_failed\", { error: err }); }；(3) 重抛：(err: unknown) => { throw new Error(\"load_failed\", { cause: err }); }；(4) 仅限顶层入口才能往 stderr 写 String(err) 并设非零退出码：(err: unknown) => { process.stderr.write(String(err)); process.exitCode = 1; }；(5) 只想返回固定的原因代号时，改写成 try { return await run(); } catch { return { ok: false, reason: \"timeout\" }; }（见 docs/adr/0012-code-standards-layout-docs.md）。",
      discardedError:
        "禁止丢弃捕获的错误且不重抛（无参数 catch 或未使用错误参数，且未按规定在 try/catch 每条出路返回原因代号）。在 try/catch 里，请改用：(1) 每条出路都返回写明原因代号的对象（键用 reason / kind / code，值写成非空字符串、变量或 A.B，切勿把报错原文放进返回值），如 return { kind: \"unreachable\" };、return { ok: false, reason: \"not_installed\" };、return { ok: false, reason };、return { ok: false, code: Codes.NOT_INSTALLED };；(2) 重抛：catch (err: unknown) { throw err; }；(3) 只认预期错误并重抛其余错误：if (isEnoent(err)) { return null; } throw err;；(4) 仅限顶层入口才能往 stderr 写 String(err) 并设非零退出码：catch (err: unknown) { process.stderr.write(String(err)); process.exitCode = 1; }。在 .catch() / onRejected 回调里，只写原因代号不算，必须用上 err：(1) 结果有人接时先把 err 归成原因代号再返回（切勿把报错原文放进返回值）：(err: unknown) => ({ ok: false, reason: toReason(err) })（toReason 是你自己的归类函数，后台现成的是 apps/server/src/adapters/failure-code.ts 的 failureCode）；(2) 结果没人接时记录日志：(err: unknown) => { logger.warn(\"save_failed\", { error: err }); }；(3) 重抛：(err: unknown) => { throw new Error(\"load_failed\", { cause: err }); }；(4) 仅限顶层入口才能往 stderr 写 String(err) 并设非零退出码：(err: unknown) => { process.stderr.write(String(err)); process.exitCode = 1; }；(5) 只想返回固定的原因代号时，改写成 try { return await run(); } catch { return { ok: false, reason: \"timeout\" }; }（见 docs/adr/0012-code-standards-layout-docs.md）。",
      consoleOnlyCatch:
        "禁止在 catch 中只调用 console.* 打日志就继续执行（属于吞掉错误）。在 try/catch 里，请改用：(1) 每条出路都返回写明原因代号的对象（键用 reason / kind / code，值写成非空字符串、变量或 A.B，切勿把报错原文放进返回值），如 return { kind: \"unreachable\" };、return { ok: false, reason: \"not_installed\" };、return { ok: false, reason };、return { ok: false, code: Codes.NOT_INSTALLED };；(2) 重抛：catch (err: unknown) { throw err; }；(3) 只认预期错误并重抛其余错误：if (isEnoent(err)) { return null; } throw err;；(4) 仅限顶层入口才能往 stderr 写 String(err) 并设非零退出码：catch (err: unknown) { process.stderr.write(String(err)); process.exitCode = 1; }。在 .catch() / onRejected 回调里，只写原因代号不算，必须用上 err：(1) 结果有人接时先把 err 归成原因代号再返回（切勿把报错原文放进返回值）：(err: unknown) => ({ ok: false, reason: toReason(err) })（toReason 是你自己的归类函数，后台现成的是 apps/server/src/adapters/failure-code.ts 的 failureCode）；(2) 结果没人接时记录日志：(err: unknown) => { logger.warn(\"save_failed\", { error: err }); }；(3) 重抛：(err: unknown) => { throw new Error(\"load_failed\", { cause: err }); }；(4) 仅限顶层入口才能往 stderr 写 String(err) 并设非零退出码：(err: unknown) => { process.stderr.write(String(err)); process.exitCode = 1; }；(5) 只想返回固定的原因代号时，改写成 try { return await run(); } catch { return { ok: false, reason: \"timeout\" }; }（见 docs/adr/0012-code-standards-layout-docs.md）。",
      emptyCatchCallback:
        "禁止空的 .catch() / onRejected 回调（只写注释也算吞错）。在 .catch() / onRejected 回调里，只写原因代号不算，必须用上 err：(1) 结果有人接时先把 err 归成原因代号再返回（切勿把报错原文放进返回值）：(err: unknown) => ({ ok: false, reason: toReason(err) })（toReason 是你自己的归类函数，后台现成的是 apps/server/src/adapters/failure-code.ts 的 failureCode）；(2) 结果没人接时记录日志：(err: unknown) => { logger.warn(\"save_failed\", { error: err }); }；(3) 重抛：(err: unknown) => { throw new Error(\"load_failed\", { cause: err }); }；(4) 仅限顶层入口才能往 stderr 写 String(err) 并设非零退出码：(err: unknown) => { process.stderr.write(String(err)); process.exitCode = 1; }；(5) 只想返回固定的原因代号时，改写成 try { return await run(); } catch { return { ok: false, reason: \"timeout\" }; }（见 docs/adr/0012-code-standards-layout-docs.md）。",
      swallowCallbackArg:
        "禁止把 {{name}} 作为错误处理回调（会吞掉异常并转为普通值）。在 .catch() / onRejected 回调里，只写原因代号不算，必须用上 err：(1) 结果有人接时先把 err 归成原因代号再返回（切勿把报错原文放进返回值）：(err: unknown) => ({ ok: false, reason: toReason(err) })（toReason 是你自己的归类函数，后台现成的是 apps/server/src/adapters/failure-code.ts 的 failureCode）；(2) 结果没人接时记录日志：(err: unknown) => { logger.warn(\"save_failed\", { error: err }); }；(3) 重抛：(err: unknown) => { throw new Error(\"load_failed\", { cause: err }); }；(4) 仅限顶层入口才能往 stderr 写 String(err) 并设非零退出码：(err: unknown) => { process.stderr.write(String(err)); process.exitCode = 1; }；(5) 只想返回固定的原因代号时，改写成 try { return await run(); } catch { return { ok: false, reason: \"timeout\" }; }（见 docs/adr/0012-code-standards-layout-docs.md）。",
    },
  },
  create(context) {
    const stack: Frame[] = [];
    const fnHooks = createFunctionFrameHooks(context, stack);

    return {
      CatchClause(node) {
        stack.push({
          kind: "handler",
          node,
          isCallback: false,
          hasParam: node.param !== null,
          hasThrow: false,
          hasSwallowReturn: false,
        });
      },
      "CatchClause:exit"(node) {
        const frame = stack.pop();
        if (frame !== undefined && frame.kind === "handler") {
          const messageId = evaluateHandlerBlock(context.sourceCode, frame, node.body);
          if (messageId !== null && !(messageId === "discardedError" && isReasonedCatch(context.sourceCode, node))) {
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
      ThrowStatement(node) {
        const current = topHandler(stack);
        if (current !== null && !isInsideCaughtTryBlock(node, current.node)) {
          current.hasThrow = true;
        }
      },
      ReturnStatement(node) {
        const current = topHandler(stack);
        if (current !== null && isSwallowExprOrConditional(node.argument)) {
          current.hasSwallowReturn = true;
        }
      },
      CallExpression(node) {
        evaluateRejectedCall(context, node);
      },
    };
  },
});
