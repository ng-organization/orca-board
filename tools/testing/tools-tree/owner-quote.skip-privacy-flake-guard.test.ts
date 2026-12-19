// #918 偶发超时的守卫：只静态读 tools/guard/owner-quote/owner-quote.skip-privacy.acceptance.e2e.test.ts 和 vitest.config.ts 的源码，不跑它、不起子进程。
// 原因：那份测试在 beforeAll（默认 10 秒钩子限时）里串着跑 11 次 owner-quote.ts 子进程（3 次 update、8 次 check），
// 每次都冷启动一个 Node；CI 分片忙时 10 秒不够，钩子超时（HookTimeoutError），3 条测试一条都没跑到。
//   AC1：beforeAll / beforeEach / afterAll / afterEach 里只做轻量准备，不起子进程——不直接调 runSub、runRaw、runUpdate、runCheck、
//        spawn、execFile 之类，也不经顶层帮手函数（如 record、runAll）间接调；
//        并且不放宽时限、不开重跑、不跳过不单跑、不用 catch / allSettled 吞错；vitest.config.ts 保持 retry: 0、e2e 限时 20_000、不设 hookTimeout。
//   AC2：原有 3 条测试和关键断言都在，各自单独一条（断言挪进顶层帮手函数也认，测试里调到的帮手一并算进这条测试）：
//        前提——expect({ updates, verdicts, old30, normalShifted }).toEqual(…) 的期望值一个不改；
//        缓存——读缓存目录每个文件，按字节搜原话任意连续 6 个字的 UTF-8、JSON 转义、\uxxxx、\uXXXX、UTF-16LE 五种写法，以及会话号和路径的 UTF-8、UTF-16LE；
//        输出——runs.length 为 11，每次的 stdout、stderr 都搜原话（6 字窗口、\uxxxx、\uXXXX）、会话号和路径，退出码只能是 0 或 1；
//        运行口径——仍用 runSub 真跑 update、check，带 --days 14 / --days 30、--now（含往后拨 2 * DAY_MS）、--exclude-file，stdin 用 probeOf，
//        verdicts 仍看 stdout 里的 "matched":true。
// 找括号前先把注释抹掉，字符串、模板文字和正则的内容抹成空格（位置不变）。
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const TARGET_SOURCE = readFileSync(new URL("../../guard/owner-quote/owner-quote.skip-privacy.acceptance.e2e.test.ts", import.meta.url), "utf8");
const CONFIG = readFileSync(new URL("../../../vitest.config.ts", import.meta.url), "utf8");

const [KIND_CODE, KIND_TEXT, KIND_NOTE] = [0, 1, 2] as const;

/** holes：每个还没合上的模板 ${ 打开时的花括号深度。 */
interface Scanner { readonly src: string; readonly kind: Uint8Array; depth: number; readonly holes: number[] }

function paint(sc: Scanner, from: number, to: number, kind: number): number {
  sc.kind.fill(kind, from, Math.min(to, sc.src.length));
  return Math.min(to, sc.src.length);
}

/** 从开头的引号或斜杠 at 起找收尾的同一个字符（跳过转义；正则里跳过 [...]），返回它的位置；到行尾没找到就返回行尾。 */
function closingOf(src: string, at: number): number {
  const mark = src.charAt(at);
  let inClass = false;
  let j = at + 1;
  while (j < src.length && src.charAt(j) !== "\n") {
    const c = src.charAt(j);
    if (c === "\\") j += 1;
    else if (mark === "/" && (c === "[" || c === "]")) inClass = c === "[";
    else if (c === mark && !inClass) return j;
    j += 1;
  }
  return j;
}

/** 模板文字的文字部分从 from 起：扫到收尾反引号之后，或 ${ 之后（回到代码）。 */
function templateFrom(sc: Scanner, from: number): number {
  let j = from;
  while (j < sc.src.length) {
    const c = sc.src.charAt(j);
    if (c === "`") return paint(sc, from, j, KIND_TEXT) + 1;
    if (c === "$" && sc.src.charAt(j + 1) === "{") {
      sc.holes.push(sc.depth);
      sc.depth += 1;
      return paint(sc, from, j, KIND_TEXT) + 2;
    }
    j += c === "\\" ? 2 : 1;
  }
  return paint(sc, from, j, KIND_TEXT);
}

