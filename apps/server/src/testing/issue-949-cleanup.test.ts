import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// #949 验收测试 第 2、3 条：纯静态读源码，不起子进程。先去掉注释（保留字符串字面量），再按正则判断。
// 第 2 条：stop-scope 第 2 条用例放行前要等一个真定时器窗口再断言 close() 仍未 resolve。
//   实测不扣住 SIGTERM 时 close() 在 2.5～13ms 内 resolve，所以窗口至少 50ms 才有区分力；只等微任务不算。
// 第 3 条：移除遗留导出 writeStaticFakeHcConnectBin，删掉它那 1 条单测，守卫的保留清单不再保它。

const SRC = resolve(import.meta.dirname, "..");
const STOP_SCOPE = "adapters/herdr-client.stop-scope.integration.test.ts";
const HELLO_FIXTURE = "adapters/herdr-hello-test-fixture.ts";
const HELLO_FIXTURE_TEST = "adapters/herdr-hello-test-fixture.test.ts";
const MIGRATION_GUARD = "testing/test-files-fake-hc-migration-guard.test.ts";
const LEGACY_EXPORT = "writeStaticFakeHcConnectBin";
const MIN_PENDING_WINDOW_MS = 50;

const LITERAL_OR_COMMENT_RE = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu;
const codeOf = (file: string): string =>
  readFileSync(resolve(SRC, file), "utf8").replace(LITERAL_OR_COMMENT_RE, (whole: string, literal: string | undefined) => literal ?? whole.replace(/[^\n]/gu, ""));

/** 顶层 it(...) / test(...) 用例，按出现顺序切块。 */
function topLevelCases(code: string): readonly string[] {
  const starts = [...code.matchAll(/^(?:it|test)(?:\.\w+)?\(/gmu)].map((m) => m.index);
  return starts.map((start, i) => code.slice(start, starts[i + 1] ?? code.length));
}

/** 等定时器的函数名：setTimeout、从 node:timers/promises 导入的名字、名字像 sleep/delay/wait 的导入，以及本文件里调用了 setTimeout 的顶层辅助。 */
function timerNames(code: string): ReadonlySet<string> {
  const names = new Set(["setTimeout"]);
  for (const m of code.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/gu)) {
    for (const spec of (m[1] ?? "").split(",")) {
      const [imported = "", local = imported] = spec.trim().split(/\s+as\s+/u);
      if (m[2] === "node:timers/promises" || /^(?:sleep|delay|wait\w*)$/iu.test(local)) names.add(local);
    }
  }
  const decls = [...code.matchAll(/^(?:export\s+)?(?:async\s+)?(?:function\s+([A-Za-z_$][\w$]*)|const\s+([A-Za-z_$][\w$]*)\s*=)/gmu)];
  decls.forEach((m, i) => {
    const name = m[1] ?? m[2];
    const body = code.slice(m.index, decls[i + 1]?.index ?? code.length);
    if (name !== undefined && /\bsetTimeout\b/u.test(body)) names.add(name);
  });
  return names;
}

