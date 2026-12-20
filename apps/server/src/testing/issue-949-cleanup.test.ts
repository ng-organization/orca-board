import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildFakeHcRelayScript } from "./fake-herdr-relay.ts";

// #949 验收测试 第 2、3 条：纯静态读源码，不起子进程。先去掉注释（保留字符串字面量），再按正则判断。
// 第 2 条（按 #949 评论里定下的方案 A）：stop-scope 第 2 条用例在 close() 之后、放行之前，用 expect.poll 等假 relay
//   在 SIGTERM 扣住循环里写的心跳计数比 close() 前至少多推进 3 轮，再断言 close() 仍未 resolve；放行后再断言 close() 已 resolve。
//   扣住循环每 10ms 写一轮，多推进 k 轮约等于 close() 之后过了 (k-1)×10ms；实测不扣住 SIGTERM 时 close() 在 2.5～13ms 内 resolve，
//   所以至少 3 轮（约 20ms）才有区分力。只等微任务不算；固定 sleep 违反 orca/no-fixed-sleep-in-test（ADR 0012），也不算。
// 第 3 条：移除遗留导出 writeStaticFakeHcConnectBin，删掉它那 1 条单测，守卫的保留清单不再保它。

const SRC = resolve(import.meta.dirname, "..");
const STOP_SCOPE = "adapters/herdr-client.stop-scope.integration.test.ts";
const HELLO_FIXTURE = "adapters/herdr-hello-test-fixture.ts";
const HELLO_FIXTURE_TEST = "adapters/herdr-hello-test-fixture.test.ts";
const MIGRATION_GUARD = "testing/test-files-fake-hc-migration-guard.test.ts";
const LEGACY_EXPORT = "writeStaticFakeHcConnectBin";
const MIN_HOLD_TICKS_AFTER_CLOSE = 3;
const PROBE_TICK_FILE = "/probe/sigterm-hold-ticks.log";

const LITERAL_OR_COMMENT_RE = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu;
const codeOf = (file: string): string =>
  readFileSync(resolve(SRC, file), "utf8").replace(LITERAL_OR_COMMENT_RE, (whole: string, literal: string | undefined) => literal ?? whole.replace(/[^\n]/gu, ""));
const wordRe = (name: string): RegExp => new RegExp(String.raw`(?<![\w$])${name.replaceAll("$", "\\$")}(?![\w$])`, "u");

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

/** 数字字面量或本文件 const 常量的值。 */
function numberOf(token: string, code: string): number {
  if (/^\d/u.test(token)) return Number(token.replaceAll("_", ""));
  return Number(new RegExp(String.raw`\bconst\s+${token}\s*(?::\s*number\s*)?=\s*([\d_]+)\b`, "u").exec(code)?.[1]?.replaceAll("_", "") ?? 0);
}