const REGEX_MAY_FOLLOW = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|in|of|void|yield|await))$/u;

function slashAt(sc: Scanner, i: number): number {
  const next = sc.src.charAt(i + 1);
  if (next === "/" || next === "*") {
    const stop = next === "/" ? sc.src.indexOf("\n", i) : sc.src.indexOf("*/", i + 2) + 2;
    return paint(sc, i, stop < i + 2 ? sc.src.length : stop, KIND_NOTE);
  }
  if (!REGEX_MAY_FOLLOW.test(sc.src.slice(0, i).trimEnd())) return i + 1;
  return paint(sc, i + 1, closingOf(sc.src, i), KIND_TEXT) + 1;
}

function codeAt(sc: Scanner, i: number): number {
  const c = sc.src.charAt(i);
  if (c === "/") return slashAt(sc, i);
  if (c === '"' || c === "'") return paint(sc, i + 1, closingOf(sc.src, i), KIND_TEXT) + 1;
  if (c === "`") return templateFrom(sc, i + 1);
  if (c === "{") sc.depth += 1;
  if (c !== "}") return i + 1;
  sc.depth -= 1;
  if (sc.holes.at(-1) !== sc.depth) return i + 1;
  sc.holes.pop();
  return templateFrom(sc, i + 1);
}

/** live：只抹注释（字符串、正则原样留着）；code：注释、字符串、正则的内容都抹成空格。 */
interface Piece { readonly live: string; readonly code: string }
interface Masked extends Piece { readonly src: string }

function keepKinds(src: string, kind: Uint8Array, upTo: number): string {
  let out = "";
  for (let i = 0; i < src.length; i += 1) out += src.charAt(i) === "\n" || (kind[i] ?? KIND_CODE) <= upTo ? src.charAt(i) : " ";
  return out;
}

function mask(src: string): Masked {
  const sc: Scanner = { src, kind: new Uint8Array(src.length), depth: 0, holes: [] };
  for (let i = 0; i < src.length; ) i = codeAt(sc, i);
  return { src, live: keepKinds(src, sc.kind, KIND_TEXT), code: keepKinds(src, sc.kind, KIND_CODE) };
}

const lineAt = (src: string, pos: number): number => src.slice(0, pos).split("\n").length;

/** 括号深度的变化：开括号 +1，闭括号 -1。 */
const depthStep = (c: string): number => ("([{".includes(c) ? 1 : 0) - (")]}".includes(c) ? 1 : 0);

/** code 里 open 处的开括号配对的闭括号位置。 */
function closeOf(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    depth += depthStep(code.charAt(i));
    if (depth === 0) return i;
  }
  return code.length;
}

/** 括号里按顶层逗号数参数（末尾逗号不算）。 */
function argCount(code: string, open: number, close: number): number {
  const cuts = [open];
  let depth = 0;
  for (let i = open + 1; i < close; i += 1) {
    depth += depthStep(code.charAt(i));
    if (depth === 0 && code.charAt(i) === ",") cuts.push(i);
  }
  return [...cuts, close].slice(1).filter((end, k) => code.slice((cuts[k] ?? open) + 1, end).trim() !== "").length;
}

