import { noSwallowedErrorRule } from "./no-swallowed-error.ts";
import {
  createRuleTester,
  runOrcaRuleTest,
  type TaughtPattern,
} from "../../testing/fixtures/rule-tester.ts";

function swallowReturnCase(code: string): {
  readonly code: string;
  readonly errors: readonly [{ readonly messageId: "swallowReturn" }];
} {
  return { code, errors: [{ messageId: "swallowReturn" }] };
}

function discardedErrorCase(code: string): {
  readonly code: string;
  readonly errors: readonly [{ readonly messageId: "discardedError" }];
} {
  return { code, errors: [{ messageId: "discardedError" }] };
}

const TRY_CATCH_TAUGHT: readonly TaughtPattern[] = [
  { inMessage: 'return { kind: "unreachable" };', inValid: 'return { kind: "unreachable" };' },
  { inMessage: 'return { ok: false, reason: "not_installed" };', inValid: 'return { ok: false, reason: "not_installed" };' },
  { inMessage: "return { ok: false, reason };", inValid: "return { ok: false, reason };" },
  { inMessage: "return { ok: false, code: Codes.NOT_INSTALLED };", inValid: "return { ok: false, code: Codes.NOT_INSTALLED };" },
  { inMessage: "catch (err: unknown) { throw err; }", inValid: "catch (err: unknown) { throw err; }" },
  { inMessage: "if (isEnoent(err)) { return null; } throw err;", inValid: "if (isEnoent(err)) { return null; } throw err;" },
  {
    inMessage: "catch (err: unknown) { process.stderr.write(String(err)); process.exitCode = 1; }",
    inValid: "catch (err: unknown) { process.stderr.write(String(err)); process.exitCode = 1; }",
  },
];

const CALLBACK_TAUGHT: readonly TaughtPattern[] = [
  {
    inMessage: "(err: unknown) => ({ ok: false, reason: toReason(err) })",
    inValid: "(err: unknown) => ({ ok: false, reason: toReason(err) })",
  },
  {
    inMessage: '(err: unknown) => { logger.warn("save_failed", { error: err }); }',
    inValid: '(err: unknown) => { logger.warn("save_failed", { error: err }); }',
  },
  {
    inMessage: '(err: unknown) => { throw new Error("load_failed", { cause: err }); }',
    inValid: '(err: unknown) => { throw new Error("load_failed", { cause: err }); }',
  },
  {
    inMessage: "(err: unknown) => { process.stderr.write(String(err)); process.exitCode = 1; }",
    inValid: "(err: unknown) => { process.stderr.write(String(err)); process.exitCode = 1; }",
  },
  {
    inMessage: 'try { return await run(); } catch { return { ok: false, reason: "timeout" }; }',
    inValid: 'try { return await run(); } catch { return { ok: false, reason: "timeout" }; }',
  },
];

const BOTH_TAUGHT: readonly TaughtPattern[] = [...TRY_CATCH_TAUGHT, ...CALLBACK_TAUGHT];

