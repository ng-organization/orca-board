import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const TOKEN_RE = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[A-Za-z_$][\w$]*|\d[\d_.]*|<=|>=|\+=|=>|\?\.|\+\+|--|==|!=|\S/guy;
const REGEX_RE = /\/(?:\\.|\[(?:\\.|[^\]\n])*\]|[^/\\\n])+\/[a-z]*/giuy;
const RX_PREV_IDENTS = /^(?:return|throw|case|in|instanceof|typeof|void|delete|new|of|await|yield|do|else)$/u;
const ACT_METHODS = /^(?:click|dblclick|tap|press)$/u;
const SKIP_DIR_RE = /^(?:\.\.|index\.ts|(?:adapters|service|api)\/)/u;
const TEST_MODIFIERS = /^(?:each|for|concurrent|sequential|skip|only|todo|fails)$/u;

export interface Tok { readonly k: "str" | "ident" | "num" | "punct"; readonly t: string; readonly pos: number; }
export interface ArrInfo { readonly len: number; readonly vals: readonly number[]; }
type CallSite = readonly [name: string, open: number];
interface LoopTarget { readonly param: string | null; readonly count: number; }
interface CallScan { readonly vp0: boolean; readonly act0: boolean; readonly calls: readonly CallSite[]; }
interface LoopSpec extends CallScan { readonly target: LoopTarget; }
export interface FnBase extends CallScan { readonly name: string; readonly params: readonly string[]; readonly body: readonly [number, number]; readonly toks: readonly Tok[]; readonly arrs: ReadonlyMap<string, ArrInfo>; readonly loops: readonly LoopSpec[]; }
interface Fn extends FnBase { vp: boolean; act: boolean; readonly hp: Set<number>; fixed: number; }
export interface Mod { readonly src: string; readonly toks: readonly Tok[]; readonly arrs: ReadonlyMap<string, ArrInfo>; readonly fns: readonly FnBase[]; readonly deps: readonly string[]; }
export interface Hit { readonly file: string; readonly line: number; readonly count: number; readonly detail: string; }

export const unq = (s: string): string => (s.length >= 2 ? s.slice(1, -1) : s);
export const num = (s: string): number => Number(s.replaceAll("_", ""));
export const lineAt = (src: string, pos: number): number => src.slice(0, pos).split("\n").length;
export const joinToks = (toks: readonly Tok[], s: number, e: number): string => toks.slice(s, e).map((x) => x.t).join(" ");
export const hasFn = (toks: readonly Tok[], s: number, e: number): boolean => toks.slice(s, e).some((x) => x.t === "=>" || x.t === "function");

const canRx = (p: Tok | undefined): boolean => p === undefined || (p.k === "ident" ? RX_PREV_IDENTS.test(p.t) : p.k === "punct" && ![")", "]", "++", "--"].includes(p.t));
function kindOf(t: string): Tok["k"] {
  const c = t.charCodeAt(0);
  if (c === 34 || c === 39 || c === 96) return "str";
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 ? "ident" : c >= 48 && c <= 57 ? "num" : "punct";
}
function isSkippedToken(t: string): boolean {
  const c = t.charCodeAt(0);
  return c === 32 || c === 9 || c === 10 || c === 13 || (c === 47 && (t.charCodeAt(1) === 47 || t.charCodeAt(1) === 42)) || /^\s/u.test(t);
}
export const listE2eFiles = (dir: string): readonly string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listE2eFiles(join(dir, e.name)) : e.isFile() && e.name.endsWith(".e2e.test.ts") ? [join(dir, e.name)] : [])).sort();

export function tokenize(src: string): readonly Tok[] {
  const toks: Tok[] = [];
  for (let i = 0; i < src.length; ) {
    const ch = src.charCodeAt(i);
    if (ch === 47 && src.charCodeAt(i + 1) !== 47 && src.charCodeAt(i + 1) !== 42 && canRx(toks.at(-1))) {
      REGEX_RE.lastIndex = i;
      const rm = REGEX_RE.exec(src);
      if (rm !== null) { toks.push({ k: "str", t: rm[0], pos: i }); i += rm[0].length; continue; }
    }
    TOKEN_RE.lastIndex = i;
    const m = TOKEN_RE.exec(src);
    if (m === null) break;
    i = TOKEN_RE.lastIndex;
    if (!isSkippedToken(m[0])) toks.push({ k: kindOf(m[0]), t: m[0], pos: m.index });
  }
  return toks;
}