/** 窗口里 `await expect.poll(...)` 及紧跟的递增比较：poll 参数、比较名、比较参数，以及比较之后的剩余文本。 */
function pendingPoll(window: string): { readonly offset: number; readonly pollArgs: string; readonly matcher: string; readonly matcherArgs: string; readonly rest: string } | null {
  const poll = /\bawait\s+expect\s*\.\s*poll\s*\(/u.exec(window);
  if (poll === null) return null;
  const pollArgs = argsAt(window, poll.index + poll[0].length - 1);
  const pollEnd = poll.index + poll[0].length + pollArgs.length + 1;
  const matcher = /^\s*\.\s*(toBeGreaterThan(?:OrEqual)?)\s*\(/u.exec(window.slice(pollEnd));
  const matcherOpen = pollEnd + (matcher?.[0].length ?? 0) - 1;
  const matcherArgs = matcher === null ? "" : argsAt(window, matcherOpen);
  return { offset: poll.index, pollArgs, matcher: matcher?.[1] ?? "", matcherArgs, rest: matcher === null ? "" : window.slice(matcherOpen + matcherArgs.length + 2) };
}

describe("#949-2 stop-scope 第 2 条用例的区分力", () => {
  const code = codeOf(STOP_SCOPE);
  const secondCase = topLevelCases(code)[1] ?? "";
  const closeAt = secondCase.search(/\bclient\.close\(\)/u);
  const releaseAt = closeAt < 0 ? -1 : secondCase.indexOf("rmSync(", closeAt);
  const finallyAt = secondCase.search(/\}\s*finally\s*\{/u);
  const pendingWindow = releaseAt < 0 ? "" : secondCase.slice(closeAt, releaseAt);
  const afterRelease = releaseAt < 0 ? "" : secondCase.slice(releaseAt, finallyAt > releaseAt ? finallyAt : undefined);
  const resolvedFlag = /\b([A-Za-z_$][\w$]*)\s*=\s*true\b/u.exec(pendingWindow)?.[1] ?? "closeResolved";
  const poll = pendingPoll(pendingWindow);
  const relayOptions = (/\brelay\s*:\s*\{([^}]*)\}/u.exec(secondCase)?.[1] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry): readonly [string, string] => {
      const [key = "", local = key] = entry.split(/\s*:\s*/u);
      return [key, local];
    });
  const tickOption = poll === null ? undefined : relayOptions.find(([, local]) => wordRe(local).test(poll.pollArgs));

  it("第 2 条用例还在，且先调 close()、再删 hold 文件放行 SIGTERM", () => {
    expect(secondCase, `${STOP_SCOPE} 找不到第 2 条顶层用例`).not.toBe("");
    expect(closeAt, "第 2 条用例里没有 client.close() 调用").toBeGreaterThanOrEqual(0);
    expect(releaseAt, "close() 之后没有 rmSync(...) 放行").toBeGreaterThan(closeAt);
  });

  it(`#949-2 放行前用 expect.poll 等扣住心跳比 close() 前至少多推进 ${String(MIN_HOLD_TICKS_AFTER_CLOSE)} 轮，再断言 close() 仍未 resolve（不再只等微任务，也不用固定 sleep）`, () => {
    const sleeps = [...pendingWindow.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/gu)].map((m) => m[1] ?? "").filter((name) => timerNames(code).has(name));
    expect(sleeps, `close() 到放行之间不许用固定 sleep：\n${pendingWindow}`).toEqual([]);
    expect(poll, `close() 到放行之间没有 await expect.poll(...)：\n${pendingWindow}`).not.toBeNull();
    expect(tickOption, `expect.poll 读的不是传给假 relay 的某个文件（relay 选项：${JSON.stringify(relayOptions)}）`).toBeDefined();
    expect(poll?.matcher, "expect.poll 后面要紧跟 toBeGreaterThan / toBeGreaterThanOrEqual 判断心跳递增").toMatch(/^toBeGreaterThan(?:OrEqual)?$/u);

    const beforePoll = secondCase.slice(0, closeAt + (poll?.offset ?? 0));
    const tickFileVar = tickOption?.[1] ?? "\0";
    const baselines = [...beforePoll.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]*)/gu)]
      .filter((m) => wordRe(tickFileVar).test(m[2] ?? ""))
      .map((m) => m[1] ?? "");
    const matcherArgs = poll?.matcherArgs ?? "";
    expect(baselines.some((name) => wordRe(name).test(matcherArgs)), `心跳递增要以 poll 之前读到的心跳计数为基准（候选：${baselines.join(", ")}；实际：${matcherArgs}）`).toBe(true);
    const increment = [...matcherArgs.matchAll(/\b(?:\d[\d_]*|[A-Z_][A-Z0-9_]*)\b/gu)].reduce((sum, m) => sum + numberOf(m[0], code), 0);
    const ticks = poll?.matcher === "toBeGreaterThan" ? increment + 1 : increment;
    expect(ticks, `close() 之后至少要多推进 ${String(MIN_HOLD_TICKS_AFTER_CLOSE)} 轮心跳，实际只要求 ${String(ticks)} 轮：${matcherArgs}`).toBeGreaterThanOrEqual(MIN_HOLD_TICKS_AFTER_CLOSE);
    expect(poll?.rest ?? "", "poll 之后、放行之前没有断言 close() 仍未 resolve").toMatch(new RegExp(String.raw`\bexpect\s*\(\s*${resolvedFlag}\s*\)\s*\.\s*toBe\s*\(\s*false\s*\)`, "u"));
  });

  it("#949-2 expect.poll 读的心跳由假 relay 在 SIGTERM 扣住循环里写入", () => {
    const key = tickOption?.[0] ?? "";
    expect(key, "第 2 条用例没把 expect.poll 读的文件作为选项传给假 relay").not.toBe("");
    const script = buildFakeHcRelayScript(0, { holdSigtermFile: "/probe/hold-sigterm.flag", [key]: PROBE_TICK_FILE });
    const tickId = new RegExp(String.raw`\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*${JSON.stringify(PROBE_TICK_FILE)}`, "u").exec(script)?.[1] ?? "\0";
    const holdLoopAt = script.indexOf("setInterval(");
    const holdLoop = holdLoopAt < 0 ? "" : argsAt(script, holdLoopAt + "setInterval".length);
    expect(holdLoop, `假 relay 的扣住循环没往选项 ${key} 指定的文件写心跳：\n${script}`).toMatch(new RegExp(String.raw`\b(?:appendFileSync|writeFileSync)\s*\(\s*${tickId.replaceAll("$", "\\$")}\b`, "u"));
  });

  it("#949-2 放行后再断言 close() 已 resolve", () => {
    expect(afterRelease, "放行之后没有断言 close() 已 resolve").toMatch(
      new RegExp(String.raw`\bexpect\s*\(\s*${resolvedFlag}\s*\)\s*\.\s*toBe\s*\(\s*true\s*\)|\bawait\s+expect\s*\(\s*[A-Za-z_$][\w$]*\s*\)\s*\.\s*resolves\b`, "u"),
    );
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