const HOOK_RE = /(?<![\w$.])(beforeAll|beforeEach|afterAll|afterEach)\s*\(/gu;
const TEST_RE = /(?<![\w$.])(it|test)((?:\s*\.\s*[A-Za-z]+)*)\s*\(/gu;

function callsOf(m: Masked, re: RegExp): { readonly line: number; readonly name: string; readonly args: number; readonly start: number; readonly end: number }[] {
  return [...m.code.matchAll(re)].map((hit) => {
    let open = hit.index + hit[0].length - 1;
    if (/\b(?:each|for)\b/u.test(hit[2] ?? "")) open = m.code.indexOf("(", closeOf(m.code, open) + 1);
    const close = closeOf(m.code, open);
    return { line: lineAt(m.src, hit.index), name: hit[1] ?? "", args: argCount(m.code, open, close), start: hit.index, end: close + 1 };
  });
}

const slice = (m: Piece, start: number, end: number): Piece => ({ live: m.live.slice(start, end), code: m.code.slice(start, end) });

const DECL_HEAD = /^(?:export\s+)?(?:async\s+)?(?:function\s*\*?\s*|const\s+|let\s+|var\s+|class\s+)([A-Za-z_$][\w$]*)/u;

/** 顶层声明名 → 那一段（从声明那行到下一条顶格写的语句之前）。 */
function topDecls(m: Masked): Map<string, Piece> {
  const heads: { readonly name: string | undefined; readonly start: number }[] = [];
  let offset = 0;
  for (const line of m.code.split("\n")) {
    if (/^[^\s)\]}]/u.test(line)) heads.push({ name: DECL_HEAD.exec(line)?.[1], start: offset });
    offset += line.length + 1;
  }
  const decls = new Map<string, Piece>();
  heads.forEach((head, k) => {
    if (head.name !== undefined) decls.set(head.name, slice(m, head.start, heads[k + 1]?.start ?? m.code.length));
  });
  return decls;
}

/** 一段代码连同它用到的顶层声明（顺着往下找）。属性名（a.b 的 b）不算用到，展开写法 ...b 算。 */
function withHelpers(seed: Piece, decls: ReadonlyMap<string, Piece>): Piece {
  const seen = new Set<string>();
  const parts: Piece[] = [];
  const queue: Piece[] = [seed];
  for (let p = queue.shift(); p !== undefined; p = queue.shift()) {
    parts.push(p);
    const names = [...p.code.matchAll(/(?<![\w$])(?<!(?<!\.)\.)[A-Za-z_$][\w$]*/gu)].map((x) => x[0]);
    for (const name of names.filter((n) => decls.has(n) && !seen.has(n))) {
      seen.add(name);
      queue.push(decls.get(name) ?? seed);
    }
  }
  return { live: parts.map((x) => x.live).join("\n"), code: parts.map((x) => x.code).join("\n") };
}

const SPAWN_RE = /(?<![\w$])(?:runSub|runRaw|runUpdate|runCheck|spawn|spawnSync|execFile|execFileSync|execSync|fork|execa)(?![\w$])/gu;

/** AC1：哪些钩子（连同它调到的顶层帮手）起了子进程。 */
function spawningHooks(m: Masked): string[] {
  const decls = topDecls(m);
  return callsOf(m, HOOK_RE).flatMap((hook) => {
    const names = [...new Set([...withHelpers(slice(m, hook.start, hook.end), decls).code.matchAll(SPAWN_RE)].map((x) => x[0]))];
    return names.length === 0 ? [] : [`第 ${String(hook.line)} 行的 ${hook.name} 起子进程：${names.join("、")}`];
  });
}

const RELAX_RE = /(?<![\w$.])(?:it|test|describe|suite)\s*\.\s*(?:skip|only|todo|skipIf|runIf|fails)(?![\w$])|(?<![\w$])(?:retry|repeats|timeout|testTimeout|hookTimeout|setConfig|catch|allSettled)(?![\w$])/gu;

/** AC1：放宽时限、重跑、跳过、单跑、吞错。 */
function relaxations(m: Masked): string[] {
  const extra = [...callsOf(m, TEST_RE).filter((c) => c.args > 2), ...callsOf(m, HOOK_RE).filter((c) => c.args > 1)];
  return [
    ...extra.map((c) => `第 ${String(c.line)} 行的 ${c.name} 多了参数（共 ${String(c.args)} 个）`),
    ...[...m.code.matchAll(RELAX_RE)].map((x) => `第 ${String(lineAt(m.src, x.index))} 行：${x[0].replace(/\s+/gu, "")}`),
  ];
}