runOrcaRuleTest({
  ruleName: "no-swallowed-error",
  rule: noSwallowedErrorRule,
  origin: "#46、#1835：只写注释的空 catch 能过 no-empty；后来报错教的写法自己过不了，逼出假分支",
  taught: {
    emptyCatch: TRY_CATCH_TAUGHT,
    noopCatch: BOTH_TAUGHT,
    swallowReturn: BOTH_TAUGHT,
    discardedError: BOTH_TAUGHT,
    consoleOnlyCatch: BOTH_TAUGHT,
    emptyCatchCallback: CALLBACK_TAUGHT,
    swallowCallbackArg: CALLBACK_TAUGHT,
  },
  valid: [
    "try { work(); } catch (err: unknown) { throw err; }",
    'try { work(); } catch (err: unknown) { throw new Error("failed", { cause: err }); }',
    "try { work(); } catch { throw new Error('failed'); }",
    "try { work(); } catch (err: unknown) { if (isEnoent(err)) { return null; } throw err; }",
    "try { work(); } catch (err: unknown) { return { ok: false, reason: String(err) }; }",
    "try { work(); } catch (err: unknown) { reportError(err); }",
    "run().catch((err: unknown) => { process.stderr.write(String(err)); process.exitCode = 1; });",
    "run().catch((err: unknown) => { throw new Error('boom', { cause: err }); });",
    "run().catch((err: unknown) => ({ ok: false, error: err }));",
    "run().catch((err: unknown) => Promise.reject(err));",
    "run().catch(handleFatalError);",
    "run().then((v) => v, (err: unknown) => ({ ok: false, error: err }));",
    "run().then((v) => v);",
    'try { work(); } catch { return { kind: "unreachable" }; }',
    'try { work(); } catch (err: unknown) { return { ok: false, reason: "not_installed" }; }',
    'try { work(); } catch { return { code: "ENOENT" }; }',
    'const reason = "not_installed"; try { work(); } catch { return { ok: false, reason }; }',
    'const fallbackKind = "offline"; try { work(); } catch (err: unknown) { return { kind: fallbackKind }; }',
    "try { work(); } catch { return { ok: false, code: Codes.NOT_INSTALLED }; }",
    'try { work(); } catch { return { kind: "unreachable" } as const; }',
    'type Failure = { readonly ok: false; readonly reason: string }; try { work(); } catch (err: unknown) { return { ok: false, reason: "not_installed" } satisfies Failure; }',
    'try { work(); } catch { if (isOffline()) { return { kind: "offline" }; } else { return { kind: "unreachable" }; } }',
    'try { work(); } catch (err: unknown) { if (isOffline()) { return { ok: false, reason: "offline" }; } return { ok: false, reason: "failed" }; }',
    'try { work(); } catch { console.warn("offline"); return { ok: false, reason: "unreachable" }; }',
    "try { work(); } catch (err: unknown) { console.error(err); throw err; }",
    "try { work(); } catch (err: unknown) { process.stderr.write(String(err)); process.exitCode = 1; }",
    'try { work(); } catch { switch (mode) { case "a": return { kind: "a" }; default: return { kind: "b" }; } }',
    'try { work(); } catch { try { cleanup(); } catch (e: unknown) { report(e); return { kind: "cleanup_failed" }; } return { kind: "unreachable" }; }',
    'for (const item of items) { try { work(item); } catch { for (const step of steps) { try { step(); } catch (e: unknown) { report(e); continue; } } return { kind: "unreachable" }; } }',
    'try { work(); } catch { const undo = () => { return null; }; keep(undo); return { kind: "x" }; }',
    "try { work(); } catch (err: unknown) { report(err); try { cleanup(); } catch (e: unknown) { if (isFatal(e)) { throw e; } return null; } }",
    'run().then((v) => { try { return parse(v); } catch { return { kind: "bad_payload" }; } });',
    "const res = run().catch((err: unknown) => ({ ok: false, reason: toReason(err) }));",
    'run().catch((err: unknown) => { logger.warn("save_failed", { error: err }); });',
    'run().catch((err: unknown) => { throw new Error("load_failed", { cause: err }); });',
    'async function load() { try { return await run(); } catch { return { ok: false, reason: "timeout" }; } }',
  ],
  invalid: [
    {
      code: "try { work(); } catch {}",
      errors: [{ messageId: "emptyCatch" }],
    },
    {
      code: "try { work(); } catch (e) { /* 忽略 */ }",
      errors: [{ messageId: "emptyCatch" }],
    },
    {
      code: "try { work(); } catch { // 暂时忽略\n}",
      errors: [{ messageId: "emptyCatch" }],
    },
    {
      code: "try { work(); } catch (e) { void e; }",
      errors: [{ messageId: "noopCatch" }],
    },
    {
      code: "try { work(); } catch (e) { e; }",
      errors: [{ messageId: "noopCatch" }],
    },
    {
      code: "for (const x of xs) { try { work(x); } catch { continue; } }",
      errors: [{ messageId: "noopCatch" }],
    },
    {
      code: "try { work(); } catch { return null; }",
      errors: [{ messageId: "swallowReturn" }],
    },
    {
      code: "try { work(); } catch { return false; }",
      errors: [{ messageId: "swallowReturn" }],
    },
    {
      code: "try { work(); } catch (e) { void e; return undefined; }",
      errors: [{ messageId: "swallowReturn" }],
    },
    {
      code: 'try { work(); } catch (e) { console.error(e); return ""; }',
      errors: [{ messageId: "swallowReturn" }],
    },
    {
      code: "try { work(); } catch (e) { return []; }",
      errors: [{ messageId: "swallowReturn" }],
    },
    {
      code: "try { work(); } catch (e) { return {}; }",
      errors: [{ messageId: "swallowReturn" }],
    },
    {
      code: "try { work(); } catch (e) { console.error(e); }",
      errors: [{ messageId: "consoleOnlyCatch" }],
    },
    {
      code: "try { work(); } catch (e) { return { ok: false }; }",
      errors: [{ messageId: "discardedError" }],
    },
    {
      code: "try { work(); } catch { return { ok: false }; }",
      errors: [{ messageId: "discardedError" }],
    },
    {
      code: "run().catch();",
      errors: [{ messageId: "emptyCatchCallback" }],
    },
    {
      code: "run().catch(() => {});",
      errors: [{ messageId: "emptyCatchCallback" }],
    },
    {
      code: "run().catch((e) => { /* 忽略 */ });",
      errors: [{ messageId: "emptyCatchCallback" }],
    },
    {
      code: "run().catch((e) => { void e; });",
      errors: [{ messageId: "noopCatch" }],
    },
    {
      code: "run().catch(() => null);",
      errors: [{ messageId: "swallowReturn" }],
    },
    {
      code: "run().catch(() => undefined);",
      errors: [{ messageId: "swallowReturn" }],
    },
    {
      code: "run().catch((e) => void e);",
      errors: [{ messageId: "swallowReturn" }],
    },
    {
      code: "run().catch(() => Promise.resolve(null));",
      errors: [{ messageId: "swallowReturn" }],
    },
    {
      code: "run().catch((e) => { console.warn(e); });",
      errors: [{ messageId: "consoleOnlyCatch" }],
    },
    {
      code: "run().catch(Boolean);",
      errors: [{ messageId: "swallowCallbackArg" }],
    },
    {
      code: "run().catch(Function.prototype);",
      errors: [{ messageId: "swallowCallbackArg" }],
    },
    {
      code: "run().then((v) => v, () => {});",
      errors: [{ messageId: "emptyCatchCallback" }],
    },
    {
      code: "run().then((v) => v, () => null);",
      errors: [{ messageId: "swallowReturn" }],
    },
    ...[
      "try { work(); } catch { return true; }",
      "try { work(); } catch { return 0; }",
      "run().catch(() => false);",
      "run().catch(() => true);",
      "run().catch(() => 0);",
      'run().catch(() => "");',
      "run().catch(() => []);",
      "run().catch(() => ({}));",
      "run().catch(() => { return null; });",
      "run().then((v) => v, () => false);",
      'try { work(); } catch { if (isOffline()) { return { kind: "unreachable" }; } return null; }',
      'try { work(); } catch (err: unknown) { if (isOffline()) { return { ok: false, reason: "offline" }; } else { return {}; } }',
      "run().catch(() => { if (isOffline()) { return { code: Codes.NOT_INSTALLED }; } return false; });",
      'try { work(); } catch { if (isOffline()) { return { reason: "offline" }; } return; }',
    ].map(swallowReturnCase),
    ...[
      "try { work(); } catch { return false as const; }",
      'const res = run().catch(() => ({ ok: false, reason: "timeout" }));',
      'const code = "E_CONN"; const res = run().catch((err: unknown) => ({ ok: false, code }));',
      "function load() { return run().catch(() => ({ kind: Kinds.UNREACHABLE } as const)); }",
      "consume(run().catch(() => { return { ok: false, code: Codes.NOT_INSTALLED }; }));",
      'async function load() { const reason = "offline"; const res = await run().catch((err: unknown) => { return { ok: false, reason }; }); return res; }',
      'const res = run().then((v) => v, () => ({ kind: "unreachable" }));',
      "type RejectedOut = { readonly reason: string }; function load() { return run().then((v) => v, (err: unknown) => ({ reason: Reasons.REJECTED } satisfies RejectedOut)); }",
      'async function load() { const fallbackCode = "E_TIMEOUT"; return (await run().then((v) => v, () => { return { code: fallbackCode }; })).code; }',
      "try { work(); } catch { return { ok: false } as const; }",
      "type Res = { readonly ok: boolean }; try { work(); } catch { return { ok: false } satisfies Res; }",
      "run().catch(() => ({ ok: false }));",
      "run().catch(() => { return { ok: false }; });",
      "run().then((v) => v, () => ({ ok: false }));",
      'try { work(); } catch (err: unknown) { return { ok: false, detail: "not_installed" }; }',
      'try { work(); } catch { return { ok: false, reason: "" }; }',
      'try { work(); } catch (err: unknown) { return { kind: "" }; }',
      'run().catch(() => ({ code: "" }));',
      "try { work(); } catch { return { ok: false, reason: undefined }; }",
      "run().catch(() => ({ kind: undefined }));",
      "run().then((v) => v, () => ({ code: undefined }));",
      "try { work(); } catch { return { reason: null }; }",
      "try { work(); } catch { return { kind: false }; }",
      "run().catch(() => ({ code: 0 }));",
      'try { work(); } catch { if (isOffline()) { return { kind: "unreachable" }; } }',
      'try { work(); } catch (err: unknown) { if (isOffline()) { return { ok: false, reason: "offline" }; } else { cleanup(); } }',
      "run().catch(() => { if (isOffline()) { return { code: Codes.NOT_INSTALLED }; } });",
      'run().then((v) => v, () => { if (isOffline()) { return { reason: "offline" }; } });',
      'try { work(); } catch { switch (mode) { case "a": return { kind: "unreachable" }; } }',
      "try { work(); } catch { return { ok: status }; }",
      'try { work(); } catch { try { return { kind: "a" }; } catch (e: unknown) { report(e); } }',
      'try { work(); } catch { switch (mode) { case "a": if (other()) break; return { kind: "a" }; default: return { kind: "b" }; } }',
      'for (const item of items) { try { work(item); } catch { if (other()) continue; return { kind: "unreachable" }; } }',
      'try { work(); } catch { return { kind: "unreachable", [key]: undefined }; }',
      'try { work(); } catch { return { kind: "unreachable", "kind": "" }; }',
      'try { work(); } catch { switch (mode) { default: return { kind: "a" }; case "b": } }',
      'try { work(); } catch { switch (mode) { case "a": try { if (other()) break; } catch (e: unknown) { report(e); } return { kind: "a" }; default: return { kind: "b" }; } }',
    ].map(discardedErrorCase),
  ],
});

