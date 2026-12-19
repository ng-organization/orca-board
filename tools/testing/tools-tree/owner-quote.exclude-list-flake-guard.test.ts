// #881 偶发超时的守卫：只静态读 tools/guard/owner-quote/owner-quote.exclude-list.acceptance.e2e.test.ts 的源码，不跑它、不起子进程。
// 原因：单次 `owner-quote.ts check` 本身正常（进程里干活几毫秒，墙钟几乎全花在起 Node、载模块上），
// 慢在「清单不存在时」那一条把六句 checkAll（6 次）、#320 正例（6 次）、负例（10 次）共 22 次子进程串在一条 20 秒限时的测试里。
//   AC-1：任何一条测试最多跑一批——六句、全部正例、全部负例三批里至多一批（经顶层帮手函数间接跑的也算）；
//   AC-2：拆开后原有断言都还在：清单不存在时六句都查得到；每条正例 check 退出码 1；每条负例退出码 0；
//   AC-3：不放宽时限、不开重跑、不跳过不单跑。
// 正例、负例两批认两种写法：`for (const s of POSITIVES)` 循环后 `expect(...).toEqual(POSITIVES.map(() => 1))`，
// 或 `it.each(POSITIVES)` / `it.for(POSITIVES)` 每条断言 `exitCode` `.toBe(1)`；负例同理（0）。
// 找括号前先把字符串、模板文字和注释抹成空格（不认正则字面量，那份文件里没有）。
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const SOURCE = readFileSync(new URL("../../guard/owner-quote/owner-quote.exclude-list.acceptance.e2e.test.ts", import.meta.url), "utf8");

interface MaskState {
  mode: "code" | "template";
  depth: number;
  readonly exprDepths: number[];
}

function blankRange(out: string[], from: number, to: number): void {
  for (let k = from; k < to && k < out.length; k += 1) {
    if (out[k] !== "\n") out[k] = " ";
  }
}

function skipPast(src: string, from: number, needle: string, keep: number): number {
  const at = src.indexOf(needle, from);
  return at === -1 ? src.length : at + keep;
}

function endOfQuoted(src: string, i: number): number {
  const quote = src.charAt(i);
  let j = i + 1;
  while (j < src.length && src.charAt(j) !== quote && src.charAt(j) !== "\n") j += src.charAt(j) === "\\" ? 2 : 1;
  return j;
}

function stepTemplate(src: string, out: string[], i: number, s: MaskState): number {
  const c = src.charAt(i);
  if (c === "\\") {
    blankRange(out, i, i + 2);
    return i + 2;
  }
  if (c === "`") {
    s.mode = "code";
    return i + 1;
  }
  if (c === "$" && src.charAt(i + 1) === "{") {
    s.exprDepths.push(s.depth);
    s.depth += 1;
    s.mode = "code";
    return i + 2;
  }
  blankRange(out, i, i + 1);
  return i + 1;
}

function stepCode(src: string, out: string[], i: number, s: MaskState): number {
  const c = src.charAt(i);
  const two = src.slice(i, i + 2);
  if (two === "//" || two === "/*") {
    const stop = two === "//" ? skipPast(src, i, "\n", 0) : skipPast(src, i + 2, "*/", 2);
    blankRange(out, i, stop);
    return stop;
  }
  if (c === '"' || c === "'") {
    const end = endOfQuoted(src, i);
    blankRange(out, i + 1, end);
    return end + 1;
  }
  if (c === "`") s.mode = "template";
  if (c === "{") s.depth += 1;
  if (c === "}") {
    s.depth -= 1;
    if (s.exprDepths.at(-1) === s.depth) {
      s.exprDepths.pop();
      s.mode = "template";
    }
  }
  return i + 1;
}

/** 把字符串、模板文字和注释抹成空格（换行、引号留着，位置不变）；模板里的 ${…} 照旧算代码。 */
function maskNonCode(src: string): string {
  const out = src.split("");
  const s: MaskState = { mode: "code", depth: 0, exprDepths: [] };
  for (let i = 0; i < src.length; ) i = s.mode === "code" ? stepCode(src, out, i, s) : stepTemplate(src, out, i, s);
  return out.join("");
}

const OPEN = "([{";
const CLOSE = ")]}";

interface Source {
  readonly src: string;
  readonly masked: string;
}

function lineOf(src: string, pos: number): number {
  return src.slice(0, pos).split("\n").length;
}

