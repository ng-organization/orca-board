import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

// #719 验收测试：守住 board-composer-review 扫宽 e2e 覆盖范围、默认超时与零重试，并挡住高密度逐宽交互扫宽。
const [SERVER_SRC_DIR, MAX_HEAVY_WIDTHS] = [resolve(import.meta.dirname, ".."), 30];
const [REVIEW_E2E_PATH, VITEST_CONFIG_PATH] = [join(SERVER_SRC_DIR, "board-composer-review.e2e.test.ts"), resolve(SERVER_SRC_DIR, "../../..", "vitest.config.ts")];
const TOKEN_RE = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[A-Za-z_$][\w$]*|\d[\d_.]*|<=|>=|\+=|=>|\?\.|\+\+|--|==|!=|\S/guy;
const REGEX_RE = /\/(?:\\.|\[(?:\\.|[^\]\n])*\]|[^/\\\n])+\/[a-z]*/giuy;

interface Tok { readonly k: "str" | "ident" | "num" | "punct"; readonly t: string; readonly pos: number; }
interface ArrInfo { readonly len: number; readonly vals: readonly number[]; }
interface Mod { readonly src: string; readonly toks: readonly Tok[]; readonly arrs: ReadonlyMap<string, ArrInfo>; }
interface Fn { readonly name: string; readonly params: readonly string[]; readonly body: readonly [number, number]; readonly toks: readonly Tok[]; readonly arrs: ReadonlyMap<string, ArrInfo>; vp: boolean; act: boolean; readonly hp: Set<number>; fixed: number; }
interface Hit { readonly file: string; readonly line: number; readonly count: number; readonly detail: string; }

const unq = (s: string): string => (s.length >= 2 ? s.slice(1, -1) : s);
const num = (s: string): number => Number(s.replaceAll("_", ""));
const lineAt = (src: string, pos: number): number => src.slice(0, pos).split("\n").length;
const joinToks = (toks: readonly Tok[], s: number, e: number): string => toks.slice(s, e).map((x) => x.t).join(" ");
const hasFn = (toks: readonly Tok[], s: number, e: number): boolean => toks.slice(s, e).some((x) => x.t === "=>" || x.t === "function");
const canRx = (p: Tok | undefined): boolean => p === undefined || (p.k === "ident" ? /^(?:return|throw|case|in|instanceof|typeof|void|delete|new|of|await|yield|do|else)$/u.test(p.t) : p.k === "punct" && ![")", "]", "++", "--"].includes(p.t));
const kindOf = (t: string): Tok["k"] => (/^["'`]/u.test(t) ? "str" : /^[A-Za-z_$]/u.test(t) ? "ident" : /^\d/u.test(t) ? "num" : "punct");
const listE2eFiles = (dir: string): readonly string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listE2eFiles(join(dir, e.name)) : e.isFile() && e.name.endsWith(".e2e.test.ts") ? [join(dir, e.name)] : [])).sort();

