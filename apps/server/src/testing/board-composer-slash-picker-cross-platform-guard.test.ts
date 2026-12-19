import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

// #831 验收测试：斜杠选择器验收 4 在 macOS 本机必挂、Linux CI 上是绿的。
// 原因：Playwright 在 macOS 上按 Cocoa 键位把 Home / End / PageUp / PageDown 翻成「滚动文档」命令，
// 不移光标；Linux 上同一个键把光标移到行首 / 行尾。测试里裸写这类单平台编辑按键，就只在一边成立。
// 这里守三件事：验收 4 的既有断言原样保留、e2e 超时与零重试不变、e2e 及辅助文件不再裸用单平台编辑按键。
const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const SELECT_E2E_PATH = join(SERVER_SRC_DIR, "board-composer-slash-picker.select.e2e.test.ts");
const PAGE_FIXTURE_PATH = join(SERVER_SRC_DIR, "board-composer-slash-picker-page-test-fixture.ts");
const VITEST_CONFIG_PATH = resolve(SERVER_SRC_DIR, "../../..", "vitest.config.ts");
const SCANNED_FILE_RE = /(?:\.e2e\.test|-test-fixture|\.e2e-helper)\.ts$/u;

type Kind = "str" | "ident" | "num" | "punct";
interface Tok { readonly kind: Kind; readonly text: string; readonly pos: number; }
interface Src { readonly toks: readonly Tok[]; readonly match: readonly number[]; readonly blockOf: readonly number[]; }
interface KeyHit { readonly file: string; readonly line: number; readonly key: string; readonly why: string; }
type BlockKind = "fn" | "obj" | "ctrl";

const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "await", "of", "in", "new", "delete", "void", "throw", "yield", "else", "do"]);
const CTRL_HEADS = new Set(["if", "for", "while", "switch", "catch", "with"]);
const OBJ_HEADS = new Set(["(", ",", ":", "=", "[", "?", "return", "||", "&&", "??", "..."]);
// 跳过、只跑、重试、改配置、固定等待：验收 4 所在文件里一个都不许出现。
const BANNED_IN_SELECT = new Set(["skip", "skipIf", "runIf", "todo", "only", "fails", "retry", "repeats", "setConfig"]);
const FIXED_WAITS = new Set(["waitForTimeout", "setTimeout", "setInterval", "sleep", "delay", "waitMs", "pause"]);
// macOS 上被 Playwright 映射成滚动命令、Linux 上移光标的导航键（带任何修饰键都算）。
const NAV_KEYS = new Set(["Home", "End", "PageUp", "PageDown"]);
// Linux 上是编辑快捷键（全选 / 复制 / 粘贴 / 剪切 / 撤销 / 按词移动删除）、macOS 上另有含义；终端里它们是控制字节，放行。
const EDIT_SHORTCUT_KEYS = new Set(["a", "c", "v", "x", "y", "z", "ArrowLeft", "ArrowRight", "Backspace", "Delete"]);

const lineAt = (src: string, pos: number): number => src.slice(0, pos).split("\n").length;
const isOpen = (t: Tok | undefined): boolean => t?.kind === "punct" && (t.text === "(" || t.text === "[" || t.text === "{");
const isClose = (t: Tok | undefined): boolean => t?.kind === "punct" && (t.text === ")" || t.text === "]" || t.text === "}");

const TOKEN_RE = /\s+|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?|[\w$]+|\.\.\.|[=!]==|=>|\?\.|\?\?|&&|\|\||[=!<>]=|\+\+|--|[\s\S]/uy;
const REGEX_RE = /\/(?:\\.|\[(?:\\.|[^\]\n])*\]|[^/\\\n])+\/[a-z]*/uy;
const stickyEnd = (re: RegExp, src: string, i: number): number => { re.lastIndex = i; return i + (re.exec(src)?.[0].length ?? 1); };