/** masked 里 open 处是开括号，返回跟它配对的闭括号位置。 */
function matchBracket(s: Source, open: number): number {
  if (open < 0 || !OPEN.includes(s.masked.charAt(open))) throw new Error(`第 ${String(lineOf(s.src, Math.max(open, 0)))} 行附近找不到开括号`);
  let depth = 0;
  for (let i = open; i < s.masked.length; i += 1) {
    const c = s.masked.charAt(i);
    if (OPEN.includes(c)) depth += 1;
    if (CLOSE.includes(c)) depth -= 1;
    if (depth === 0) return i;
  }
  throw new Error(`第 ${String(lineOf(s.src, open))} 行起的括号没配上`);
}

interface Span {
  readonly start: number;
  readonly end: number;
}

/** 一次调用括号里的各个参数（按顶层逗号切，去掉末尾空参数）。 */
function splitArgs(s: Source, open: number, close: number): Span[] {
  const spans: Span[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open + 1; i < close; i += 1) {
    const c = s.masked.charAt(i);
    if (OPEN.includes(c)) depth += 1;
    if (CLOSE.includes(c)) depth -= 1;
    if (c === "," && depth === 0) {
      spans.push({ start, end: i });
      start = i + 1;
    }
  }
  spans.push({ start, end: close });
  return spans.filter((sp) => s.masked.slice(sp.start, sp.end).trim().length > 0);
}

interface Call {
  readonly line: number;
  readonly title: string;
  /** it.each(X) / it.for(X) 里的 X（抹过字符串的代码）；不是这种写法为 null。 */
  readonly eachArg: string | null;
  readonly argCount: number;
  /** 整个调用，抹过字符串和注释。 */
  readonly code: string;
  /** 整个调用的原文。 */
  readonly text: string;
}

function findCalls(s: Source, callee: RegExp): Call[] {
  const calls: Call[] = [];
  for (const m of s.masked.matchAll(callee)) {
    let open = m.index + m[0].length - 1;
    let eachArg: string | null = null;
    if (/\.\s*(?:each|for)\b/u.test(m[0])) {
      const eachClose = matchBracket(s, open);
      eachArg = s.masked.slice(open + 1, eachClose).trim();
      open = s.masked.indexOf("(", eachClose + 1);
    }
    const close = matchBracket(s, open);
    const args = splitArgs(s, open, close);
    const first = args[0];
    const title = first === undefined ? "" : s.src.slice(first.start, first.end).trim().replace(/^["'`]|["'`]$/gu, "");
    calls.push({ line: lineOf(s.src, m.index), title, eachArg, argCount: args.length, code: s.masked.slice(m.index, close + 1), text: s.src.slice(m.index, close + 1) });
  }
  return calls;
}

const TEST_CALL_RE = /(?<![\w$.])(?:it|test)(?:\s*\.\s*[A-Za-z]+)*\s*\(/gu;
const HOOK_CALL_RE = /(?<![\w$.])(?:beforeEach|afterEach|beforeAll|afterAll)\s*\(/gu;
const DECL_RE = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)/gmu;
const NEXT_TOP_LEVEL_RE = /\n(?=[^\s})\]])/gu;

/** 顶层声明的名字 → 它那一段代码（从声明那行到下一条顶格写的语句之前）。 */
function topLevelDecls(s: Source): Map<string, string> {
  const decls = new Map<string, string>();
  for (const m of s.masked.matchAll(DECL_RE)) {
    const name = m[1] ?? m[2] ?? "";
    NEXT_TOP_LEVEL_RE.lastIndex = m.index + 1;
    const next = NEXT_TOP_LEVEL_RE.exec(s.masked);
    decls.set(name, s.masked.slice(m.index, next === null ? s.masked.length : next.index));
  }
  return decls;
}

const BATCHES = [
  ["六句 checkAll", /\bcheckAll\s*\(|\bof\s+KEYS\b/u],
  ["正例 POSITIVES", /\bPOSITIVES\b/u],
  ["负例 NEGATIVES", /\bNEGATIVES\b/u],
] as const;

type Batch = (typeof BATCHES)[number][0];

/** 一段代码跑了哪几批子进程（顺着调用的顶层帮手函数往下找）。 */
function batchesOf(code: string, decls: ReadonlyMap<string, string>, seen: Set<string>): Set<Batch> {
  const found = new Set<Batch>(BATCHES.filter(([, re]) => re.test(code)).map(([batch]) => batch));
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/gu)) {
    const name = m[1] ?? "";
    const body = decls.get(name);
    if (body === undefined || seen.has(name)) continue;
    seen.add(name);
    for (const batch of batchesOf(body, decls, seen)) found.add(batch);
  }
  return found;
}

