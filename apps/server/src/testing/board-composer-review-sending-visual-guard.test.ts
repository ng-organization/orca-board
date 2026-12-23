import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  asList as nodes, childrenOf, lineOf as lineAt, parseProgram, prop as child, strProp as str, type AstNode,
} from "./board-mobile-quote-ready-ast-test-fixture.ts";

// #836 验收测试（静态，不起子进程）：
// 挡住「交互前后各用一次『固定帧数后单次读 getComputedStyle』的读取，再直接比较颜色」这类过渡竞态。
// 真实看板上的慢过渡复现见同目录 board-composer-review-sending-visual.e2e.test.ts。

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const COLOR_PROPS = new Set(["backgroundColor", "color", "borderColor", "outlineColor", "fill", "stroke", "boxShadow", "opacity"]);
const INTERACTIONS = new Set(["click", "dblclick", "tap", "fill", "press", "pressSequentially", "type", "hover", "check", "uncheck", "setChecked", "selectOption", "dispatchEvent", "dragTo"]);
const POLLING_CALLS = new Set(["poll", "waitForFunction", "toPass"]);
const EQ_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual"]);
const COLOR_WORD_RE = /\b(?:backgroundColor|color|borderColor|outlineColor|boxShadow|opacity)\b/u;
const TRANSITION_AWARE_RE = /\bgetAnimations\b|\b(?:transition|animation)(?:end|cancel|run|start)\b|\.finished\b|\btransition(?:Duration|Property|Delay)?["'`]?\s*[:=,]\s*["'`]?\s*(?:none|0s)\b/u;

interface Fn { readonly file: string; readonly name: string; readonly node: AstNode; readonly text: string; }
interface ImportRef { readonly file: string; readonly name: string; }
interface Mod { readonly file: string; readonly src: string; readonly body: readonly AstNode[]; readonly fns: ReadonlyMap<string, Fn>; readonly imports: ReadonlyMap<string, ImportRef>; }
interface Graph { readonly mods: ReadonlyMap<string, Mod>; resolveCall(mod: Mod, name: string): Fn | null; closure(fn: Fn): readonly Fn[]; }
interface Pair { readonly a: string; readonly b: string; readonly prop: string; readonly pos: number; readonly negated: boolean; }
interface RaceHit { readonly file: string; readonly line: number; readonly detail: string; }
type Read = (file: string) => string | null;

const realRead: Read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const listE2eFiles = (dir: string): readonly string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listE2eFiles(join(dir, e.name)) : e.isFile() && e.name.endsWith(".e2e.test.ts") ? [join(dir, e.name)] : [])).sort();

function walk(n: AstNode, visit: (node: AstNode, ancestors: readonly AstNode[]) => void, anc: AstNode[] = []): void {
  visit(n, anc);
  anc.push(n);
  for (const k of childrenOf(n)) walk(k, visit, anc);
  anc.pop();
}

function collect(n: AstNode, pred: (node: AstNode, ancestors: readonly AstNode[]) => boolean): AstNode[] {
  const out: AstNode[] = [];
  walk(n, (node, anc) => { if (pred(node, anc)) out.push(node); });
  return out;
}

function calleeName(call: AstNode): string {
  const c = child(call, "callee");
  return c?.type === "Identifier" ? str(c, "name") : c?.type === "MemberExpression" ? str(child(c, "property"), "name") : "";
}

function topLevelFns(file: string, src: string, body: readonly AstNode[]): Map<string, Fn> {
  const fns = new Map<string, Fn>();
  const add = (name: string, node: AstNode): void => { if (name !== "") fns.set(name, { file, name, node, text: src.slice(node.start, node.end) }); };
  for (const raw of body) {
    const n = raw.type === "ExportNamedDeclaration" ? (child(raw, "declaration") ?? raw) : raw;
    if (n.type === "FunctionDeclaration") add(str(child(n, "id"), "name"), n);
    for (const d of n.type === "VariableDeclaration" ? nodes(n["declarations"]) : []) {
      const init = child(d, "init");
      if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") add(str(child(d, "id"), "name"), init);
    }
  }
  return fns;
}

