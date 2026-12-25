import { noSwallowedErrorRule } from "./no-swallowed-error.ts";
import { createRuleTester } from "../../testing/fixtures/rule-tester.ts";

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

const ruleTester = createRuleTester();

ruleTester.run("no-swallowed-error", noSwallowedErrorRule, {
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
    'run().catch(() => ({ ok: false, reason: "timeout" }));',
    'const code = "E_CONN"; run().catch((err: unknown) => ({ ok: false, code }));',
    "run().catch(() => ({ kind: Kinds.UNREACHABLE } as const));",
    "run().catch(() => { return { ok: false, code: Codes.NOT_INSTALLED }; });",
    'const reason = "offline"; run().catch((err: unknown) => { return { ok: false, reason }; });',
    'run().then((v) => v, () => ({ kind: "unreachable" }));',
    "type RejectedOut = { readonly reason: string }; run().then((v) => v, (err: unknown) => ({ reason: Reasons.REJECTED } satisfies RejectedOut));",
    'const fallbackCode = "E_TIMEOUT"; run().then((v) => v, () => { return { code: fallbackCode }; });',
    'try { work(); } catch { if (isOffline()) { return { kind: "offline" }; } else { return { kind: "unreachable" }; } }',
    'try { work(); } catch (err: unknown) { if (isOffline()) { return { ok: false, reason: "offline" }; } return { ok: false, reason: "failed" }; }',
    'try { work(); } catch { console.warn("offline"); return { ok: false, reason: "unreachable" }; }',
    "try { work(); } catch (err: unknown) { console.error(err); throw err; }",
    "try { work(); } catch (err: unknown) { process.stderr.write(String(err)); process.exitCode = 1; }",
    'try { work(); } catch { switch (mode) { case "a": return { kind: "a" }; default: return { kind: "b" }; } }',
    'try { work(); } catch { try { cleanup(); } catch (e: unknown) { report(e); return { kind: "cleanup_failed" }; } return { kind: "unreachable" }; }',
    'for (const item of items) { try { work(item); } catch { for (const step of steps) { try { step(); } catch (e: unknown) { report(e); continue; } } return { kind: "unreachable" }; } }',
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
      "try { work(); } catch { return false as const; }",
    ].map(swallowReturnCase),
    ...[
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
    ].map(discardedErrorCase),
  ],
});
