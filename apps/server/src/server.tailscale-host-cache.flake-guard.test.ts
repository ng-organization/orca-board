// #884 验收：server.tailscale-host-cache.integration.test.ts 偶发红（2 秒内等不到 403/403，收到 200/200）的原因是假 tailscale 撕裂读。
// 假 tailscale 在 "hold" 时每 25ms 读一次模式文件并 JSON.parse；测试切模式直接 writeFileSync(modeFile, …)，
// 它先把文件清空（O_TRUNC）再写，读正好落在两步之间就读到 ""，JSON.parse 抛错、假 tailscale 退出码 1 →
// 后台记 command_failed（暂时性故障）→ 凭缓存继续放行，按 3 秒退避才重探，超过 expect.poll 的 2 秒。
// 这里守三条：
//   AC-1 setMode 只整份替换模式文件：先写临时文件，再 renameSync 到 modeFile；文件里不再有对 modeFile 的直接写。
//   AC-2 原有断言和等待时限一条不少、不放宽，切到 logged_out 后紧跟原来那条 2 秒轮询；不加 retry / .skip / .only。
//   AC-3 同一类：apps/server 里别的测试只要起会读 modeFile 的假 tailscale，切模式也得整份替换。
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";

const SERVER_SRC = import.meta.dirname;
const TARGET = "server.tailscale-host-cache.integration.test.ts";
const SAME_CLASS_KNOWN = [TARGET, "tailscale-host.e2e.test.ts"];
const FAKE_READS_MODE_FILE = /readFileSync\(\$\{JSON\.stringify\(modeFile\)\}/u;
const DIRECT_MODE_FILE_WRITE = /\b(?:writeFileSync|appendFileSync|truncateSync|openSync|createWriteStream)\s*\(\s*modeFile\s*[,)]/u;
const SET_MODE_HEAD = /(?:const|let)\s+setMode\b[^=]*=[^{;]*?=>\s*\{|function\s+setMode\s*\([^)]*\)[^{;]*\{/u;
const CLOSERS: ReadonlySet<string> = new Set([")", "]", "}"]);

type Opener = "(" | "[" | "{" | "`" | "${";
type Visit = (index: number, char: string, depth: number) => boolean;

function readServerSource(relativePath: string): string {
  return readFileSync(join(SERVER_SRC, relativePath), "utf8");
}

function skipQuoted(source: string, start: number): number {
  const quote = source.charAt(start);
  let i = start + 1;
  while (i < source.length && source.charAt(i) !== quote) i += source.charAt(i) === "\\" ? 2 : 1;
  return i + 1;
}

function skipPast(source: string, marker: string, from: number): number {
  const at = source.indexOf(marker, from + 2);
  return at === -1 ? source.length : at + marker.length;
}

/** In template text: the next index; pops the template at its closing backtick, pushes `${` when code starts. */
function stepTemplate(source: string, i: number, stack: Opener[]): number {
  const char = source.charAt(i);
  if (char === "\\") return i + 2;
  if (char === "`") { stack.pop(); return i + 1; }
  if (char === "$" && source.charAt(i + 1) === "{") { stack.push("${"); return i + 2; }
  return i + 1;
}

/** If a string, comment or template starts at `i`: the index after what is skipped (templates are entered); else -1. */
function skipNonCode(source: string, i: number, stack: Opener[]): number {
  const char = source.charAt(i);
  const next = source.charAt(i + 1);
  if (char === "\"" || char === "'") return skipQuoted(source, i);
  if (char === "`") { stack.push("`"); return i + 1; }
  if (char === "/" && next === "/") return skipPast(source, "\n", i);
  if (char === "/" && next === "*") return skipPast(source, "*/", i);
  return -1;
}

/** Calls `visit` on every code character from `start` (strings, template text, comments skipped) with the open-bracket depth. */
function walkCode(source: string, start: number, visit: Visit): number {
  const stack: Opener[] = [];
  let i = start;
  while (i < source.length) {
    if (stack.at(-1) === "`") { i = stepTemplate(source, i, stack); continue; }
    const skipped = skipNonCode(source, i, stack);
    if (skipped !== -1) { i = skipped; continue; }
    const char = source.charAt(i);
    if (visit(i, char, stack.length)) return i;
    if (char === "(" || char === "[" || char === "{") stack.push(char);
    else if (CLOSERS.has(char)) stack.pop();
    i += 1;
  }
  return -1;
}

function matchingClose(source: string, open: number): number {
  return walkCode(source, open, (index, char, depth) => index > open && depth === 1 && CLOSERS.has(char));
}

/** Top-level argument texts (trimmed) of every `callee(...)` call in `code`. */
function callArguments(code: string, callee: string): string[][] {
  return [...code.matchAll(new RegExp(String.raw`\b${callee}\s*\(`, "gu"))].map((match) => {
    const open = match.index + match[0].length - 1;
    const close = matchingClose(code, open);
    const cuts = [open];
    walkCode(code, open + 1, (index, char, depth) => {
      if (index >= close) return true;
      if (depth === 0 && char === ",") cuts.push(index);
      return false;
    });
    cuts.push(close);
    const args: string[] = [];
    for (let k = 1; k < cuts.length; k += 1) args.push(code.slice((cuts[k - 1] ?? open) + 1, cuts[k]).trim());
    return args;
  });
}

/** The `setMode` helper, from its declaration to the brace that closes its body; null when there is none. */
function setModeSource(source: string): string | null {
  const head = SET_MODE_HEAD.exec(source);
  if (head === null) return null;
  const open = head.index + head[0].length - 1;
  return source.slice(head.index, matchingClose(source, open) + 1);
}

/** Why switching the fake's mode in `source` is not an all-or-nothing file replacement (empty when it is). */
function nonAtomicModeSwitches(source: string): string[] {
  const body = setModeSource(source);
  if (body === null) return ["找不到 setMode 的定义"];
  const problems: string[] = [];
  if (DIRECT_MODE_FILE_WRITE.test(source)) {
    problems.push("仍有对 modeFile 的直接写：writeFileSync 先清空再写，假 tailscale 赶上这一刻就读到空文件、JSON.parse 抛错");
  }
  const temps = callArguments(body, "writeFileSync").map(([target]) => target);
  const renames = callArguments(body, "renameSync").filter(([, to]) => to === "modeFile");
  if (renames.length === 0) {
    problems.push("setMode 没有 renameSync(临时文件, modeFile)，切模式不是整份替换");
  } else if (!renames.some(([from]) => temps.includes(from))) {
    problems.push("renameSync 换进 modeFile 的不是 setMode 里刚写好的临时文件");
  } else if (body.search(/\bwriteFileSync\s*\(/u) > body.search(/\brenameSync\s*\(/u)) {
    problems.push("要先写好临时文件，再 renameSync 到 modeFile");
  }
  return problems;
}

/** Whitespace-insensitive, trailing-comma-insensitive form, so reformatting alone neither passes nor fails a check. */
function normalized(code: string): string {
  return code.replace(/\s+/gu, "").replace(/,([)\]}])/gu, "$1");
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function serverTestFilesWithModeFileFake(): string[] {
  const self = basename(import.meta.filename);
  return readdirSync(SERVER_SRC, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".test.ts") && basename(path) !== self)
    .filter((path) => FAKE_READS_MODE_FILE.test(readServerSource(path)))
    .sort();
}

// 原文件里每条断言（含等待时限）和用例标题，按出现次数记；改动后至少还在这么多次。
const KEPT_IN_TARGET: ReadonlyArray<readonly [snippet: string, times: number]> = [
  ["it(\"AC4：认出域名后写入 <stateDir>/tailscale-host-cache.json，权限 0600；/health 与诊断日志不含真实域名\"", 1],
  ["describe(\"AC4：已有缓存时重启后台\"", 1],
  ["it(\"首次探活尚未返回时已缓存域名立即通过 Host 校验（200）；首次探活报 not_running（NeedsLogin）后立即 403 并删除缓存文件\"", 1],
  ["it(\"首次探活报 not_installed（tailscale 不存在）后立即 403 并删除缓存文件\"", 1],
  ["it(\"AC5：tailscale 不存在（真实 ENOENT）时首次探活毫秒级落定为 not_installed，start() 不空等 2 秒\"", 1],
  ["expect(harness.cacheFile).toBe(join(server.config.paths.stateDir, CACHE_FILE_NAME));", 1],
  ["await expect.poll(() => shellAndApi(server, HOST), { message: \"先认上域名\", timeout: 2_000 }).toBe(\"200/200\");", 1],
  ["await expect.poll(() => existsSync(harness.cacheFile), { message: \"缓存文件已写入\", timeout: 2_000 }).toBe(true);", 1],
  ["expect((statSync(harness.cacheFile).mode & 0o777).toString(8)).toBe(\"600\");", 1],
  ["expect(health.status).toBe(200);", 1],
  ["expect(health.body.toLowerCase()).not.toContain(\"tailnet.example\");", 2],
  ["expect(readLogsOtherThanHostRejections(server.config.paths.logDir).toLowerCase()).not.toContain(\"tailnet.example\");", 2],
  [
    "await vi.waitFor(() => { expect(existsSync(harness.cacheFile), \"首轮运行写下缓存文件\").toBe(true); }, { timeout: 3_000, interval: 50 });",
    1,
  ],
  [
    "harness.setMode(\"hold\"); const server = await harness.start(); "
      + "expect(await shellAndApi(server, HOST), \"首次探活还卡着，凭缓存放行\").toBe(\"200/200\");",
    1,
  ],
  [
    "harness.setMode(\"logged_out\"); "
      + "await expect.poll(() => shellAndApi(server, HOST), { message: \"首次探活报下线后撤销\", timeout: 2_000 }).toBe(\"403/403\");",
    1,
  ],
  ["expect(existsSync(harness.cacheFile), \"缓存文件已删除\").toBe(false);", 2],
  ["await expect.poll(() => shellAndApi(server, HOST), { message: \"首次探活报未安装后撤销\", timeout: 2_000 }).toBe(\"403/403\");", 1],
  ["expect(performance.now() - startedAt).toBeLessThan(1_000);", 1],
  ["expect(resolver.getHostStatus()).toEqual({ status: \"unavailable\", reason: \"not_installed\" });", 1],
];
const ORIGINAL_WAIT_TIMEOUTS = ["2_000", "2_000", "3_000", "2_000", "2_000"];
const RERUN_OR_SKIP: ReadonlyArray<readonly [pattern: RegExp, what: string]> = [
  [/\b(?:it|test|describe)(?:\.\w+)*\.(?:skip|only|todo|fails|skipIf|runIf)\b/u, ".skip / .only / .todo / .fails"],
  [/\bretry\s*:|\.retry\s*\(/u, "retry 自动重跑"],
  [/\bvi\.setConfig\s*\(/u, "vi.setConfig 改时限"],
];

describe("#884 AC-1：假 tailscale 的模式文件只整份替换", () => {
  it("setMode 先把新模式写进临时文件、再 renameSync 到 modeFile；文件里没有对 modeFile 的直接写", () => {
    expect(nonAtomicModeSwitches(readServerSource(TARGET))).toEqual([]);
  });
});

describe("#884 AC-2：原有断言与等待时限不动", () => {
  it("每条原有断言、等待时限和用例标题都还在；切到 logged_out 后紧跟原来那条 2 秒内必须 403/403 的轮询", () => {
    const source = normalized(readServerSource(TARGET));
    const missing = KEPT_IN_TARGET
      .filter(([snippet, times]) => occurrences(source, normalized(snippet)) < times)
      .map(([snippet]) => snippet);
    expect(missing).toEqual([]);
  });

  it("等待时限一个不加、一个不放宽（顺序也照旧）", () => {
    const timeouts = [...readServerSource(TARGET).matchAll(/\btimeout\s*:\s*([\d_]+)/gu)].map((match) => match[1]);
    expect(timeouts).toEqual(ORIGINAL_WAIT_TIMEOUTS);
  });

  it("不加 retry、不跳过、不只跑一条、不改时限配置", () => {
    const source = readServerSource(TARGET);
    expect(RERUN_OR_SKIP.filter(([pattern]) => pattern.test(source)).map(([, what]) => what)).toEqual([]);
  });
});

describe("#884 AC-3：同一类假 tailscale 一并守住", () => {
  it("apps/server 里凡是起会读 modeFile 的假 tailscale 的测试，切模式都整份替换", () => {
    const files = serverTestFilesWithModeFileFake();
    expect(files, "按特征找得到已知的两份，说明查找本身没落空").toEqual(expect.arrayContaining(SAME_CLASS_KNOWN));
    const problems = Object.fromEntries(files.map((path) => [path, nonAtomicModeSwitches(readServerSource(path))]));
    expect(problems).toEqual(Object.fromEntries(files.map((path) => [path, []])));
  });
});