/** 模板字面量（含 ${...} 里嵌套的字符串和模板）整体算一个 token。 */
function skipTemplate(src: string, start: number): number {
  let [i, depth] = [start + 1, 0];
  while (i < src.length && (depth > 0 || src.charAt(i) !== "`")) {
    const ch = src.charAt(i);
    if (ch === "\\") i += 1;
    else if (src.startsWith("${", i)) { depth += 1; i += 1; }
    else if (depth > 0 && /["'`]/u.test(ch)) i = (ch === "`" ? skipTemplate(src, i) : stickyEnd(TOKEN_RE, src, i)) - 1;
    else if (depth > 0 && (ch === "{" || ch === "}")) depth += ch === "{" ? 1 : -1;
    i += 1;
  }
  return i + 1;
}

function regexAllowed(prev: Tok | undefined): boolean {
  if (prev === undefined) return true;
  if (prev.kind === "ident") return REGEX_KEYWORDS.has(prev.text);
  return prev.kind === "punct" && prev.text !== ")" && prev.text !== "]" && prev.text !== "}";
}

function tokenEnd(src: string, i: number, prev: Tok | undefined): number {
  if (src.charAt(i) === "`") return skipTemplate(src, i);
  const regex = src.charAt(i) === "/" && !/^\/[/*]/u.test(src.slice(i, i + 2)) && regexAllowed(prev);
  return regex ? stickyEnd(REGEX_RE, src, i) : stickyEnd(TOKEN_RE, src, i);
}

function kindOf(text: string): Kind {
  if (/^["'`]/u.test(text) || (text.startsWith("/") && text.length > 1)) return "str";
  if (/^\d/u.test(text)) return "num";
  return /^[\w$]/u.test(text) ? "ident" : "punct";
}

function parse(src: string): Src {
  const toks: Tok[] = [];
  for (let i = 0; i < src.length; ) {
    const end = Math.max(i + 1, tokenEnd(src, i, toks.at(-1)));
    const text = src.slice(i, end);
    if (!/^(?:\s|\/\/|\/\*)/u.test(text)) toks.push({ kind: kindOf(text), text, pos: i });
    i = end;
  }
  const match = toks.map(() => -1);
  const blockOf = toks.map(() => -1);
  const [stack, braces]: [number[], number[]] = [[], []];
  toks.forEach((t, i) => {
    blockOf[i] = braces.at(-1) ?? -1;
    if (isOpen(t)) { stack.push(i); if (t.text === "{") braces.push(i); return; }
    if (!isClose(t)) return;
    const open = stack.pop() ?? -1;
    if (open >= 0) { match[open] = i; match[i] = open; }
    if (t.text === "}") braces.pop();
  });
  return { toks, match, blockOf };
}

/** 字符串 / 无插值模板字面量的值；其他返回 null。 */
function literalValue(t: Tok | undefined): string | null {
  if (t?.kind !== "str" || t.text.startsWith("/")) return null;
  return t.text.startsWith("`") && t.text.includes("${") ? null : t.text.slice(1, -1);
}

function blockKind(s: Src, open: number): BlockKind {
  const prev = s.toks[open - 1];
  if (prev === undefined) return "ctrl";
  if (prev.text === "=>") return "fn";
  if (prev.text === ")") return CTRL_HEADS.has(s.toks[(s.match[open - 1] ?? 0) - 1]?.text ?? "") ? "ctrl" : "fn";
  if (prev.text === "else" || prev.text === "try" || prev.text === "finally" || prev.text === "do") return "ctrl";
  if (OBJ_HEADS.has(prev.text)) return "obj";
  return prev.text === "{" || prev.text === "}" || prev.text === ";" ? "ctrl" : "fn";
}

/** 把 (open, close) 之间按顶层逗号切成参数段，每段是 [起, 止)。 */
function splitArgs(s: Src, open: number): readonly (readonly [number, number])[] {
  const close = s.match[open] ?? -1;
  const out: (readonly [number, number])[] = [];
  let seg = open + 1;
  for (let i = open + 1; i < close; i += 1) {
    if (isOpen(s.toks[i])) i = s.match[i] ?? i;
    else if (s.toks[i]?.text === ",") { out.push([seg, i]); seg = i + 1; }
  }
  return close > seg ? [...out, [seg, close]] : out;
}

/** 第 i 个 token 是语句边界时返回边界位置（顶层分号，或 if / for / 函数声明之类块的右括号），否则 -1。 */
function boundaryAt(s: Src, i: number): number {
  if (s.toks[i]?.text === ";") return i;
  return s.toks[i]?.text === "{" && blockKind(s, i) !== "obj" && s.toks[i - 1]?.text !== "=>" ? (s.match[i] ?? i) : -1;
}

/** idx 所在的语句 [起, 止)：只在它所在的非对象块里按顶层边界切。 */
function statementAround(s: Src, idx: number): readonly [number, number] {
  let block = s.blockOf[idx] ?? -1;
  while (block >= 0 && blockKind(s, block) === "obj") block = s.blockOf[block] ?? -1;
  const end = block >= 0 ? (s.match[block] ?? s.toks.length) : s.toks.length;
  let start = block + 1;
  for (let i = block + 1; i < end; i += 1) {
    const stop = boundaryAt(s, i);
    if (stop >= idx) return [start, stop + 1];
    if (stop >= 0) start = stop + 1;
    if (isOpen(s.toks[i])) i = s.match[i] ?? i;
  }
  return [start, end];
}

/** idx 到测试回调体 body 之间只隔着函数体和对象字面量（没有 if / for / try 之类）。 */
function unconditional(s: Src, idx: number, body: number): boolean {
  for (let b = s.blockOf[idx] ?? -1; b >= 0; b = s.blockOf[b] ?? -1) {
    if (b === body) return true;
    if (blockKind(s, b) === "ctrl") return false;
  }
  return false;
}

const startsWithExpect = (s: Src, at: number): boolean => s.toks[at]?.text === "expect" || (s.toks[at]?.text === "await" && s.toks[at + 1]?.text === "expect");

interface Assertion { readonly msg: string; readonly value: string; readonly not?: true; }
interface TestSpec { readonly prefix: string; readonly assertions: readonly Assertion[]; readonly minHiddenWaits: number; readonly control?: string; }
// 验收 4 关掉：Esc 关掉且文字不变、打空格关掉、删掉开头的 / 关掉、删掉唯一的 / 关掉（每步都等列表关掉）。
const CLOSE_SPEC: TestSpec = {
  prefix: "验收 4 关掉", minHiddenWaits: 4,
  assertions: [{ msg: "Esc 后文字不变", value: "/gri" }, { msg: "打了空格", value: "/gri " }, { msg: "开头的 / 删掉了", value: "gri" }, { msg: "唯一的 / 删掉了", value: "" }],
};
// 验收 4 不弹：/ 不在开头不弹、发话框不标展开，并保留「清空后打 /gri 会弹」的对照。
const NO_POPUP_SPEC: TestSpec = {
  prefix: "验收 4 不弹", minHiddenWaits: 0, control: "/gri",
  assertions: [{ msg: "文字打进去了", value: "你好 /gri" }, { msg: "/ 不在开头不弹列表", value: "0" }, { msg: "发话框没有标成展开", value: "true", not: true }],
};
const MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual"]);

function hasMatcher(s: Src, [from, to]: readonly [number, number], a: Assertion): boolean {
  for (let j = from; j < to; j += 1) {
    const v = s.toks[j + 2];
    const value = literalValue(v) ?? (v?.kind === "num" ? v.text.replaceAll("_", "") : null);
    const negated = s.toks[j - 2]?.text === "not" && s.toks[j - 3]?.text === ".";
    if (MATCHERS.has(s.toks[j]?.text ?? "") && s.toks[j - 1]?.text === "." && s.toks[j + 1]?.text === "(" && value === a.value && s.toks[j + 3]?.text === ")" && negated === (a.not === true)) return true;
  }
  return false;
}

function checkAssertion(s: Src, [from, to]: readonly [number, number], body: number, a: Assertion): string | null {
  const at = s.toks.findIndex((t, i) => i > from && i < to && literalValue(t) === a.msg);
  if (at < 0) return `缺少断言「${a.msg}」`;
  const stmt = statementAround(s, at);
  if (!unconditional(s, at, body) || !startsWithExpect(s, stmt[0])) return `断言「${a.msg}」被放进了条件分支或不再是独立的 expect 语句`;
  return hasMatcher(s, stmt, a) ? null : `断言「${a.msg}」的期望值不再是 ${a.not === true ? "not." : ""}${JSON.stringify(a.value)}`;
}

function countHiddenWaits(s: Src, [from, to]: readonly [number, number], body: number): number {
  return s.toks.filter((t, i) => {
    if (i <= from || i >= to || t.text !== "waitFor" || s.toks[i + 1]?.text !== "(" || s.toks[i + 2]?.text !== "{") return false;
    const state = literalValue(s.toks[i + 5]);
    const shape = s.toks[i + 3]?.text === "state" && s.toks[i + 4]?.text === ":" && (state === "hidden" || state === "detached") && s.toks[i + 6]?.text === "}" && s.toks[i + 7]?.text === ")";
    return shape && unconditional(s, i, body) && s.toks[statementAround(s, i)[0]]?.text === "await";
  }).length;
}

/** 测试回调里（以及它直接包着的 withPickerBoard 回调里）的 return：等于按条件提前结束、跳过后面的断言。 */
function earlyReturns(s: Src, [from, to]: readonly [number, number], body: number): number {
  const fnDepth = (i: number): number => { let [n, b] = [0, s.blockOf[i] ?? -1]; while (b >= 0 && b !== body) { n += blockKind(s, b) === "fn" ? 1 : 0; b = s.blockOf[b] ?? -1; } return b === body ? n + 1 : Infinity; };
  return s.toks.filter((t, i) => i > from && i < to && t.text === "return" && fnDepth(i) <= 2).length;
}

function findTest(s: Src, prefix: string): { readonly range: readonly [number, number]; readonly body: number } | string {
  const calls = s.toks.flatMap((t, i) => ((t.text === "it" || t.text === "test") && s.toks[i - 1]?.text !== "." && s.toks[i + 1]?.text === "(" && (literalValue(s.toks[i + 2]) ?? "").startsWith(prefix) ? [i + 1] : []));
  const open = calls[0];
  if (calls.length !== 1 || open === undefined) return `「${prefix}」测试应恰好有 1 条（现在 ${String(calls.length)} 条，或被改成了 it.skip / it.todo 之类）`;
  const args = splitArgs(s, open);
  if (args.length !== 2) return `「${prefix}」测试只能有标题和回调两个参数（不许加选项、超时或重试）`;
  const [fnFrom, fnTo] = args[1] ?? [0, 0];
  const arrow = s.toks.findIndex((t, i) => i >= fnFrom && i < fnTo && t.text === "=>");
  if (arrow < 0 || s.toks[arrow + 1]?.text !== "{") return `「${prefix}」测试回调不是 async () => { ... } 形式`;
  return { range: [open, s.match[open] ?? open], body: arrow + 1 };
}

function hasControl(s: Src, [from, to]: readonly [number, number], body: number, typed: string): boolean {
  return s.toks.some((t, i) => i > from && i < to && t.text === "openWith" && s.toks[i - 1]?.text === "await" && s.toks[i + 1]?.text === "(" && literalValue(s.toks[(s.match[i + 1] ?? 0) - 1]) === typed && unconditional(s, i, body));
}

function checkTest(s: Src, spec: TestSpec): readonly string[] {
  const found = findTest(s, spec.prefix);
  if (typeof found === "string") return [found];
  const problems = spec.assertions.flatMap((a) => checkAssertion(s, found.range, found.body, a) ?? []);
  const waits = countHiddenWaits(s, found.range, found.body);
  if (waits < spec.minHiddenWaits) problems.push(`「${spec.prefix}」里无条件等列表关掉（waitFor({ state: "hidden" })）的地方应至少 ${String(spec.minHiddenWaits)} 处，现在 ${String(waits)} 处`);
  if (earlyReturns(s, found.range, found.body) > 0) problems.push(`「${spec.prefix}」测试回调里有 return，会按条件提前结束、跳过后面的断言`);
  if (spec.control !== undefined && !hasControl(s, found.range, found.body, spec.control)) problems.push(`「${spec.prefix}」缺少对照：同一页面清空后打 ${spec.control} 会弹`);
  return problems;
}

/** 文件里出现的跳过 / 重试 / 固定等待写法（只看代码，不看字符串和注释）。 */
function bannedIdents(src: string, banned: ReadonlySet<string>): readonly string[] {
  return [...new Set(parse(src).toks.filter((t) => t.kind === "ident" && banned.has(t.text)).map((t) => t.text))];
}

/** #831 AC-2：验收 4 两条测试的全部既有断言原样、无条件保留，不跳过、不重试、不固定等待。 */
function checkSelectTest(src: string): readonly string[] {
  const s = parse(src);
  const banned = bannedIdents(src, new Set([...BANNED_IN_SELECT, ...FIXED_WAITS])).map((name) => `出现了跳过 / 重试 / 固定等待写法：${name}`);
  return [...banned, ...checkTest(s, CLOSE_SPEC), ...checkTest(s, NO_POPUP_SPEC)];
}

function keyRisk(key: string, terminal: boolean): string | null {
  const parts = key.split("+");
  const mods = parts.slice(0, -1);
  const raw = (parts.at(-1) ?? "").replace(/^Key(?=[A-Z]$)/u, "");
  const main = raw.length === 1 ? raw.toLowerCase() : raw;
  if (mods.includes("ControlOrMeta")) return null;
  if (NAV_KEYS.has(raw)) return "macOS 上 Playwright 把它翻成滚动文档命令、不移光标，Linux 上才移到行首 / 行尾";
  const ctrlOrAlt = mods.includes("Control") || mods.includes("Alt");
  if (!terminal && ctrlOrAlt && EDIT_SHORTCUT_KEYS.has(main)) return "Linux 上是编辑快捷键，macOS 上含义不同（那边用 Meta 或别的组合）";
  return null;
}

/** #831 AC-4：.press(...) / keyboard.down(...) 里裸写（字面量或指向字面量的常量）的单平台编辑按键。 */
function scanBareKeys(file: string, src: string): readonly KeyHit[] {
  const s = parse(src);
  const terminal = basename(file).includes("terminal");
  const consts = new Map(s.toks.flatMap((t, i): [string, string][] => {
    const [name, value, after] = [s.toks[i + 1], literalValue(s.toks[i + 3]), s.toks[i + 4]?.text ?? ";"];
    return t.text === "const" && name?.kind === "ident" && s.toks[i + 2]?.text === "=" && value !== null && (after === ";" || after === "," || after === "as") ? [[name.text, value]] : [];
  }));
  return s.toks.flatMap((t, i) => {
    const isPress = t.text === "press" && s.toks[i - 1]?.text === "." && s.toks[i + 1]?.text === "(";
    const isDown = t.text === "down" && s.toks[i - 1]?.text === "." && s.toks[i - 2]?.text === "keyboard" && s.toks[i + 1]?.text === "(";
    if (!isPress && !isDown) return [];
    return splitArgs(s, i + 1).flatMap(([a, b]) => {
      const tok = s.toks[a];
      const key = b !== a + 1 || tok === undefined ? null : tok.kind === "ident" ? (consts.get(tok.text) ?? null) : literalValue(tok);
      const why = key === null ? null : keyRisk(key, terminal);
      return key === null || why === null || tok === undefined ? [] : [{ file, line: lineAt(src, tok.pos), key, why }];
    });
  });
}

function listScannedFiles(dir: string): readonly string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : listScannedFiles(full);
    return e.isFile() && SCANNED_FILE_RE.test(e.name) ? [full] : [];
  }).sort();
}

/** #831 AC-3：顶层 retry: 0、e2e 项目 testTimeout: 20_000，且任何一处 retry 都只能是 0。 */
function checkVitestConfig(src: string): readonly string[] {
  const s = parse(src);
  const numAt = (i: number): number | null => { const t = s.toks[i]; return t?.kind === "num" ? Number(t.text.replaceAll("_", "")) : null; };
  const keyIn = (block: number, key: string): number | null | undefined => {
    const i = s.toks.findIndex((t, j) => s.blockOf[j] === block && t.text === key && s.toks[j + 1]?.text === ":");
    return i < 0 ? undefined : numAt(i + 2);
  };
  const root = s.blockOf[s.toks.findIndex((t, j) => t.text === "projects" && s.toks[j + 1]?.text === ":")] ?? -1;
  const e2e = s.blockOf[s.toks.findIndex((t, j) => t.text === "name" && s.toks[j + 1]?.text === ":" && literalValue(s.toks[j + 2]) === "e2e")] ?? -1;
  const nonZeroRetry = s.toks.some((t, j) => t.text === "retry" && s.toks[j + 1]?.text === ":" && numAt(j + 2) !== 0);
  return [
    ...(root >= 0 && keyIn(root, "retry") === 0 ? [] : ["vitest.config.ts 顶层应为 retry: 0"]),
    ...(e2e >= 0 && keyIn(e2e, "testTimeout") === 20_000 ? [] : ["vitest.config.ts 的 e2e 项目应为 testTimeout: 20_000"]),
    ...(e2e >= 0 && keyIn(e2e, "retry") !== undefined && keyIn(e2e, "retry") !== 0 ? ["vitest.config.ts 的 e2e 项目 retry 应为 0"] : []),
    ...(nonZeroRetry ? ["vitest.config.ts 里有不为 0 的 retry"] : []),
  ];
}

const formatHits = (hits: readonly KeyHit[]): string => hits.map((h) => `${h.file}:${String(h.line)} 裸用 press("${h.key}")：${h.why}`).join("\n");

it("[AC-2] 验收 4 关掉 / 不弹的全部既有断言原样、无条件保留，不跳过、不重试、不按平台跳过、不固定等待；夹具也不固定等待", () => {
  expect(checkSelectTest(readFileSync(SELECT_E2E_PATH, "utf8"))).toEqual([]);
  expect(bannedIdents(readFileSync(PAGE_FIXTURE_PATH, "utf8"), FIXED_WAITS)).toEqual([]);
});

it("[AC-2] 验收 4「删掉开头的 /」不再裸用单平台按键（如 Home），Linux 与 macOS 都能真把光标移到开头", () => {
  const hits = scanBareKeys(relative(SERVER_SRC_DIR, SELECT_E2E_PATH), readFileSync(SELECT_E2E_PATH, "utf8"));
  expect(hits, formatHits(hits)).toEqual([]);
});

it("[AC-3] vitest.config.ts 保持 e2e testTimeout: 20_000 与 retry: 0", () => {
  expect(checkVitestConfig(readFileSync(VITEST_CONFIG_PATH, "utf8"))).toEqual([]);
});

it("[AC-4] apps/server/src 下全部 e2e 测试及辅助文件不裸用单平台编辑按键（Home / End / PageUp / PageDown、文本框里的 Control+a/c/v 之类）", () => {
  const files = listScannedFiles(SERVER_SRC_DIR);
  expect(files.length).toBeGreaterThan(50);
  const hits = files.flatMap((p) => scanBareKeys(relative(SERVER_SRC_DIR, p), readFileSync(p, "utf8")));
  expect(hits, formatHits(hits)).toEqual([]);
});

const SAMPLE_CLOSE = 'it("验收 4 关掉：样例", async () => { await withPickerBoard({}, async ({ page }) => { await openWith(page, "/gri"); await page.keyboard.press("Escape"); await commandList(page).waitFor({ state: "hidden" }); expect.soft((await readComposer(page)).value, "Esc 后文字不变").toBe("/gri"); await openWith(page, "/gri"); await page.keyboard.type(" "); await commandList(page).waitFor({ state: "hidden" }); expect.soft((await readComposer(page)).value, "打了空格").toBe("/gri "); await openWith(page, "/gri"); await moveCaretToStart(page); await page.keyboard.press("Delete"); expect.soft((await readComposer(page)).value, "开头的 / 删掉了").toBe("gri"); await commandList(page).waitFor({ state: "hidden" }); await openWith(page, "/"); await page.keyboard.press("Backspace"); expect.soft((await readComposer(page)).value, "唯一的 / 删掉了").toBe(""); await commandList(page).waitFor({ state: "hidden" }); }); });';
const SAMPLE_NO_POPUP = 'it("验收 4 不弹：样例", async () => { await withPickerBoard({}, async ({ page }) => { await typeInComposer(page, "你好 /gri"); const composer = await readComposer(page); expect.soft(composer.value, "文字打进去了").toBe("你好 /gri"); expect.soft(await commandList(page).count(), "/ 不在开头不弹列表").toBe(0); expect.soft(composer.expanded, "发话框没有标成展开").not.toBe("true"); await openWith(page, "/gri"); }); });';
const SAMPLE = `${SAMPLE_CLOSE}\n${SAMPLE_NO_POPUP}`;
const DELETE_ASSERT = 'expect.soft((await readComposer(page)).value, "开头的 / 删掉了").toBe("gri");';

it("[AC-2][AC-4] 守卫自检：挡住删断言、按平台跳过、放宽、跳过、重试、固定等待、裸单平台按键，放行跨平台改法与终端控制键", () => {
  expect(checkSelectTest(SAMPLE)).toEqual([]);
  const allowed = {
    poll: SAMPLE.replace(DELETE_ASSERT, 'await expect.poll(async () => (await readComposer(page)).value, { message: "开头的 / 删掉了", timeout: 3_000 }).toBe("gri");'),
    platformKey: SAMPLE.replace("await moveCaretToStart(page);", 'await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home");'),
  };
  expect(Object.entries(allowed).filter(([, src]) => checkSelectTest(src).length > 0).map(([name]) => name)).toEqual([]);
  const mutants: Readonly<Record<string, string>> = {
    removed: SAMPLE.replace(DELETE_ASSERT, ""),
    ifPlatform: SAMPLE.replace(DELETE_ASSERT, `if (process.platform !== "darwin") { ${DELETE_ASSERT} }`),
    andPlatform: SAMPLE.replace(DELETE_ASSERT, `process.platform === "linux" && ${DELETE_ASSERT}`),
    loosened: SAMPLE.replace('.toBe("gri")', '.toBe(process.platform === "darwin" ? "/gri" : "gri")'),
    negationDropped: SAMPLE.replace('.not.toBe("true")', '.toBe("true")'),
    earlyReturn: SAMPLE.replace('async ({ page }) => { await openWith', 'async ({ page }) => { if (process.platform === "darwin") return; await openWith'),
    skipIf: SAMPLE.replace('it("验收 4 关掉', 'it.skipIf(process.platform === "darwin")("验收 4 关掉'),
    todo: SAMPLE.replace('it("验收 4 不弹', 'it.todo("验收 4 不弹'),
    retry: SAMPLE.replace('"hidden" }); }); });\nit(', '"hidden" }); }); }, { retry: 2 });\nit('),
    fixedWait: SAMPLE.replace("await moveCaretToStart(page);", "await moveCaretToStart(page); await page.waitForTimeout(300);"),
    hiddenWaitDropped: SAMPLE.replace('await commandList(page).waitFor({ state: "hidden" }); await openWith(page, "/");', 'await openWith(page, "/");'),
  };
  expect(Object.entries(mutants).filter(([, src]) => src === SAMPLE || checkSelectTest(src).length === 0).map(([name]) => name)).toEqual([]);

  const keys = (file: string, code: string): readonly string[] => scanBareKeys(file, code).map((h) => h.key);
  expect(keys("a.e2e.test.ts", 'await page.keyboard.press("Home"); await box.press(`End`); await page.press("#t", "Shift+Home"); const START = "PageUp"; await page.keyboard.press(START);')).toEqual(["Home", "End", "Shift+Home", "PageUp"]);
  expect(keys("a-test-fixture.ts", 'await page.keyboard.down("Control+a"); await page.keyboard.press("Control+v"); await page.keyboard.press("Alt+ArrowLeft"); await page.keyboard.press("Control+KeyZ");')).toEqual(["Control+a", "Control+v", "Alt+ArrowLeft", "Control+KeyZ"]);
  expect(keys("a.e2e.test.ts", 'await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home"); await page.keyboard.press("ControlOrMeta+V"); await page.keyboard.press("ArrowLeft"); await page.keyboard.press("Delete"); await ta.evaluate((el) => { el.setSelectionRange(0, 0); }); await page.keyboard.type("Home"); await box.pressSequentially("End"); // press("Home")\n')).toEqual([]);
  expect(keys("board-live-terminal.e2e.test.ts", 'await page.keyboard.press("Control+c"); await page.keyboard.press("Control+z");')).toEqual([]);
  expect(checkVitestConfig('export default defineConfig({ test: { retry: 0, projects: [{ test: { name: "e2e", testTimeout: 20_000 } }] } });')).toEqual([]);
  expect(checkVitestConfig('export default defineConfig({ test: { retry: 0, projects: [{ test: { name: "e2e", testTimeout: 60_000, retry: 2 } }] } });')).toHaveLength(3);
});