/** 原来那一条的前提：清单不存在、不带别的参数。 */
function withoutExcludeList(c: Call): boolean {
  return !/\bwriteExcludeList\b|\bargs\s*:/u.test(c.code);
}

function keepsSixQuotes(c: Call): boolean {
  return /\bcheckAll\s*\(/u.test(c.code) && /\.toEqual\(\s*expectHidden\(\s*\)\s*\)/u.test(c.code) && withoutExcludeList(c);
}

const SAMPLE_RULES = {
  positives: { name: "POSITIVES", iterate: /\bof\s+POSITIVES\s*\)/u, subset: /\bPOSITIVES\s*(?:\[|\.\s*(?:slice|filter|splice|find|findLast|at|pop|shift)\b)/u, all: /\bPOSITIVES\s*\.\s*map\(\s*\(\s*\)\s*=>\s*1\s*\)/u, each: /\.(?:toBe|toEqual|toStrictEqual)\(\s*1\s*\)/u },
  negatives: { name: "NEGATIVES", iterate: /\bof\s+NEGATIVES\s*\)/u, subset: /\bNEGATIVES\s*(?:\[|\.\s*(?:slice|filter|splice|find|findLast|at|pop|shift)\b)/u, all: /\bNEGATIVES\s*\.\s*map\(\s*\(\s*\)\s*=>\s*0\s*\)/u, each: /\.(?:toBe|toEqual|toStrictEqual)\(\s*0\s*\)/u },
} as const;

/** 这一条把某一批样例全部原样送进 check，并断言每条的退出码。 */
function keepsSamples(c: Call, rule: (typeof SAMPLE_RULES)[keyof typeof SAMPLE_RULES]): boolean {
  const iteratesAll = c.eachArg === rule.name || rule.iterate.test(c.code);
  const asserts = /\bexitCode\b/u.test(c.code) && (rule.all.test(c.code) || rule.each.test(c.code));
  const runsCheck = /\brunSub\s*\(/u.test(c.code) && /["']check["']/u.test(c.text);
  return iteratesAll && !rule.subset.test(c.code) && asserts && runsCheck && withoutExcludeList(c);
}

const RELAX_RE = /(?<![\w$])(?:it|test|describe)\s*\.\s*(?:skip|only|todo|skipIf|runIf|fails)\b|\bvi\s*\.\s*setConfig\b|\b(?:retry|repeats|timeout|testTimeout|hookTimeout)\b/gu;

function inspect(src: string): {
  readonly packed: readonly { readonly line: number; readonly title: string; readonly batches: readonly Batch[] }[];
  readonly kept: { readonly sixQuotes: boolean; readonly positives: boolean; readonly negatives: boolean };
  readonly relaxed: readonly string[];
} {
  const s: Source = { src, masked: maskNonCode(src) };
  const decls = topLevelDecls(s);
  const tests = findCalls(s, TEST_CALL_RE);
  const extraTestArgs = tests.filter((c) => c.argCount > 2).map((c) => `第 ${String(c.line)} 行的测试多了参数（共 ${String(c.argCount)} 个）`);
  const extraHookArgs = findCalls(s, HOOK_CALL_RE)
    .filter((c) => c.argCount > 1)
    .map((c) => `第 ${String(c.line)} 行的钩子多了参数（共 ${String(c.argCount)} 个）`);
  const relaxWords = [...s.masked.matchAll(RELAX_RE)].map((m) => `第 ${String(lineOf(src, m.index))} 行：${m[0].replace(/\s+/gu, "")}`);
  return {
    packed: tests
      .map((c) => ({ line: c.line, title: c.title, batches: [...batchesOf(c.code, decls, new Set())] }))
      .filter((r) => r.batches.length > 1),
    kept: {
      sixQuotes: tests.some(keepsSixQuotes),
      positives: tests.some((c) => keepsSamples(c, SAMPLE_RULES.positives)),
      negatives: tests.some((c) => keepsSamples(c, SAMPLE_RULES.negatives)),
    },
    relaxed: [...extraTestArgs, ...extraHookArgs, ...relaxWords],
  };
}

it("#881 AC-1：没有一条测试同时跑六句 checkAll、全部正例、全部负例里的两批以上（拆成每条最多一批：6 次 / 6 次 / 10 次）", () => {
  expect(inspect(SOURCE).packed).toEqual([]);
});

it("#881 AC-2：拆开后原有断言都在——清单不存在时六句都查得到、每条正例退出码 1、每条负例退出码 0，各自单独一条", () => {
  expect(inspect(SOURCE).kept).toEqual({ sixQuotes: true, positives: true, negatives: true });
});

it("#881 AC-3：不放宽时限、不开重跑、不跳过不单跑", () => {
  expect(inspect(SOURCE).relaxed).toEqual([]);
});

const SPLIT_LOOP = [
  "const KEYS = [\"a\", \"b\"] as const;",
  "async function checkAll(w: W, opts: O): Promise<R> {",
  "  const out: R = {};",
  "  for (const key of KEYS) out[key] = await checkQuote(w, Q[key], opts);",
  "  return out;",
  "}",
  "it(\"六句（含括号）(\", async () => {",
  "  const w = workspace();",
  "  expect(await checkAll(w, { cacheDir: freshCache(w, `missing-${\"x)\"}`) })).toEqual(expectHidden());",
  "});",
  "it(\"正例\", async () => {",
  "  const w = workspace(); // 注释里的 ) 和 ' 不算",
  "  const opts = { cacheDir: freshCache(w, \"missing-positives\") };",
  "  const verdicts = [];",
  "  for (const s of POSITIVES) verdicts.push((await runSub(w, \"check\", s.text, opts)).exitCode);",
  "  expect(verdicts).toEqual(POSITIVES.map(() => 1));",
  "});",
].join("\n");

const SPLIT_EACH = [
  SPLIT_LOOP,
  "it.each(NEGATIVES)(\"负例 $label\", async (s) => {",
  "  const w = workspace();",
  "  expect((await runSub(w, \"check\", s.text, { cacheDir: freshCache(w, \"n\") })).exitCode).toBe(0);",
  "});",
].join("\n");

function summary(src: string): { readonly packed: number; readonly kept: ReturnType<typeof inspect>["kept"]; readonly relaxed: number } {
  const r = inspect(src);
  return { packed: r.packed.length, kept: r.kept, relaxed: r.relaxed.length };
}

it("#881 守卫自检：拆开的写法（循环、it.each）全过；借帮手函数串起来、只测一部分、放宽时限、跳过、重跑都查得出", () => {
  const viaHelper = `${SPLIT_EACH}\nasync function runAll(w: W, o: O): Promise<void> {\n  for (const s of [...POSITIVES, ...NEGATIVES]) await runSub(w, "check", s.text, o);\n}\nit("串", async () => { await runAll(workspace(), {}); expect(await checkAll(workspace(), {})).toEqual(expectHidden()); });`;
  const subset = SPLIT_EACH.replace("of POSITIVES)", "of POSITIVES.slice(0, 3))").replace("POSITIVES.map(() => 1)", "POSITIVES.slice(0, 3).map(() => 1)");
  const flipped = SPLIT_EACH.replace(".toBe(0)", ".toBe(1)");
  const withList = SPLIT_EACH.replace("const w = workspace(); //", "const w = workspace(); writeExcludeList(w.defaultExcludeFile, []); //");
  const timeoutArg = SPLIT_EACH.replace("POSITIVES.map(() => 1));\n});", "POSITIVES.map(() => 1));\n}, 60_000);");
  const skipped = SPLIT_EACH.replace("it(\"正例\"", "it.skip(\"正例\"");
  const retried = SPLIT_EACH.replace("it(\"正例\", async", "it(\"正例\", { retry: 2 }, async");
  const clean = { sixQuotes: true, positives: true, negatives: true };
  expect({
    good: summary(SPLIT_EACH),
    viaHelper: summary(viaHelper).packed,
    subset: summary(subset).kept.positives,
    flipped: summary(flipped).kept.negatives,
    withList: summary(withList).kept.positives,
    timeoutArg: summary(timeoutArg).relaxed,
    skipped: summary(skipped).relaxed,
    retried: summary(retried).relaxed,
  }).toEqual({
    good: { packed: 0, kept: clean, relaxed: 0 },
    viaHelper: 1,
    subset: false,
    flipped: false,
    withList: false,
    timeoutArg: 1,
    skipped: 1,
    retried: 2,
  });
});