/** AC1：vitest.config.ts 保持 retry: 0、e2e 限时 20_000、不设 hookTimeout。 */
function configRelaxed(text: string): string[] {
  const flat = text.replace(/\/\/[^\n]*/gu, "").replace(/\s+/gu, "");
  const e2e = /name:["']e2e["'](?:(?!name:).)*/su.exec(flat)?.[0] ?? "";
  return [
    ...(flat.includes("retry:0,") && (flat.match(/retry:/gu) ?? []).length === 1 ? [] : ["retry 不是只有一处 retry: 0"]),
    ...(e2e.includes("testTimeout:20_000") ? [] : ["e2e 限时不是 20_000"]),
    ...(/hookTimeout|teardownTimeout/u.test(flat) ? ["设了 hookTimeout / teardownTimeout"] : []),
  ];
}

/** 去掉空白；两个词字符之间的空白留一个空格。 */
const squeeze = (text: string): string => text.replace(/\s+/gu, " ").replace(/ (?![\w$])|(?<![\w$]) /gu, "");

const hasToken = (text: string, token: string): boolean => new RegExp(`(?<![\\w$])${token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\w$])`, "u").test(text);

type Rule = readonly [label: string, pattern: RegExp];

const gaps = (rules: readonly Rule[], flat: string): string[] => rules.filter(([, re]) => !re.test(flat)).map(([label]) => label);

const PREMISE_KEYS = ["updates", "verdicts", "old30", "normalShifted"] as const;
const PREMISE_EXPECTED = ["updates:[0,0,0]", "roleClaude:NOT_FOUND", "roleAgy:NOT_FOUND", "old:NOT_FOUND", "excludedSession:NOT_FOUND", "excludedCwd:NOT_FOUND", "normal:FOUND", "old30:1", "normalShifted:1"] as const;

/** 前提：expect({ updates, verdicts, old30, normalShifted }).toEqual(期望) 里期望值缺了哪些。 */
function premiseGaps(t: Piece): string[] {
  for (const hit of t.code.matchAll(/(?<![\w$.])expect\s*\(/gu)) {
    const open = hit.index + hit[0].length - 1;
    const close = closeOf(t.code, open);
    const eq = /^\s*\.\s*(?:toEqual|toStrictEqual)\s*\(/u.exec(t.code.slice(close + 1));
    if (eq === null || !PREMISE_KEYS.every((k) => hasToken(t.code.slice(open, close), k))) continue;
    const eqOpen = close + eq[0].length;
    const expected = squeeze(t.live.slice(eqOpen, closeOf(t.code, eqOpen)));
    return PREMISE_EXPECTED.filter((f) => !hasToken(expected, f));
  }
  return ["expect({ updates, verdicts, old30, normalShifted }).toEqual(…)"];
}

const WINDOWS: Rule = ["原话任意连续 6 个字（quoteWindows）", /\bquoteWindows\(/u];
const LOWER: Rule = ["\\uxxxx（unicodeEscape(…, false)）", /\bunicodeEscape\([\w$.]+,false\)/u];
const UPPER: Rule = ["\\uXXXX（unicodeEscape(…, true)）", /\bunicodeEscape\([\w$.]+,true\)/u];
const LOCATIONS: Rule = ["会话号和路径（locationStrings）", /\blocationStrings\(/u];
const NO_LEAK: Rule = ["没有漏出（expect(…).toEqual([])）", /\.toEqual\(\[\]\)/u];
const LOCATION_NAMES = ["SESSION", "CWD", "EXCLUDED_PREFIX", "excludeFile", "claudeRoot", "agyRoot", "cacheDir"] as const;

const CACHE_RULES: readonly Rule[] = [
  ["列出缓存目录每个文件（listCacheFiles）", /\blistCacheFiles\(/u], ["按字节读（readFileSync）", /\breadFileSync\(/u],
  ["缓存不是空的（toBeGreaterThan(0)）", /\.toBeGreaterThan\(0\)/u], ["按字节搜（.includes）", /\.includes\(/u], WINDOWS, LOCATIONS, NO_LEAK,
  ["会话号和路径按 UTF-8 搜", /Buffer\.from\([\w$]+\.text,["']utf-?8["']\)/u], ["真按 UTF-16LE 编码（Buffer.from(…, \"utf16le\")）", /Buffer\.from\([\w$.]+,["']utf-?16le["']\)/u],
  ["会话号和路径按 UTF-16LE 搜", /\butf16le\([\w$]+\.text\)|Buffer\.from\([\w$]+\.text,["']utf-?16le["']\)/u],
];

/** 缓存里搜原话的五种写法，要用在同一段文字（同一个变量）上。 */
const QUOTE_FORMS: readonly Rule[] = [
  ["原话 UTF-8（Buffer.from(…, \"utf8\")）", /Buffer\.from\(([\w$]+),["']utf-?8["']\)/gu],
  ["原话 JSON 转义（JSON.stringify(…).slice(1, -1)）", /JSON\.stringify\(([\w$]+)\)\.slice\(1,-1\)/gu],
  ["原话 \\uxxxx（unicodeEscape(…, false)）", /\bunicodeEscape\(([\w$]+),false\)/gu],
  ["原话 \\uXXXX（unicodeEscape(…, true)）", /\bunicodeEscape\(([\w$]+),true\)/gu],
  ["原话 UTF-16LE（utf16le(…) 或 Buffer.from(…, \"utf16le\")）", /\butf16le\(([\w$]+)\)|Buffer\.from\(([\w$]+),["']utf-?16le["']\)/gu],
];

function formGaps(flat: string): string[] {
  const users = QUOTE_FORMS.map(([, re]) => new Set([...flat.matchAll(re)].map((x) => x[1] ?? x[2] ?? "")));
  const covers = [...new Set(users.flatMap((u) => [...u]))].map((v) => users.map((u) => u.has(v)));
  const best = covers.sort((a, b) => b.filter((x) => x).length - a.filter((x) => x).length)[0] ?? [];
  return QUOTE_FORMS.flatMap(([label], k) => (best[k] === true ? [] : [label]));
}

const OUTPUT_RULES: readonly Rule[] = [
  ["runs.length 为 11", /expect\(runs\.length\)\.(?:toBe|toEqual|toStrictEqual)\(11\)|expect\(runs\)\.toHaveLength\(11\)/u], WINDOWS, LOWER, UPPER, LOCATIONS, NO_LEAK,
  ["每次的标准输出（.stdout）", /\.stdout(?![\w$])/u], ["每次的标准错误（.stderr）", /\.stderr(?![\w$])/u],
  ["正常退出：exitCode === 0", /exitCode===0(?![\w$])/u], ["正常退出：exitCode === 1", /exitCode===1(?![\w$])/u],
];

const RUN_RULES: readonly Rule[] = [
  ["真跑子进程（runSub）", /\brunSub\(/u], ["跑 update", /["']update["']/u], ["跑 check", /["']check["']/u], ["stdin 用 probeOf", /\bprobeOf\(/u],
  ["--days 14", /["']--days["'],["']14["']/u], ["--days 30", /["']--days["'],["']30["']/u], ["--now", /["']--now["']/u], ["--exclude-file", /["']--exclude-file["']/u],
  ["往后拨 2 天（2 * DAY_MS）", /(?<![\w$.])2\*DAY_MS(?![\w$])/u], ["verdicts 看 stdout 里的 \"matched\":true", /"matched":true/u],
];

function scanGaps(rules: readonly Rule[]): (t: Piece) => string[] {
  return (t) => [...gaps(rules, squeeze(t.live)), ...LOCATION_NAMES.filter((n) => !hasToken(t.code, n)).map((n) => `会话号和路径里的 ${n}`)];
}
const cacheGaps = (t: Piece): string[] => [...scanGaps(CACHE_RULES)(t), ...formGaps(squeeze(t.live))];

/** AC2：前提、缓存、输出三组断言各自落在不同的一条测试里，缺了哪些；运行口径按整份文件看。 */
function kept(m: Masked): Record<"premise" | "cache" | "output" | "runs", readonly string[]> {
  const decls = topDecls(m);
  const tests = callsOf(m, TEST_RE).map((c) => withHelpers(slice(m, c.start, c.end), decls));
  const used = new Set<number>();
  const [premise = [], cache = [], output = []] = [premiseGaps, cacheGaps, scanGaps(OUTPUT_RULES)].map((gapsOf) => {
    const best = tests
      .map((t, k) => ({ k, missing: gapsOf(t) }))
      .filter((r) => !used.has(r.k))
      .sort((a, b) => a.missing.length - b.missing.length)[0];
    if (best === undefined) return ["少了单独的一条测试"];
    used.add(best.k);
    return best.missing;
  });
  return { premise, cache, output, runs: gaps(RUN_RULES, squeeze(m.live)) };
}

const TARGET_MASKED = mask(TARGET_SOURCE);

it("#918 AC1：beforeAll 等钩子里只做轻量准备，不直接也不经顶层帮手起 owner-quote.ts 子进程（runSub、record 之类）", () => {
  expect(spawningHooks(TARGET_MASKED)).toEqual([]);
});

it("#918 AC1：不放宽时限、不开重跑、不跳过不单跑、不吞错；vitest.config.ts 保持 retry: 0、e2e 20_000、不设 hookTimeout", () => {
  expect({ test: relaxations(TARGET_MASKED), config: configRelaxed(CONFIG) }).toEqual({ test: [], config: [] });
});

it("#918 AC2：原有 3 条测试的关键断言都在——前提（updates、verdicts、old30、normalShifted）、缓存五种编码字节扫描、runs.length 为 11 和全部 stdout/stderr 扫描，运行口径不变", () => {
  expect(kept(TARGET_MASKED)).toEqual({ premise: [], cache: [], output: [], runs: [] });
});

// 自检样例：钩子只建工作区、写清单；11 次运行挪进顶层帮手 runAll，经 once 包一层，每条测试先 await ready()。
const GOOD = [
  "const OPEN_RE = /[\"(]/u; // 正则里的引号和括号不算",
  "const runs: Run[] = []; const verdicts: Record<string, Verdict> = {};",
  "beforeAll(() => {",
  "  ws = createRoleWorkspace(); writeExcludeList(excludeFile, [`session ${SESSION.old}`, \"cwd )\"]); // 注释里的 runSub( 不算",
  "});",
  "const record = async (what: string, sub: Sub, stdin: string, args: string[]): Promise<CliRun> => { const run = await runSub(workspace(), sub, stdin, { args }); runs.push({ what, run }); return run; };",
  "async function runAll(): Promise<void> {",
  "  const base = [\"--days\", \"14\", \"--now\", iso(now), \"--exclude-file\", excludeFile]; await record(\"update 冷建\", \"update\", \"\", base);",
  "  for (const [key, quote] of Object.entries(Q)) verdicts[key] = toVerdict(await record(`check ${key}`, \"check\", probeOf(quote), base));",
  "  await record(\"check old\", \"check\", probeOf(Q.old), [\"--days\", \"30\", \"--now\", iso(now + 2 * DAY_MS)]);",
  "}",
  "const toVerdict = (run: CliRun): Verdict => ({ exitCode: run.exitCode, matched: run.stdout.includes('\"matched\":true') });",
  "const ready = once(runAll);",
  "const utf16le = (text: string): Buffer => Buffer.from(text, \"utf16le\");",
  "const quoteNeedles = (quote: string): Buffer[] => quoteWindows(quote).flatMap((piece) => [Buffer.from(piece, \"utf8\"), Buffer.from(JSON.stringify(piece).slice(1, -1), \"utf8\"),",
  "  Buffer.from(unicodeEscape(piece, false), \"utf8\"), Buffer.from(unicodeEscape(piece, true), \"utf8\"), utf16le(piece)]);",
  "const locationStrings = (w: RoleWorkspace): Loc[] => [SESSION.old, CWD.old, EXCLUDED_PREFIX, excludeFile, w.claudeRoot, w.agyRoot, w.cacheDir].map((p) => ({ text: p.replace(/^\\/+/u, \"\") }));",
  "it(\"前提\", async () => {",
  "  await ready(); expect({ updates: codes(\"update\"), verdicts, old30: code(\"old\"), normalShifted: code(\"shifted\") }).toEqual({ updates: [0, 0, 0],",
  "    verdicts: { roleClaude: NOT_FOUND, roleAgy: NOT_FOUND, old: NOT_FOUND, excludedSession: NOT_FOUND, excludedCwd: NOT_FOUND, normal: FOUND }, old30: 1, normalShifted: 1 });",
  "});",
  "it(\"缓存\", async () => {",
  "  await ready(); const files = listCacheFiles(workspace().cacheDir).map((path) => readFileSync(path)); expect(files.reduce((sum, f) => sum + f.length, 0)).toBeGreaterThan(0);",
  "  const needles = [...Object.values(Q).flatMap(quoteNeedles), ...locationStrings(workspace()).flatMap((loc) => [Buffer.from(loc.text, \"utf8\"), utf16le(loc.text)])];",
  "  expect(files.flatMap((f) => needles.filter((n) => f.includes(n)))).toEqual([]);",
  "});",
  "it(\"输出\", async () => {",
  "  await ready(); const needles = [...Object.values(Q).flatMap((q) => [...quoteWindows(q), unicodeEscape(q, false), unicodeEscape(q, true)]), ...locationStrings(workspace()).map((l) => l.text)];",
  "  expect(runs.map(({ run }) => run.exitCode === 0 || run.exitCode === 1)).toEqual(runs.map(() => true)); expect(runs.length).toBe(11);",
  "  expect(runs.flatMap(({ run }) => [run.stdout, run.stderr].flatMap((text) => needles.filter((n) => text.includes(n))))).toEqual([]);",
  "});",
].join("\n");

const MINI_CONFIG = 'export default defineConfig({ test: { retry: 0, projects: [{ test: { name: "unit", include: ["**/*.{ts,tsx}"], testTimeout: 3_000 } },\n  { test: { name: "e2e", testTimeout: 20_000 } }] } });';

function verdictOf(src: string): { readonly spawn: number; readonly gaps: number; readonly relaxed: number } {
  const m = mask(src);
  return { spawn: spawningHooks(m).length, gaps: Object.values(kept(m)).flat().length, relaxed: relaxations(m).length };
}

it("#918 守卫自检：钩子只准备文件、运行和断言挪进帮手的写法全过；把 runSub 塞回钩子、删关键断言、放宽时限、重跑、跳过、吞错、改 vitest 配置都查得出", () => {
  const swap = (from: string, to: string): string => GOOD.replace(from, to);
  expect({
    good: verdictOf(GOOD),
    inHook: verdictOf(swap("  ws = createRoleWorkspace();", "  ws = createRoleWorkspace(); await runSub(ws, \"update\", \"\", {});")).spawn,
    viaHelper: verdictOf(swap("  ws = createRoleWorkspace();", "  ws = createRoleWorkspace(); void ready();")).spawn,
    dropOld30: verdictOf(swap(" old30: 1,", "")).gaps,
    flipNormal: verdictOf(swap("normal: FOUND", "normal: NOT_FOUND")).gaps,
    dropUtf16le: verdictOf(swap(", utf16le(piece)]", "]")).gaps,
    fakeUtf16le: verdictOf(swap("\"utf16le\"", "\"latin1\"")).gaps,
    dropRuns11: verdictOf(swap(" expect(runs.length).toBe(11);", "")).gaps,
    dropStderr: verdictOf(swap("[run.stdout, run.stderr]", "[run.stdout]")).gaps,
    hookTimeout: verdictOf(swap("不算\n});", "不算\n}, 30_000);")).relaxed,
    testTimeout: verdictOf(swap(".toEqual([]);\n});", ".toEqual([]);\n}, 60_000);")).relaxed,
    retried: verdictOf(swap("it(\"前提\", async", "it(\"前提\", { retry: 2 }, async")).relaxed,
    skipped: verdictOf(swap("it(\"缓存\"", "it.skip(\"缓存\"")).relaxed,
    swallowed: verdictOf(swap("  await ready();", "  await ready().catch(() => undefined);")).relaxed,
    config: configRelaxed(MINI_CONFIG).length,
    configRetry: configRelaxed(MINI_CONFIG.replace("retry: 0", "retry: 2")).length,
    configHook: configRelaxed(MINI_CONFIG.replace("retry: 0,", "retry: 0, hookTimeout: 30_000,")).length,
    configE2e: configRelaxed(MINI_CONFIG.replace("20_000", "40_000")).length,
  }).toEqual({
    good: { spawn: 0, gaps: 0, relaxed: 0 }, inHook: 1, viaHelper: 1, dropOld30: 1, flipNormal: 1, dropUtf16le: 1, fakeUtf16le: 1, dropRuns11: 1, dropStderr: 1,
    hookTimeout: 1, testTimeout: 1, retried: 2, skipped: 1, swallowed: 1, config: 0, configRetry: 1, configHook: 1, configE2e: 1,
  });
});