// 只跟进测试辅助文件（文件名带 test / fixture / helper）的相对导入。
function helperImports(file: string, body: readonly AstNode[]): Map<string, ImportRef> {
  const imports = new Map<string, ImportRef>();
  for (const imp of body.filter((n) => n.type === "ImportDeclaration")) {
    const source = str(child(imp, "source"), "value");
    const target = resolve(dirname(file), source);
    if (!source.startsWith(".") || !/test|fixture|helper/iu.test(basename(target))) continue;
    for (const spec of nodes(imp["specifiers"]).filter((s) => s.type === "ImportSpecifier")) {
      imports.set(str(child(spec, "local"), "name"), { file: target, name: str(child(spec, "imported"), "name") });
    }
  }
  return imports;
}

function loadGraph(entries: readonly string[], read: Read): Graph {
  const mods = new Map<string, Mod>();
  for (const queue = [...entries]; queue.length > 0; ) {
    const file = queue.shift() ?? "";
    const src = mods.has(file) ? null : read(file);
    if (src === null) continue;
    const body = parseProgram(file, src);
    const imports = helperImports(file, body);
    mods.set(file, { file, src, body, fns: topLevelFns(file, src, body), imports });
    queue.push(...[...imports.values()].map((i) => i.file).filter((f) => !mods.has(f)));
  }
  const resolveCall = (mod: Mod, name: string): Fn | null => {
    const imp = mod.imports.get(name);
    return mod.fns.get(name) ?? (imp === undefined ? null : (mods.get(imp.file)?.fns.get(imp.name) ?? null));
  };
  const calls = new Map<Fn, readonly Fn[]>();
  const calledFns = (fn: Fn): readonly Fn[] => {
    const mod = mods.get(fn.file);
    const cached = calls.get(fn);
    if (cached !== undefined || mod === undefined) return cached ?? [];
    const out = collect(fn.node, (n) => n.type === "CallExpression" && child(n, "callee")?.type === "Identifier").flatMap((c) => resolveCall(mod, calleeName(c)) ?? []);
    calls.set(fn, out);
    return out;
  };
  const closure = (root: Fn): readonly Fn[] => {
    const seen = new Set<Fn>();
    for (const queue = [root]; queue.length > 0; ) {
      const fn = queue.pop();
      if (fn !== undefined && !seen.has(fn)) { seen.add(fn); queue.push(...calledFns(fn)); }
    }
    return [...seen];
  };
  return { mods, resolveCall, closure };
}

function memberProp(n: AstNode | null, accept: (obj: string) => boolean): { readonly obj: string; readonly prop: string } | null {
  if (n?.type !== "MemberExpression" || n["computed"] === true) return null;
  const obj = child(n, "object");
  const name = obj?.type === "Identifier" ? str(obj, "name") : "";
  return name !== "" && accept(name) ? { obj: name, prop: str(child(n, "property"), "name") } : null;
}

function comparedSides(n: AstNode): { readonly l: AstNode | null; readonly r: AstNode | null; readonly negated: boolean } | null {
  if (n.type === "BinaryExpression" && /^[!=]==?$/u.test(str(n, "operator"))) return { l: child(n, "left"), r: child(n, "right"), negated: str(n, "operator").startsWith("!") };
  if (n.type !== "CallExpression" || !EQ_MATCHERS.has(calleeName(n))) return null;
  let obj = child(child(n, "callee"), "object");
  const negated = obj?.type === "MemberExpression" && str(child(obj, "property"), "name") === "not";
  if (negated) obj = child(obj, "object");
  if (obj?.type !== "CallExpression" || calleeName(obj) !== "expect") return null;
  return { l: nodes(obj["arguments"])[0] ?? null, r: nodes(n["arguments"])[0] ?? null, negated };
}