/** 从 open 处的左括号起，取到配对的右括号为止的参数文本。 */
function argsAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    if (text[i] === ")") depth -= 1;
    if (depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/** 窗口里定时器等待的总毫秒数：数字字面量或本文件 const 常量；简单 for (i = 0; i < N; ...) 循环按 N 倍计。 */
function timerWindowMs(window: string, code: string, names: ReadonlySet<string>): number {
  const constValue = (id: string): number => Number(new RegExp(String.raw`\bconst\s+${id}\s*(?::\s*number\s*)?=\s*([\d_]+)\b`, "u").exec(code)?.[1]?.replaceAll("_", "") ?? 0);
  const valueOf = (token: string): number => (/^\d/u.test(token) ? Number(token.replaceAll("_", "")) : constValue(token));
  let total = 0;
  for (const m of window.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/gu)) {
    if (m[1] === undefined || !names.has(m[1])) continue;
    const args = argsAt(window, m.index + m[0].length - 1);
    total += Math.max(0, ...[...args.matchAll(/\b(?:\d[\d_]*|[A-Z_][A-Z0-9_]*)\b/gu)].map((t) => valueOf(t[0])));
  }
  const loop = /\bfor\s*\(\s*let\s+\w+\s*=\s*0\s*;\s*\w+\s*<\s*([\w_]+)\s*;/u.exec(window)?.[1];
  return loop === undefined ? total : total * Math.max(1, valueOf(loop));
}

describe("#949-2 stop-scope 第 2 条用例的区分力", () => {
  const code = codeOf(STOP_SCOPE);
  const secondCase = topLevelCases(code)[1] ?? "";
  const closeAt = secondCase.search(/\bclient\.close\(\)/u);
  const releaseAt = closeAt < 0 ? -1 : secondCase.indexOf("rmSync(", closeAt);
  const finallyAt = secondCase.search(/\}\s*finally\s*\{/u);
  const pendingWindow = releaseAt < 0 ? "" : secondCase.slice(closeAt, releaseAt);

  it("第 2 条用例还在，且先调 close()、再删 hold 文件放行 SIGTERM", () => {
    expect(secondCase, `${STOP_SCOPE} 找不到第 2 条顶层用例`).not.toBe("");
    expect(closeAt, "第 2 条用例里没有 client.close() 调用").toBeGreaterThanOrEqual(0);
    expect(releaseAt, "close() 之后没有 rmSync(...) 放行").toBeGreaterThan(closeAt);
  });

  it(`#949-2 放行前用至少 ${String(MIN_PENDING_WINDOW_MS)}ms 的定时器窗口确认 close() 仍挂起（不再只等微任务）`, () => {
    const ms = timerWindowMs(pendingWindow, code, timerNames(code));
    expect(ms, `close() 到放行之间的定时器等待只有 ${String(ms)}ms：\n${pendingWindow}`).toBeGreaterThanOrEqual(MIN_PENDING_WINDOW_MS);
    expect(pendingWindow, "放行前没有断言 close() 仍未 resolve").toMatch(/\bexpect\s*\(/u);
  });

  it("#949-2 放行后再断言 close() 已 resolve", () => {
    const afterRelease = releaseAt < 0 ? "" : secondCase.slice(releaseAt, finallyAt > releaseAt ? finallyAt : undefined);
    expect(afterRelease, "放行之后没有断言").toMatch(/\bexpect\s*\(/u);
  });
});

describe("#949-3 移除遗留导出 writeStaticFakeHcConnectBin", () => {
  it("#949-3 herdr-hello-test-fixture.ts 不再导出 writeStaticFakeHcConnectBin", async () => {
    const mod: Record<string, unknown> = await import("../adapters/herdr-hello-test-fixture.ts");
    expect(Object.keys(mod).length).toBeGreaterThan(0);
    expect(Object.keys(mod)).not.toContain(LEGACY_EXPORT);
    expect(codeOf(HELLO_FIXTURE)).not.toMatch(/\bexport\s+(?:async\s+)?function\s+writeStaticFakeHcConnectBin\b|\bexport\s*\{[^}]*\bwriteStaticFakeHcConnectBin\b/u);
  });

  it("#949-3 herdr-hello-test-fixture.test.ts 删掉了对应那 1 条单测，另外 2 条还在", () => {
    const code = codeOf(HELLO_FIXTURE_TEST);
    expect(code).not.toMatch(/\bwriteStaticFakeHcConnectBin\b/u);
    expect(code).not.toContain("writes an executable fake hc script file containing the generated source");
    expect(code).toContain("builds hello wire payloads accepted by both plain and framed backend schemas");
    expect(code).toContain("escapes BiDi control characters when embedding screen text into generated fake hc scripts");
  });

  it("#949-3 test-files-fake-hc-migration-guard.test.ts 的 KEPT_EXCEPTIONS 不再保留 writeStaticFakeHcConnectBin", () => {
    const kept = /\bconst\s+KEPT_EXCEPTIONS\b[^=]*=\s*\[([\s\S]*?)\n\];/u.exec(codeOf(MIGRATION_GUARD))?.[1];
    expect(kept, `${MIGRATION_GUARD} 里找不到 KEPT_EXCEPTIONS`).toBeDefined();
    expect(kept).not.toMatch(/\bwriteStaticFakeHcConnectBin\b/u);
  });
});