const ruleTester = createRuleTester();

// 不管怎么包都该成立：外层 catch 不读错误时，只要有一条出路没写原因代号，就要拦。
const UNREASONED_EXITS = ["return value;", "return { ok: true };", "continue;", "break;"];

const EXIT_WRAPPERS: readonly ((exit: string) => string)[] = [
  (exit) => exit,
  (exit) => `if (other()) { ${exit} }`,
  (exit) => `try { cleanup(); } catch (e: unknown) { report(e); ${exit} }`,
  (exit) =>
    `try { cleanup(); } catch (e: unknown) { try { undo(); } catch (inner: unknown) { report(e, inner); ${exit} } }`,
];

ruleTester.run("no-swallowed-error：没写原因的出路怎么包都拦", noSwallowedErrorRule, {
  valid: [],
  invalid: [
    ...EXIT_WRAPPERS.flatMap((wrap) =>
      UNREASONED_EXITS.map(
        (exit) =>
          `for (const item of items) { try { work(item); } catch { ${wrap(exit)} return { kind: "unreachable" }; } }`,
      ),
    ),
    // 后面展开的值把原因代号抹掉了
    'try { work(); } catch { return { kind: "unreachable", ...{ kind: undefined } }; }',
    // 带标签语句里的 break 跳出的是 switch，这条出路掉出了 catch
    'function run() { try { work(); } catch { switch (mode) { default: bail: if (other()) break; return { kind: "unreachable" }; } } }',
  ].map(discardedErrorCase),
});

