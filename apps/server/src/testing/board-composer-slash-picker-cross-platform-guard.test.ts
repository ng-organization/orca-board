import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

// #831 验收测试：斜杠选择器验收 4 在 macOS 本机必挂、Linux CI 上是绿的。
// 原因：Playwright 在 macOS 上按 Cocoa 键位把 Home / End / PageUp / PageDown 翻成「滚动文档」命令，
// 不移光标；Linux 上同一个键把光标移到行首 / 行尾。测试里裸写这类单平台编辑按键，就只在一边成立。
// 这里守的是：e2e 及辅助文件不再裸用单平台编辑按键。
const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const SCANNED_FILE_RE = /(?:\.e2e\.test|-test-fixture|\.e2e-helper)\.ts$/u;

type Kind = "str" | "ident" | "num" | "punct";
interface Tok { readonly kind: Kind; readonly text: string; readonly pos: number; }
interface Src { readonly toks: readonly Tok[]; readonly match: readonly number[]; }
interface KeyHit { readonly file: string; readonly line: number; readonly key: string; readonly why: string; }

const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "await", "of", "in", "new", "delete", "void", "throw", "yield", "else", "do"]);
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
  const stack: number[] = [];
  toks.forEach((t, i) => {
    if (isOpen(t)) { stack.push(i); return; }
    if (!isClose(t)) return;
    const open = stack.pop() ?? -1;
    if (open >= 0) { match[open] = i; match[i] = open; }
  });
  return { toks, match };
}

/** 字符串 / 无插值模板字面量的值；其他返回 null。 */
function literalValue(t: Tok | undefined): string | null {
  if (t?.kind !== "str" || t.text.startsWith("/")) return null;
  return t.text.startsWith("`") && t.text.includes("${") ? null : t.text.slice(1, -1);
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

const formatHits = (hits: readonly KeyHit[]): string => hits.map((h) => `${h.file}:${String(h.line)} 裸用 press("${h.key}")：${h.why}`).join("\n");

it("[AC-4] apps/server/src 下全部 e2e 测试及辅助文件不裸用单平台编辑按键（Home / End / PageUp / PageDown、文本框里的 Control+a/c/v 之类）", () => {
  const files = listScannedFiles(SERVER_SRC_DIR);
  expect(files.length).toBeGreaterThan(50);
  const hits = files.flatMap((p) => scanBareKeys(relative(SERVER_SRC_DIR, p), readFileSync(p, "utf8")));
  expect(hits, formatHits(hits)).toEqual([]);
});

it("[AC-4] 守卫自检：挡住裸单平台按键，放行跨平台改法与终端控制键", () => {
  const keys = (file: string, code: string): readonly string[] => scanBareKeys(file, code).map((h) => h.key);
  expect(keys("a.e2e.test.ts", 'await page.keyboard.press("Home"); await box.press(`End`); await page.press("#t", "Shift+Home"); const START = "PageUp"; await page.keyboard.press(START);')).toEqual(["Home", "End", "Shift+Home", "PageUp"]);
  expect(keys("a-test-fixture.ts", 'await page.keyboard.down("Control+a"); await page.keyboard.press("Control+v"); await page.keyboard.press("Alt+ArrowLeft"); await page.keyboard.press("Control+KeyZ");')).toEqual(["Control+a", "Control+v", "Alt+ArrowLeft", "Control+KeyZ"]);
  expect(keys("a.e2e.test.ts", 'await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home"); await page.keyboard.press("ControlOrMeta+V"); await page.keyboard.press("ArrowLeft"); await page.keyboard.press("Delete"); await ta.evaluate((el) => { el.setSelectionRange(0, 0); }); await page.keyboard.type("Home"); await box.pressSequentially("End"); // press("Home")\n')).toEqual([]);
  expect(keys("board-live-terminal.e2e.test.ts", 'await page.keyboard.press("Control+c"); await page.keyboard.press("Control+z");')).toEqual([]);
});