function tokenize(src: string): readonly Tok[] {
  const toks: Tok[] = [];
  for (let i = 0; i < src.length; ) {
    if (src.charAt(i) === "/" && !/^\/[/*]/u.test(src.slice(i, i + 2)) && canRx(toks.at(-1))) {
      REGEX_RE.lastIndex = i;
      const rm = REGEX_RE.exec(src);
      if (rm !== null) { toks.push({ k: "str", t: rm[0], pos: i }); i += rm[0].length; continue; }
    }
    TOKEN_RE.lastIndex = i;
    const m = TOKEN_RE.exec(src);
    if (m === null) break;
    i = TOKEN_RE.lastIndex;
    if (!/^\s|^\/\/|^\/\*/u.test(m[0])) toks.push({ k: kindOf(m[0]), t: m[0], pos: m.index });
  }
  return toks;
}

function matchBr(toks: readonly Tok[], open: number): number {
  const o = toks[open]?.t ?? "";
  const c = o === "(" ? ")" : o === "{" ? "}" : o === "[" ? "]" : "";
  for (let i = open, d = 0; c !== "" && i < toks.length; i += 1) { if (toks[i]?.t === o) d += 1; else if (toks[i]?.t === c && (d -= 1) === 0) return i; }
  return c === "" ? open : toks.length - 1;
}

function splitArgs(toks: readonly Tok[], s: number, e: number): readonly (readonly [number, number])[] {
  const out: (readonly [number, number])[] = [];
  let seg = s;
  for (let i = s, d = 0; i < e; i += 1) {
    const t = toks[i]?.t ?? "";
    if (t === "(" || t === "{" || t === "[") d += 1; else if (t === ")" || t === "}" || t === "]") d -= 1; else if (t === "," && d === 0) { if (i > seg) out.push([seg, i]); seg = i + 1; }
  }
  return e > seg ? [...out, [seg, e]] : out;
}

function evalIdentArr(toks: readonly Tok[], s: number, e: number, known: ReadonlyMap<string, ArrInfo>): ArrInfo | null {
  const base = known.get(toks[s]?.t ?? "");
  if (base === undefined || s + 1 === e) return base ?? null;
  const m = toks[s + 1]?.t === "." ? (toks[s + 2]?.t ?? "") : "";
  if (m === "map") return base;
  if (m !== "slice" || toks[s + 3]?.t !== "(") return null;
  const args = splitArgs(toks, s + 4, matchBr(toks, s + 3));
  const at = (i: number, fb: number): number => { const tok = args[i] !== undefined ? toks[args[i][0]] : undefined; return tok?.k === "num" ? num(tok.t) : fb; };
  const [lo, hi] = [Math.max(0, at(0, 0)), Math.min(base.len, at(1, base.len))];
  return { len: Math.max(0, hi - lo), vals: base.vals.slice(lo, hi) };
}

function evalGenArr(expr: string): ArrInfo | null {
  const lm = /\b(?:Array\s*\(\s*(\d[\d_]*)|length\s*:\s*(\d[\d_]*))/u.exec(expr);
  if (lm === null) return null;
  const [len, sm] = [num(lm[1] ?? lm[2] ?? "0"), /(\d[\d_]*)\s*\+\s*(?:[A-Za-z_$][\w$]*\s*\*\s*(\d[\d_]*)|(\d[\d_]*)\s*\*\s*[A-Za-z_$][\w$]*)/u.exec(expr)];
  return { len, vals: sm !== null ? [...Array(len).keys()].map((k) => num(sm[1] ?? "0") + k * num(sm[2] ?? sm[3] ?? "0")) : [] };
}

function evalArr(toks: readonly Tok[], s: number, e: number, known: ReadonlyMap<string, ArrInfo>): ArrInfo | null {
  const first = toks[s];
  if (first === undefined) return null;
  if (first.k === "ident") return evalIdentArr(toks, s, e, known);
  const gen = evalGenArr(joinToks(toks, s, e));
  if (gen !== null || first.t !== "[") return gen;
  let len = 0;
  const vals: number[] = [];
  for (const [is, ie] of splitArgs(toks, s + 1, matchBr(toks, s))) {
    const sp = toks[is]?.t === "." && toks[is + 1]?.t === "." && toks[is + 2]?.t === "." ? evalArr(toks, is + 3, ie, known) : null;
    if (sp !== null) { len += sp.len; vals.push(...sp.vals); continue; }
    len += 1;
    if (ie === is + 1 && toks[is]?.k === "num") vals.push(num(toks[is].t));
  }
  return { len, vals };
}

function declEnd(toks: readonly Tok[], s: number): number {
  for (let i = s, d = 0; i < toks.length; i += 1) {
    const t = toks[i]?.t ?? "";
    if (t === "(" || t === "{" || t === "[") d += 1; else if (t === ")" || t === "}" || t === "]") { if (d === 0) return i; d -= 1; } else if (t === ";" && d === 0) return i;
  }
  return toks.length;
}

function collectArrays(toks: readonly Tok[]): Map<string, ArrInfo> {
  const known = new Map<string, ArrInfo>();
  for (let i = 0; i + 2 < toks.length; i += 1) {
    if ((toks[i]?.t !== "const" && toks[i]?.t !== "let") || toks[i + 1]?.k !== "ident") continue;
    let eq = i + 2;
    while (eq < toks.length && !["=", ";", "of", "in"].includes(toks[eq]?.t ?? "")) eq += 1;
    const info = toks[eq]?.t === "=" ? evalArr(toks, eq + 1, declEnd(toks, eq + 1), known) : null;
    if (info !== null) known.set(toks[i + 1]?.t ?? "", info);
  }
  return known;
}

function collectFns(toks: readonly Tok[], arrs: ReadonlyMap<string, ArrInfo>): Fn[] {
  const make = (name: string, openP: number): readonly Fn[] => {
    const closeP = matchBr(toks, openP);
    let br = closeP + 1;
    while (br < toks.length && toks[br]?.t !== "{" && toks[br]?.t !== ";") br += 1;
    if (toks[br]?.t !== "{") return [];
    const params = splitArgs(toks, openP + 1, closeP).flatMap(([a]) => (toks[a]?.k === "ident" ? [toks[a].t] : []));
    return [{ name, params, body: [br + 1, matchBr(toks, br)], toks, arrs, vp: false, act: false, hp: new Set(), fixed: 0 }];
  };
  return toks.flatMap((tok, i) => {
    const name = toks[i + 1]?.k === "ident" ? toks[i + 1]?.t : undefined;
    if (name === undefined) return [];
    if (tok.t === "function" && toks[i + 2]?.t === "(") return make(name, i + 2);
    const p = tok.t === "const" && toks[i + 2]?.t === "=" ? (toks[i + 3]?.t === "async" ? i + 4 : i + 3) : -1;
    return p > 0 && toks[p]?.t === "(" && toks[matchBr(toks, p) + 1]?.t === "=>" ? make(name, p) : [];
  });
}

function loadGraph(entry: string): ReadonlyMap<string, Mod> {
  const map = new Map<string, Mod>();
  for (const q = [entry]; q.length > 0; ) {
    const file = q.shift();
    if (file === undefined || map.has(file)) continue;
    const src = readFileSync(file, "utf8");
    const toks = tokenize(src);
    map.set(file, { src, toks, arrs: collectArrays(toks) });
    for (const m of joinToks(toks, 0, toks.length).matchAll(/\bfrom ["'](\.[^"']+\.ts)["']/gu)) {
      const tgt = resolve(dirname(file), m[1] ?? "");
      if (!/^(?:\.\.|index\.ts|(?:adapters|service|api)\/)/u.test(relative(SERVER_SRC_DIR, tgt)) && existsSync(tgt) && !map.has(tgt)) q.push(tgt);
    }
  }
  return map;
}

function rangeActs(toks: readonly Tok[], s: number, e: number, byName: ReadonlyMap<string, Fn>): { readonly vp: boolean; readonly act: boolean } {
  let [vp, act] = [false, false];
  for (let i = s; i < e; i += 1) {
    if (toks[i]?.k !== "ident" || toks[i + 1]?.t !== "(") continue;
    const [cur, mem] = [toks[i]?.t ?? "", toks[i - 1]?.t === "." || toks[i - 1]?.t === "?."];
    const fn = mem ? undefined : byName.get(cur);
    vp = vp || (mem && cur === "setViewportSize") || (fn?.vp ?? false);
    act = act || (mem && /^(?:click|dblclick|tap|press)$/u.test(cur)) || (fn?.act ?? false);
  }
  return { vp, act };
}

function parseNumFor(header: string): ArrInfo | null {
  const m = /=\s*(\d[\d_]*)\s*;[^;]*?(<|<=)\s*(\d[\d_]*)\s*;[^)]*?\+=\s*(\d[\d_]*)/u.exec(header);
  if (m === null) return null;
  const [lo, op, hi, step] = [num(m[1] ?? "0"), m[2] ?? "<", num(m[3] ?? "0"), num(m[4] ?? "1")];
  const vals: number[] = [];
  for (let v = lo; step > 0 && (op === "<=" ? v <= hi : v < hi); v += step) vals.push(v);
  return vals.length > 0 ? { len: vals.length, vals } : null;
}

function loopTarget(toks: readonly Tok[], openP: number, closeP: number, arrs: ReadonlyMap<string, ArrInfo>): { readonly param: string | null; readonly count: number } {
  const nf = parseNumFor(joinToks(toks, openP + 1, closeP));
  if (nf !== null) return { param: null, count: nf.len };
  const slice = toks.slice(openP + 1, closeP);
  const ofIdx = slice.findIndex((x) => x.t === "of");
  if (ofIdx >= 0) {
    const ev = evalArr(toks, openP + 2 + ofIdx, closeP, arrs);
    return ev !== null ? { param: null, count: ev.len } : { param: closeP === openP + 3 + ofIdx && toks[openP + 2 + ofIdx]?.k === "ident" ? (toks[openP + 2 + ofIdx]?.t ?? null) : null, count: 0 };
  }
  const lenIdx = slice.findIndex((x, k) => x.t === "." && slice[k + 1]?.t === "length");
  const prev = lenIdx > 0 ? slice[lenIdx - 1] : undefined;
  const hit = prev?.k === "ident" ? arrs.get(prev.t) : undefined;
  return hit !== undefined ? { param: null, count: hit.len } : { param: prev?.k === "ident" ? prev.t : null, count: 0 };
}

function analyzeLoops(toks: readonly Tok[], s: number, e: number, arrs: ReadonlyMap<string, ArrInfo>, byName: ReadonlyMap<string, Fn>, params: readonly string[]): { readonly fixed: number; readonly hp: readonly number[] } {
  let fixed = 0;
  const hp: number[] = [];
  for (let i = s; i + 1 < e; i += 1) {
    if (toks[i]?.t !== "for" || toks[i + 1]?.t !== "(") continue;
    const closeP = matchBr(toks, i + 1);
    const a = toks[closeP + 1]?.t === "{" ? rangeActs(toks, closeP + 2, matchBr(toks, closeP + 1), byName) : { vp: false, act: false };
    if (!a.vp || !a.act) continue;
    const tgt = loopTarget(toks, i + 1, closeP, arrs);
    fixed += tgt.count;
    if (tgt.param !== null && params.includes(tgt.param)) hp.push(params.indexOf(tgt.param));
  }
  return { fixed, hp };
}

function analyzeCalls(toks: readonly Tok[], s: number, e: number, arrs: ReadonlyMap<string, ArrInfo>, byName: ReadonlyMap<string, Fn>, params: readonly string[]): { readonly count: number; readonly passed: readonly number[] } {
  let count = 0;
  const passed: number[] = [];
  const checkArg = (arg: readonly [number, number] | undefined): void => {
    if (arg === undefined) return;
    const ev = evalArr(toks, arg[0], arg[1], arrs);
    if (ev !== null) { count += ev.len; return; }
    const tok = arg[1] === arg[0] + 1 ? toks[arg[0]] : undefined;
    if (tok?.k === "ident" && params.includes(tok.t)) passed.push(params.indexOf(tok.t));
  };
  for (let i = s; i + 1 < e; i += 1) {
    const callee = toks[i]?.k === "ident" && toks[i + 1]?.t === "(" && toks[i - 1]?.t !== "." && toks[i - 1]?.t !== "?." ? byName.get(toks[i]?.t ?? "") : undefined;
    if (callee === undefined) continue;
    count += callee.fixed;
    for (const k of callee.hp) checkArg(splitArgs(toks, i + 2, matchBr(toks, i + 1))[k]);
  }
  return { count, passed };
}

function parseTestCall(toks: readonly Tok[], i: number): { readonly kind: "test" | "hook" | "cfg"; readonly open: number; readonly close: number } | null {
  const cur = toks[i];
  if (cur?.k !== "ident" || toks[i - 1]?.t === "." || toks[i - 1]?.t === "?.") return null;
  if (cur.t === "vi" && toks[i + 1]?.t === "." && toks[i + 2]?.t === "setConfig" && toks[i + 3]?.t === "(") return { kind: "cfg", open: i + 3, close: matchBr(toks, i + 3) };
  if (/^(?:beforeAll|afterAll|beforeEach|afterEach)$/u.test(cur.t) && toks[i + 1]?.t === "(") return { kind: "hook", open: i + 1, close: matchBr(toks, i + 1) };
  if (!/^(?:it|test|describe)$/u.test(cur.t)) return null;
  let pos = i + 1;
  while (toks[pos]?.t === "." && /^(?:each|for|concurrent|sequential|skip|only|todo|fails)$/u.test(toks[pos + 1]?.t ?? "")) pos = toks[pos + 2]?.t === "(" ? matchBr(toks, pos + 2) + 1 : pos + 2;
  return toks[pos]?.t === "(" ? { kind: "test", open: pos, close: matchBr(toks, pos) } : null;
}

function scanHeavySweeps(label: string, mods: ReadonlyMap<string, Mod>, entryKey: string): readonly Hit[] {
  const all = [...mods.values()].flatMap((m) => collectFns(m.toks, m.arrs));
  const byName = new Map<string, Fn>(all.map((f) => [f.name, f]));
  for (let p = 0; p < 6; p += 1) for (const f of all) { const a = rangeActs(f.toks, f.body[0], f.body[1], byName); f.vp = f.vp || a.vp; f.act = f.act || a.act; }
  const direct = new Map(all.map((f) => { const r = analyzeLoops(f.toks, f.body[0], f.body[1], f.arrs, byName, f.params); for (const k of r.hp) f.hp.add(k); return [f, r.fixed] as const; }));
  for (let p = 0; p < 6; p += 1) for (const f of all) { const r = analyzeCalls(f.toks, f.body[0], f.body[1], f.arrs, byName, f.params); f.fixed = (direct.get(f) ?? 0) + r.count; for (const k of r.passed) f.hp.add(k); }
  const entry = mods.get(entryKey);
  if (entry === undefined) return [];
  return entry.toks.flatMap((tok, i) => {
    const call = parseTestCall(entry.toks, i);
    const args = call?.kind === "test" && tok.t !== "describe" ? splitArgs(entry.toks, call.open + 1, call.close) : [];
    const body = args.find(([s, e]) => hasFn(entry.toks, s, e));
    const count = body !== undefined ? analyzeLoops(entry.toks, body[0], body[1], entry.arrs, byName, []).fixed + analyzeCalls(entry.toks, body[0], body[1], entry.arrs, byName, []).count : 0;
    if (count < MAX_HEAVY_WIDTHS) return [];
    const t0 = args[0] !== undefined ? entry.toks[args[0][0]] : undefined;
    return [{ file: label, line: lineAt(entry.src, tok.pos), count, detail: t0?.k === "str" ? unq(t0.t).slice(0, 44) : "(anonymous)" }];
  });
}

function scanTimeoutRetry(file: string, src: string): readonly Hit[] {
  const toks = tokenize(src);
  const badKey = (open: number, close: number): string | null => {
    for (let i = open + 1, d = 0; i < close; i += 1) {
      const t = toks[i]?.t ?? "";
      if (t === "{" || t === "(" || t === "[") d += 1; else if (t === "}" || t === ")" || t === "]") d -= 1; else if (d === 0 && /^(?:timeout|testTimeout|hookTimeout|retry)$/u.test(t) && toks[i + 1]?.t === ":") return t;
    }
    return null;
  };
  return toks.flatMap((tok, i) => {
    const call = parseTestCall(toks, i);
    if (call === null) return [];
    const [args, line] = [splitArgs(toks, call.open + 1, call.close), lineAt(src, tok.pos)];
    if (call.kind === "hook") return args.length >= 2 ? [{ file, line, count: 1, detail: `${tok.t} 自定义超时` }] : [];
    const optHits = args.flatMap(([s]) => { const k = toks[s]?.t === "{" ? badKey(s, matchBr(toks, s)) : null; return k !== null ? [{ file, line, count: 1, detail: `选项对象含 ${k}` }] : []; });
    const third = args[2];
    return call.kind === "test" && third !== undefined && toks[third[0]]?.t !== "{" && !hasFn(toks, third[0], third[1]) ? [...optHits, { file, line, count: 1, detail: `第三参数自定义超时 ${toks[third[0]]?.t ?? ""}` }] : optHits;
  });
}

function checkVitestConfig(src: string): readonly string[] {
  const toks = tokenize(src);
  const rootRetry = /\bretry : (\d[\d_]*)/u.exec(joinToks(toks, 0, toks.length));
  let open = toks.findIndex((x, i) => x.t === "name" && toks[i + 1]?.t === ":" && toks[i + 2]?.k === "str" && unq(toks[i + 2]?.t ?? "") === "e2e");
  for (let d = 0; open >= 0; open -= 1) { if (toks[open]?.t === "}") d += 1; else if (toks[open]?.t === "{" && d === 0) break; else if (toks[open]?.t === "{") d -= 1; }
  const block = open >= 0 ? joinToks(toks, open + 1, matchBr(toks, open)) : "";
  const [e2eTimeout, e2eRetry] = [/\btestTimeout : (\d[\d_]*)/u.exec(block), /\bretry : (\d[\d_]*)/u.exec(block)];
  return [...(rootRetry !== null && num(rootRetry[1] ?? "-1") === 0 ? [] : ["vitest.config.ts 顶层 retry 应为 0"]), ...(e2eTimeout !== null && num(e2eTimeout[1] ?? "-1") === 20_000 ? [] : ["vitest.config.ts e2e testTimeout 应为 20_000"]), ...(e2eRetry === null || num(e2eRetry[1] ?? "-1") === 0 ? [] : ["vitest.config.ts e2e retry 应为 0"])];
}

function checkReviewCoverage(): readonly string[] {
  const mods = loadGraph(REVIEW_E2E_PATH);
  const entry = mods.get(REVIEW_E2E_PATH);
  if (entry === undefined) return ["缺少 board-composer-review.e2e.test.ts"];
  const [entryCode, allCode] = [joinToks(entry.toks, 0, entry.toks.length), [...mods.values()].map((m) => joinToks(m.toks, 0, m.toks.length)).join("\n")];
  const hasCart = /["']zh-CN["'][\s\S]*["']en["']|["']en["'][\s\S]*["']zh-CN["']/u.test(entryCode) && /["']t_long["'][\s\S]*["']t_short["']|["']t_short["'][\s\S]*["']t_long["']/u.test(entryCode);
  const issues = ([["zh-CN", "t_long"], ["zh-CN", "t_short"], ["en", "t_long"], ["en", "t_short"]] as const).filter(([loc, ag]) => !new RegExp(`["']${loc}["'][^;]{0,160}["']${ag}["']|["']${ag}["'][^;]{0,160}["']${loc}["']`, "u").test(entryCode) && !(/\b(?:for|each)\b/u.test(entryCode) && hasCart)).map(([loc, ag]) => `缺少扫宽场景 (${loc}, ${ag})`);
  const ws = [...new Set([...mods.values()].flatMap((m) => [...[...m.arrs.values()].flatMap((a) => a.vals), ...m.toks.flatMap((x, i) => (x.t === "for" && m.toks[i + 1]?.t === "(" ? (parseNumFor(joinToks(m.toks, i + 2, matchBr(m.toks, i + 1)))?.vals ?? []) : []))]).filter((v) => v >= 200 && v <= 2000))];
  const inR = (lo: number, hi: number): boolean => ws.some((w) => w >= lo && w <= hi);
  const sweepCode = [...mods.entries()].map(([f, m]) => joinToks(tokenize(f === REVIEW_E2E_PATH ? m.src.replace(/async function verifyStopConfirmEscAndHint[\s\S]*?^\}/mu, "") : m.src), 0, m.toks.length)).join("\n");
  const checks: readonly (readonly [boolean, string])[] = [
    [allCode.includes("t_long") && allCode.includes("t_short") && allCode.includes("ai") && allCode.includes("labels"), "缺少长名带标签或短名 ai 终端定义"],
    [ws.includes(320) && ws.includes(1600) && ws.includes(360) && ws.includes(390) && inR(750, 767) && inR(768, 780) && inR(1010, 1023) && inR(1024, 1040), "扫宽未完整覆盖 320–1600px 边界、360/390px 及 768/1024px 断点两侧"],
    [sweepCode.includes("stop-confirm-dialog") && /\. left\b[\s\S]*\. right\b[\s\S]*\. top\b[\s\S]*\. bottom\b/u.test(sweepCode) && sweepCode.includes("stop-confirm-button") && sweepCode.includes("stop-cancel-button"), "缺少弹窗及确认/取消两键在视口与弹窗内的几何检查"],
    [sweepCode.includes("conversation-view") && /Math \. abs \(/u.test(sweepCode), "缺少页头高度差 ≤1px 检查"],
    [sweepCode.includes("stop-agent-button") && /\. click \(/u.test(sweepCode) && /\. press \( ["']Escape["'] \)/u.test(sweepCode), "缺少点击叫停打开与 Escape 关闭交互"],
  ];
  return [...issues, ...checks.filter(([ok]) => !ok).map(([, msg]) => msg)];
}

it("[AC-1] board-composer-review.e2e.test.ts 保留 4 组扫宽场景、320–1600px 关键范围、3 项核心几何检查及点击/Escape 交互", () => { expect(checkReviewCoverage()).toEqual([]); });
it("[AC-2] vitest.config.ts 保持 e2e 20_000ms 超时与 0 重试，且 e2e 测试不传入自定义超时或 retry", () => {
  expect(checkVitestConfig(readFileSync(VITEST_CONFIG_PATH, "utf8"))).toEqual([]);
  const files = listE2eFiles(SERVER_SRC_DIR);
  expect(files.length).toBeGreaterThan(0);
  expect(files.flatMap((p) => scanTimeoutRetry(relative(SERVER_SRC_DIR, p), readFileSync(p, "utf8")))).toEqual([]);
});
it("[AC-3] apps/server/src 下全部 e2e 测试及辅助文件不得在单条测试里对 ≥30 个宽度逐次执行 setViewportSize + 点击/按键开关交互", () => {
  const files = listE2eFiles(SERVER_SRC_DIR);
  expect(files.length).toBeGreaterThan(0);
  const hits = files.flatMap((p) => scanHeavySweeps(relative(SERVER_SRC_DIR, p), loadGraph(p), p));
  expect(hits, hits.map((h) => `${h.file}:${String(h.line)} 单条测试累计 ${String(h.count)} 宽逐宽执行 setViewportSize + 开关交互：${h.detail}`).join("\n")).toEqual([]);
});
it("[AC-2][AC-3] 守卫自检：挡住高密度逐宽交互与超时/重试覆盖，同时放行开窗后批量测宽、缩减断点、分测试拆分等合理改法", () => {
  const mk = (e: string, h = ""): ReadonlyMap<string, Mod> => new Map([["e", { src: e, toks: tokenize(e), arrs: collectArrays(tokenize(e)) }], ...(h === "" ? [] : [["h", { src: h, toks: tokenize(h), arrs: collectArrays(tokenize(h)) }] as const])]);
  const [badH, badCross] = ['export async function sweep(page, widths) { for (const w of widths) { await page.setViewportSize({ width: w, height: 844 }); await page.getByTestId("stop").click(); await page.keyboard.press("Escape"); } }', 'const W = [...Array(129).keys()].map((i) => 320 + i * 10); it("bad", async () => { await sweep(page, W); });'];
  expect(scanHeavySweeps("bad.e2e.test.ts", mk(badCross, badH), "e").map((h) => h.count)).toEqual([129]);
  expect(scanHeavySweeps("bad-for.e2e.test.ts", mk('it("b", async () => { for (let w = 320; w <= 1600; w += 10) { await page.setViewportSize({ width: w, height: 844 }); await stopBtn.click(); await page.keyboard.press("Escape"); } });'), "e").map((h) => h.count)).toEqual([129]);
  expect(scanHeavySweeps("good-batch.e2e.test.ts", mk(badCross, 'export async function sweep(page, widths) { for (const w of widths) { await page.setViewportSize({ width: w, height: 844 }); await readBefore(page); } await stopBtn.click(); for (const w of widths) { await page.setViewportSize({ width: w, height: 844 }); await readAfter(page); } await page.keyboard.press("Escape"); }'), "e")).toEqual([]);
  expect(scanHeavySweeps("good-reduced.e2e.test.ts", mk('const W = [320, 360, 390, 767, 768, 1023, 1024, 1600]; it("ok", async () => { await sweep(page, W); });', badH), "e")).toEqual([]);
  expect(scanHeavySweeps("good-sliced.e2e.test.ts", mk('const W = [...Array(129).keys()].map((i) => 320 + i * 10); it("p1", async () => { await sweep(page, W.slice(0, 25)); }); it("p2", async () => { await sweep(page, W.slice(25, 50)); });', badH), "e")).toEqual([]);
  expect(scanTimeoutRetry("t.e2e.test.ts", 'it("a", async () => {}, 60_000); it("b", { timeout: 60_000 }, async () => {}); it("c", { retry: 2 }, async () => {});')).toHaveLength(3);
  expect(scanTimeoutRetry("t.e2e.test.ts", 'it("ok", async () => { await expect.poll(() => ok(), { timeout: 2_000 }).toBe(true); });')).toEqual([]);
});