// 不管外面套什么都该成立：单独写会被拦的里层 catch，整段放进外层处理块里还得照样拦、一层不少。
const LEAVING_CATCHES: readonly (readonly [body: string, swallowers: number])[] = [
  ['for (const step of steps) { try { step(); } catch { if (other()) continue; return { kind: "step" }; } }', 1],
  ['while (next()) { try { step(); } catch { if (other()) break; return { kind: "step" }; } }', 1],
  ['switch (mode) { case "a": try { step(); } catch { if (other()) break; return { kind: "step" }; } }', 1],
  // 最里层的 break 把两层 catch 一起跳过去了
  ['for (const step of steps) { try { step(); } catch { try { undo(); } catch { if (other()) break; return { kind: "undo" }; } return { kind: "step" }; } }', 2],
];

const AROUND_CATCHES: readonly (readonly [around: (body: string) => string, ownErrors: number])[] = [
  [(body) => body, 0],
  [(body) => `try { work(); } catch { ${body} return { kind: "unreachable" }; }`, 0],
  // 回调自己也没用 err，多报一处
  [(body) => `const outcome = run().catch(() => { ${body} return { kind: "unreachable" }; });`, 1],
];

ruleTester.run("no-swallowed-error：里层 catch 用跳转丢错，套在外层处理块里也拦", noSwallowedErrorRule, {
  valid: [],
  invalid: AROUND_CATCHES.flatMap(([around, ownErrors]) =>
    LEAVING_CATCHES.map(([body, swallowers]) => ({
      code: around(body),
      errors: Array.from({ length: swallowers + ownErrors }, () => ({ messageId: "discardedError" as const })),
    })),
  ),
});