// 找出「a.prop 与 b.prop」形式的相等/不等比较（含 expect(a.prop).not.toBe(b.prop)）；skipPolling 时跳过轮询回调里的比较。
function comparedPairs(root: AstNode, accept: (obj: string) => boolean, skipPolling: boolean): readonly Pair[] {
  const out: Pair[] = [];
  walk(root, (n, anc) => {
    if (skipPolling && anc.some((x) => x.type === "CallExpression" && POLLING_CALLS.has(calleeName(x)))) return;
    const sides = comparedSides(n);
    const [l, r] = sides === null ? [null, null] : [memberProp(sides.l, accept), memberProp(sides.r, accept)];
    if (sides !== null && l !== null && r !== null && l.obj !== r.obj && l.prop === r.prop) out.push({ a: l.obj, b: r.obj, prop: l.prop, pos: n.start, negated: sides.negated });
  });
  return out;
}

interface UnitFacts { readonly reads: ReadonlyMap<string, { readonly pos: number; readonly reader: string }>; readonly interactions: readonly number[]; readonly settles: readonly number[]; }

function unitFacts(graph: Graph, mod: Mod, unit: AstNode, isReader: (fn: Fn) => boolean, isAware: (fn: Fn) => boolean): UnitFacts {
  const reads = new Map<string, { pos: number; reader: string }>();
  const [interactions, settles]: [number[], number[]] = [[], []];
  walk(unit, (n) => {
    const callee = n.type === "CallExpression" ? child(n, "callee") : null;
    if (callee?.type === "MemberExpression" && INTERACTIONS.has(calleeName(n))) interactions.push(n.start);
    const settled = callee?.type === "Identifier" ? graph.resolveCall(mod, calleeName(n)) : null;
    if (settled !== null && isAware(settled)) settles.push(n.start);
    const init = n.type === "VariableDeclarator" ? child(n, "init") : null;
    const call = init?.type === "AwaitExpression" ? child(init, "argument") : null;
    const fn = call?.type === "CallExpression" && child(call, "callee")?.type === "Identifier" ? graph.resolveCall(mod, calleeName(call)) : null;
    const id = child(n, "id");
    if (fn !== null && isReader(fn) && id?.type === "Identifier") reads.set(str(id, "name"), { pos: n.start, reader: fn.name });
  });
  return { reads, interactions, settles };
}

function raceHits(mod: Mod, unit: AstNode, facts: UnitFacts, label: string): readonly RaceHit[] {
  const { reads, interactions, settles } = facts;
  const unsettled = (pos: number): boolean => {
    const last = Math.max(-1, ...interactions.filter((p) => p < pos));
    return last >= 0 && !settles.some((p) => p > last && p < pos);
  };
  return comparedPairs(unit, (obj) => reads.has(obj), true).flatMap(({ a, b, prop, pos }) => {
    const [pa, pb] = [reads.get(a)?.pos ?? 0, reads.get(b)?.pos ?? 0];
    const between = interactions.some((p) => p > Math.min(pa, pb) && p < Math.max(pa, pb));
    if (!COLOR_PROPS.has(prop) || !between || (!unsettled(pa) && !unsettled(pb))) return [];
    return [{ file: label, line: lineAt(mod.src, pos), detail: `交互前后用 ${reads.get(a)?.reader ?? ""}（固定帧数后单次读 getComputedStyle）得到的 ${a}.${prop} 与 ${b}.${prop} 直接比较` }];
  });
}

function scanTransitionColorRaces(graph: Graph, labelOf: (file: string) => string): readonly RaceHit[] {
  const memo = (re: RegExp): ((fn: Fn) => boolean) => {
    const cache = new Map<Fn, boolean>();
    return (fn) => { const hit = cache.get(fn) ?? graph.closure(fn).some((f) => re.test(f.text)); cache.set(fn, hit); return hit; };
  };
  const [usesRaf, isAware] = [memo(/\brequestAnimationFrame\b/u), memo(TRANSITION_AWARE_RE)];
  // 「固定帧数后单次读颜色」的读取函数：只靠 rAF 等帧、读 getComputedStyle 颜色，且整条调用链都不理会过渡/动画是否结束。
  const isReader = (fn: Fn): boolean => fn.text.includes("getComputedStyle") && COLOR_WORD_RE.test(fn.text) && usesRaf(fn) && !isAware(fn);
  return [...graph.mods.values()].flatMap((mod) => {
    const localReaders = [...mod.fns.keys(), ...mod.imports.keys()].filter((name) => { const f = graph.resolveCall(mod, name); return f !== null && isReader(f); });
    const units = mod.body.filter((u) => localReaders.some((name) => mod.src.slice(u.start, u.end).includes(name)));
    return units.flatMap((unit) => {
      const facts = unitFacts(graph, mod, unit, isReader, isAware);
      return facts.reads.size < 2 ? [] : raceHits(mod, unit, facts, labelOf(mod.file));
    });
  });
}