export function matchBr(toks: readonly Tok[], open: number): number {
  const o = toks[open]?.t ?? "";
  const c = o === "(" ? ")" : o === "{" ? "}" : o === "[" ? "]" : "";
  for (let i = open, d = 0; c !== "" && i < toks.length; i += 1) { if (toks[i]?.t === o) d += 1; else if (toks[i]?.t === c && (d -= 1) === 0) return i; }
  return c === "" ? open : toks.length - 1;
}

export function splitArgs(toks: readonly Tok[], s: number, e: number): readonly (readonly [number, number])[] {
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

export function collectArrays(toks: readonly Tok[]): Map<string, ArrInfo> {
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

function scanCalls(toks: readonly Tok[], s: number, e: number): CallScan {
  let [vp0, act0] = [false, false];
  const calls: CallSite[] = [];
  for (let i = s; i < e; i += 1) {
    if (toks[i]?.k !== "ident" || toks[i + 1]?.t !== "(") continue;
    const [cur, mem] = [toks[i]?.t ?? "", toks[i - 1]?.t === "." || toks[i - 1]?.t === "?."];
    if (mem) { vp0 = vp0 || cur === "setViewportSize"; act0 = act0 || ACT_METHODS.test(cur); } else calls.push([cur, i + 1]);
  }
  return { vp0, act0, calls };
}

export function parseNumFor(header: string): ArrInfo | null {
  const m = /=\s*(\d[\d_]*)\s*;[^;]*?(<|<=)\s*(\d[\d_]*)\s*;[^)]*?\+=\s*(\d[\d_]*)/u.exec(header);
  if (m === null) return null;
  const [lo, op, hi, step] = [num(m[1] ?? "0"), m[2] ?? "<", num(m[3] ?? "0"), num(m[4] ?? "1")];
  const vals: number[] = [];
  for (let v = lo; step > 0 && (op === "<=" ? v <= hi : v < hi); v += step) vals.push(v);
  return vals.length > 0 ? { len: vals.length, vals } : null;
}

function loopTarget(toks: readonly Tok[], openP: number, closeP: number, arrs: ReadonlyMap<string, ArrInfo>): LoopTarget {
  const nf = parseNumFor(joinToks(toks, openP + 1, closeP));
  if (nf !== null) return { param: null, count: nf.len };
  const slice = toks.slice(openP + 1, closeP);
  const ofIdx = slice.findIndex((x) => x.t === "of");
  if (ofIdx >= 0) {
    const ev = evalArr(toks, openP + 2 + ofIdx, closeP, arrs);
    const single = closeP === openP + 3 + ofIdx && toks[openP + 2 + ofIdx]?.k === "ident" ? (toks[openP + 2 + ofIdx]?.t ?? null) : null;
    return ev !== null ? { param: null, count: ev.len } : { param: single, count: 0 };
  }
  const lenIdx = slice.findIndex((x, k) => x.t === "." && slice[k + 1]?.t === "length");
  const prev = lenIdx > 0 ? slice[lenIdx - 1] : undefined;
  const hit = prev?.k === "ident" ? arrs.get(prev.t) : undefined;
  return hit !== undefined ? { param: null, count: hit.len } : { param: prev?.k === "ident" ? prev.t : null, count: 0 };
}

function collectLoops(toks: readonly Tok[], s: number, e: number, arrs: ReadonlyMap<string, ArrInfo>): readonly LoopSpec[] {
  const out: LoopSpec[] = [];
  for (let i = s; i + 1 < e; i += 1) {
    if (toks[i]?.t !== "for" || toks[i + 1]?.t !== "(") continue;
    const closeP = matchBr(toks, i + 1);
    const body = toks[closeP + 1]?.t === "{" ? scanCalls(toks, closeP + 2, matchBr(toks, closeP + 1)) : { vp0: false, act0: false, calls: [] };
    out.push({ ...body, target: loopTarget(toks, i + 1, closeP, arrs) });
  }
  return out;
}

export function collectFns(toks: readonly Tok[], arrs: ReadonlyMap<string, ArrInfo>): readonly FnBase[] {
  const make = (name: string, openP: number): readonly FnBase[] => {
    const closeP = matchBr(toks, openP);
    let br = closeP + 1;
    while (br < toks.length && toks[br]?.t !== "{" && toks[br]?.t !== ";") br += 1;
    if (toks[br]?.t !== "{") return [];
    const body = [br + 1, matchBr(toks, br)] as const;
    const params = splitArgs(toks, openP + 1, closeP).flatMap(([a]) => (toks[a]?.k === "ident" ? [toks[a].t] : []));
    return [{ name, params, body, toks, arrs, ...scanCalls(toks, body[0], body[1]), loops: collectLoops(toks, body[0], body[1], arrs) }];
  };
  return toks.flatMap((tok, i) => {
    const name = toks[i + 1]?.k === "ident" ? toks[i + 1]?.t : undefined;
    if (name === undefined) return [];
    if (tok.t === "function" && toks[i + 2]?.t === "(") return make(name, i + 2);
    const p = tok.t === "const" && toks[i + 2]?.t === "=" ? (toks[i + 3]?.t === "async" ? i + 4 : i + 3) : -1;
    return p > 0 && toks[p]?.t === "(" && toks[matchBr(toks, p) + 1]?.t === "=>" ? make(name, p) : [];
  });
}

function collectDeps(serverSrcDir: string, file: string, toks: readonly Tok[]): readonly string[] {
  const [dir, deps] = [dirname(file), new Array<string>()];
  for (let i = 0; i + 1 < toks.length; i += 1) {
    const next = toks[i + 1];
    if (toks[i]?.t !== "from" || next?.k !== "str" || (next.t[0] !== '"' && next.t[0] !== "'")) continue;
    const spec = unq(next.t);
    const tgt = spec.startsWith(".") && spec.endsWith(".ts") && !/["']/u.test(spec) ? resolve(dir, spec) : "";
    if (tgt !== "" && !SKIP_DIR_RE.test(relative(serverSrcDir, tgt)) && existsSync(tgt)) deps.push(tgt);
  }
  return deps;
}

export function loadGraph(serverSrcDir: string, entry: string, cache?: Map<string, Mod>): ReadonlyMap<string, Mod> {
  const map = new Map<string, Mod>();
  for (const q = [entry]; q.length > 0; ) {
    const file = q.shift();
    if (file === undefined || map.has(file)) continue;
    let mod = cache?.get(file);
    if (mod === undefined) { const src = readFileSync(file, "utf8"); const toks = tokenize(src); const arrs = collectArrays(toks); mod = { src, toks, arrs, fns: collectFns(toks, arrs), deps: collectDeps(serverSrcDir, file, toks) }; cache?.set(file, mod); }
    map.set(file, mod);
    for (const tgt of mod.deps) if (!map.has(tgt)) q.push(tgt);
  }
  return map;
}

export function parseTestCall(toks: readonly Tok[], i: number): { readonly kind: "test" | "hook" | "cfg"; readonly open: number; readonly close: number } | null {
  const cur = toks[i];
  if (cur?.k !== "ident" || toks[i - 1]?.t === "." || toks[i - 1]?.t === "?.") return null;
  if (cur.t === "vi" && toks[i + 1]?.t === "." && toks[i + 2]?.t === "setConfig" && toks[i + 3]?.t === "(") return { kind: "cfg", open: i + 3, close: matchBr(toks, i + 3) };
  if (/^(?:beforeAll|afterAll|beforeEach|afterEach)$/u.test(cur.t) && toks[i + 1]?.t === "(") return { kind: "hook", open: i + 1, close: matchBr(toks, i + 1) };
  if (!/^(?:it|test|describe)$/u.test(cur.t)) return null;
  let pos = i + 1;
  while (toks[pos]?.t === "." && TEST_MODIFIERS.test(toks[pos + 1]?.t ?? "")) pos = toks[pos + 2]?.t === "(" ? matchBr(toks, pos + 2) + 1 : pos + 2;
  return toks[pos]?.t === "(" ? { kind: "test", open: pos, close: matchBr(toks, pos) } : null;
}

function scanHasBoth(scan: CallScan, byName: ReadonlyMap<string, Fn>): boolean {
  let [vp, act] = [scan.vp0, scan.act0];
  for (const [name] of scan.calls) { if (vp && act) return true; const c = byName.get(name); if (c !== undefined) { vp = vp || c.vp; act = act || c.act; } }
  return vp && act;
}
function evalLoops(loops: readonly LoopSpec[], byName: ReadonlyMap<string, Fn>, params: readonly string[]): { readonly fixed: number; readonly hp: readonly number[] } {
  let fixed = 0;
  const hp: number[] = [];
  for (const loop of loops) {
    if (!scanHasBoth(loop, byName)) continue;
    fixed += loop.target.count;
    if (loop.target.param !== null && params.includes(loop.target.param)) hp.push(params.indexOf(loop.target.param));
  }
  return { fixed, hp };
}

function countCalleeArgs(toks: readonly Tok[], open: number, callee: Fn, arrs: ReadonlyMap<string, ArrInfo>, params: readonly string[]): { readonly count: number; readonly passed: readonly number[] } {
  if (callee.hp.size === 0) return { count: callee.fixed, passed: [] };
  let count = callee.fixed;
  const passed: number[] = [];
  const args = splitArgs(toks, open + 1, matchBr(toks, open));
  for (const k of callee.hp) {
    const arg = args[k];
    if (arg === undefined) continue;
    const ev = evalArr(toks, arg[0], arg[1], arrs);
    if (ev !== null) { count += ev.len; continue; }
    const tok = arg[1] === arg[0] + 1 ? toks[arg[0]] : undefined;
    if (tok?.k === "ident" && params.includes(tok.t)) passed.push(params.indexOf(tok.t));
  }
  return { count, passed };
}

function analyzeCalls(toks: readonly Tok[], calls: readonly CallSite[], arrs: ReadonlyMap<string, ArrInfo>, byName: ReadonlyMap<string, Fn>, params: readonly string[]): { readonly count: number; readonly passed: readonly number[] } {
  let count = 0;
  const passed: number[] = [];
  for (const [name, open] of calls) {
    const callee = byName.get(name);
    if (callee === undefined || (callee.hp.size === 0 && callee.fixed === 0)) continue;
    const r = countCalleeArgs(toks, open, callee, arrs, params);
    count += r.count; passed.push(...r.passed);
  }
  return { count, passed };
}

function stepFnActs(f: Fn, byName: ReadonlyMap<string, Fn>): boolean {
  const [vp, act] = [f.vp, f.act];
  for (const [name] of f.calls) { const c = byName.get(name); if (c !== undefined) { f.vp = f.vp || c.vp; f.act = f.act || c.act; } }
  return f.vp !== vp || f.act !== act;
}

function propagateActs(all: readonly Fn[], byName: ReadonlyMap<string, Fn>): void {
  for (let p = 0, changed = true; p < 6 && changed; p += 1) {
    changed = false;
    for (const f of all) if (stepFnActs(f, byName)) changed = true;
  }
}

function propagateCounts(all: readonly Fn[], byName: ReadonlyMap<string, Fn>, direct: ReadonlyMap<Fn, number>): void {
  for (let p = 0, changed = true; p < 6 && changed; p += 1) {
    changed = false;
    for (const f of all) {
      const [r, prevSize] = [analyzeCalls(f.toks, f.calls, f.arrs, byName, f.params), f.hp.size];
      const next = (direct.get(f) ?? 0) + r.count;
      for (const k of r.passed) f.hp.add(k);
      if (next !== f.fixed || f.hp.size !== prevSize) changed = true;
      f.fixed = next;
    }
  }
}

export function scanHeavySweeps(label: string, mods: ReadonlyMap<string, Mod>, entryKey: string, maxHeavyWidths: number): readonly Hit[] {
  const all: Fn[] = [...mods.values()].flatMap((m) => m.fns.map((f) => ({ ...f, vp: f.vp0, act: f.act0, hp: new Set<number>(), fixed: 0 })));
  const byName = new Map<string, Fn>(all.map((f) => [f.name, f]));
  propagateActs(all, byName);
  const direct = new Map(all.map((f) => { const r = evalLoops(f.loops, byName, f.params); for (const k of r.hp) f.hp.add(k); return [f, r.fixed] as const; }));
  propagateCounts(all, byName, direct);
  const entry = mods.get(entryKey);
  if (entry === undefined) return [];
  return entry.toks.flatMap((tok, i) => {
    const call = parseTestCall(entry.toks, i);
    const args = call?.kind === "test" && tok.t !== "describe" ? splitArgs(entry.toks, call.open + 1, call.close) : [];
    const body = args.find(([s, e]) => hasFn(entry.toks, s, e));
    const count = body !== undefined ? evalLoops(collectLoops(entry.toks, body[0], body[1], entry.arrs), byName, []).fixed + analyzeCalls(entry.toks, scanCalls(entry.toks, body[0], body[1]).calls, entry.arrs, byName, []).count : 0;
    if (count < maxHeavyWidths) return [];
    const t0 = args[0] !== undefined ? entry.toks[args[0][0]] : undefined;
    return [{ file: label, line: lineAt(entry.src, tok.pos), count, detail: t0?.k === "str" ? unq(t0.t).slice(0, 44) : "(anonymous)" }];
  });
}