// 不管怎么丢都该成立：丢掉回调返回值时，写了原因代号和没写原因代号结论一样，都要按丢错拦下。
const DISCARDED_CALL_SHAPES: readonly ((call: string) => string)[] = [
  (call) => `${call};`,
  (call) => `void ${call};`,
  (call) => `async function runStep() { await ${call}; }`,
  (call) => `${call}.finally(cleanup);`,
  (call) => `void ${call}.finally(cleanup);`,
  (call) => `async function runStep() { await ${call}.finally(cleanup); }`,
];

const REJECTED_CALL_SHAPES: readonly ((cb: string) => string)[] = [
  (cb) => `run().catch(${cb})`,
  (cb) => `run().then((v) => v, ${cb})`,
];

const REASONED_AND_UNREASONED_CALLBACKS = [
  '() => ({ kind: "unreachable" })',
  '() => { return { ok: false, reason: "timeout" }; }',
  "() => ({ ok: false })",
  "() => { return { ok: false }; }",
];

ruleTester.run("no-swallowed-error：丢掉回调返回值时写了原因也照旧拦", noSwallowedErrorRule, {
  valid: [],
  invalid: DISCARDED_CALL_SHAPES.flatMap((discard) =>
    REJECTED_CALL_SHAPES.flatMap((buildCall) =>
      REASONED_AND_UNREASONED_CALLBACKS.map((cb) => discardedErrorCase(discard(buildCall(cb)))),
    ),
  ),
});

ruleTester.run("no-swallowed-error：带标签跳转、穿过 switch 的 continue、for 头和逗号里丢掉返回值", noSwallowedErrorRule, {
  valid: [],
  invalid: [
    'outer: for (const a of b) { try { work(); } catch { for (const c of a) { continue outer; } return { kind: "x" }; } }',
    'for (const a of b) { try { work(); } catch { switch (a) { case 1: continue; } return { kind: "x" }; } }',
    'for (run().catch(() => ({ kind: "x" })); ready; ) { step(); }',
    'run().catch(() => ({ kind: "x" })), other();',
  ].map(discardedErrorCase),
});

const REASONED_CALL = 'run().catch(() => ({ kind: "x" }))';