it("[AC-3][AC-4] apps/server/src 下 e2e 测试及辅助文件不得在交互前后用「固定帧数后单次读 getComputedStyle」的结果直接比较颜色", () => {
  const files = listE2eFiles(SERVER_SRC_DIR);
  expect(files.length).toBeGreaterThan(0);
  const hits = scanTransitionColorRaces(loadGraph(files, realRead), (f) => relative(SERVER_SRC_DIR, f));
  expect(hits, hits.map((h) => `${h.file}:${String(h.line)} ${h.detail}`).join("\n")).toEqual([]);
});

it("[AC-4] 守卫自检：挡住交互前后固定帧数读颜色再比较，放行等过渡/动画结束、读前关过渡、轮询比较、交互后已等过渡落定等改法", () => {
  const frames = 'export async function settleFrames(page) { await page.evaluate("new Promise((d) => requestAnimationFrame(() => requestAnimationFrame(() => d(null))))"); }';
  const naive = `import { settleFrames } from "./f-test-fixture.ts";\nexport async function readVisual(page) { await settleFrames(page); return page.evaluate("(() => { const s = getComputedStyle(document.body); return { backgroundColor: s.backgroundColor, color: s.color }; })()"); }`;
  const awaitAnim = naive.replace("const s = getComputedStyle", "return Promise.all(document.body.getAnimations().map((a) => a.finished)).then(() => { const s = getComputedStyle").replace("color: s.color }; })", "color: s.color }; }); })");
  const scan = (fixture: string, e2e: string): readonly RaceHit[] => {
    const files = new Map([["/v/f-test-fixture.ts", frames], ["/v/r-test-fixture.ts", fixture], ["/v/a.e2e.test.ts", e2e]]);
    return scanTransitionColorRaces(loadGraph(["/v/a.e2e.test.ts"], (f) => files.get(f) ?? null), (f) => basename(f));
  };
  const e2e = (cmp: string, between = ""): string => `import { readVisual, waitSettled } from "./r-test-fixture.ts";\nasync function verify(page) {\n  const ready = await readVisual(page);\n  await page.getByTestId("send").click();\n${between}  const sending = await readVisual(page);\n  ${cmp}\n}`;
  const bad = "expect(sending.backgroundColor !== ready.backgroundColor || sending.color !== ready.color).toBe(true);";
  expect(scan(naive, e2e(bad)).map((h) => `${h.file}:${String(h.line)}`)).toEqual(["a.e2e.test.ts:6", "a.e2e.test.ts:6"]);
  expect(scan(naive, e2e("expect(sending.color).not.toBe(ready.color);"))).toHaveLength(1);
  expect(scan(naive, e2e(bad).replace("click()", 'fill("x")'))).toHaveLength(2);
  expect(scan(awaitAnim, e2e(bad))).toEqual([]);
  expect(scan(naive.replace("const s = getComputedStyle", 'document.body.style.transition = "none"; const s = getComputedStyle'), e2e(bad))).toEqual([]);
  expect(scan(naive, e2e("await expect.poll(async () => { const v = await readVisual(page); return v.color !== ready.color; }).toBe(true);"))).toEqual([]);
  expect(scan(naive, e2e("expect(sending.svgHtml).not.toBe(ready.svgHtml);"))).toEqual([]);
  const settledFixture = `${naive}\nexport async function waitSettled(page) { await page.evaluate("Promise.all(document.body.getAnimations().map((a) => a.finished))"); }`;
  expect(scan(settledFixture, e2e(bad, "  await waitSettled(page);\n"))).toEqual([]);
  expect(scan(settledFixture, e2e(bad, "  await waitSettled(page);\n").replace("  const ready", '  await page.fill("x");\n  const ready'))).toHaveLength(2);
});