// 返回值最后没人接就该拦：中间接着传、或夹在逻辑、三元里，都不算有人接。
ruleTester.run("no-swallowed-error：返回值传下去以后丢掉，写了原因也照旧拦", noSwallowedErrorRule, {
  valid: [],
  invalid: [
    `const res = ready ? ${REASONED_CALL} : other();`,
    `const res = ready && ${REASONED_CALL};`,
    `const res = ${REASONED_CALL}.catch((err: unknown) => report(err));`,
    `${REASONED_CALL}.catch((err: unknown) => report(err));`,
    `void ${REASONED_CALL}.catch((err: unknown) => report(err));`,
    `void ${REASONED_CALL}.then(() => {});`,
    `void ${REASONED_CALL}.then(() => undefined, (err: unknown) => report(err));`,
    `ready && ${REASONED_CALL};`,
    `ready || ${REASONED_CALL};`,
    `cached ?? ${REASONED_CALL};`,
    `ready ? ${REASONED_CALL} : other();`,
    `ready ? other() : ${REASONED_CALL};`,
    `void (ready ? ${REASONED_CALL} : other());`,
    `void (<unknown>${REASONED_CALL});`,
    `void ${REASONED_CALL}["finally"](cleanup);`,
  ].map(discardedErrorCase),
});

// 里层 try/catch 的返回就是这个回调的返回值：回调的返回值没人接，里层写的原因同样没人看得到。
const NESTED_TRY = 'try { cleanup(); } catch { return { kind: "y" }; }';

ruleTester.run("no-swallowed-error：丢掉返回值的回调里套 try，里层写了原因也照旧拦", noSwallowedErrorRule, {
  valid: [],
  invalid: [
    `const res = run().catch((err: unknown) => { report(err); ${NESTED_TRY} return { kind: "x" }; });`,
    `void run().catch((err: unknown) => { report(err); ${NESTED_TRY} });`,
    `run().catch((err: unknown) => { ${NESTED_TRY} throw err; });`,
    `run().then((v) => v, (err: unknown) => { report(err); ${NESTED_TRY} });`,
    `void run().catch((err: unknown) => { report(err); if (ready) { ${NESTED_TRY} } });`,
  ].map(discardedErrorCase),
});

ruleTester.run("no-swallowed-error：第 1 种里层 try 吞掉 throw 与第 2 种两支都吞的三元", noSwallowedErrorRule, {
  valid: [
    "try { work(); } catch (err: unknown) { if (isEnoent(err)) { return null; } throw err; }",
    "try { work(); } catch (err: unknown) { if (!isEnoent(err)) { throw err; } return null; }",
    "try { work(); } catch (err: unknown) { if (err instanceof SyntaxError || err instanceof TypeError) { return null; } throw err; }",
    'try { work(); } catch (err: unknown) { return isEnoent(err) ? null : { ok: false, reason: "unexpected" }; }',
    "try { work(); } catch (err: unknown) { return err instanceof Error ? Promise.reject(err) : null; }",
    "run().catch((err: unknown) => (isEnoent(err) ? null : Promise.reject(err)));",
    "try { work(); } catch (err: unknown) { try { cleanup(); } catch (inner: unknown) { report(inner); } throw err; }",
    "try { work(); } catch (err: unknown) { if (isEnoent(err)) { return null; } try { throw err; } finally { cleanup(); } }",
    "try { work(); } catch { try { work(); } catch (inner: unknown) { report(inner); } finally { throw new Error('failed'); } }",
  ],
  invalid: [
    "try { work(); } catch (err: unknown) { try { throw err; } catch (inner: unknown) { report(inner); } return null; }",
    "try { work(); } catch (err: unknown) { try { if (ready) { throw err; } } catch (inner: unknown) { report(inner); } return undefined; }",
    "run().catch((err: unknown) => { try { throw err; } catch (inner: unknown) { report(inner); } return null; });",
    "try { work(); } catch (err: unknown) { return err instanceof Error ? null : undefined; }",
    'try { work(); } catch (err: unknown) { return err instanceof Error ? false : ""; }',
    "try { work(); } catch (err: unknown) { return err instanceof Error ? [] : {}; }",
    "run().catch((err: unknown) => (err instanceof Error ? null : undefined));",
    "run().catch((err: unknown) => { return err instanceof Error ? false : 0; });",
    "run().then((v) => v, (err: unknown) => (err instanceof Error ? null : undefined));",
  ].map(swallowReturnCase),
});
