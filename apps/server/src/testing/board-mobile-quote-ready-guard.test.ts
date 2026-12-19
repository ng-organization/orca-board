import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  asList, calleeOf, childrenOf, isFnNode, lineOf, listSourceFiles, numProp, parseProgram, prop, strProp, testCalls, visit, type AstNode,
} from "./board-mobile-quote-ready-ast-test-fixture.ts";

// #835 验收测试（静态，不起子进程）：
// - 守住 vitest e2e 20_000ms 超时与 0 重试；共用 withU19Board 的夹具和调用方里不准用固定等待、放宽时限、重试或跳过；
// - 挡住「打开对话后只等 AI 名字 / 输入框就进回调，回调里没等会话内容就同步 querySelectorAll 查消息」这类竞态：
//   要么 withU19Board 进回调前按条件等到会话内容，要么每个调用方在第一次同步查消息之前自己按条件等到。
// board-mobile-quote.e2e.test.ts 的 3 条验收测试与既有断言见同目录 board-mobile-quote-keep-guard.test.ts；
// 真实看板上的确定性复现见同目录 board-mobile-quote-ready.e2e.test.ts。

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const VITEST_CONFIG_PATH = join(SERVER_SRC_DIR, "../../..", "vitest.config.ts");
const U19_FIXTURE_PATH = join(SERVER_SRC_DIR, "board-u19-test-fixture.ts");
const ENTRY = "withU19Board";
const MAX_WAIT_TIMEOUT_MS = 8_000;
const MAX_DEFAULT_TIMEOUT_MS = 6_000;

// 按条件等待（等到为止）的调用；locator 动作、settleFrames、waitForResponse 这类不算等到了「渲染出来的内容」。
const WAIT_CALLS = new Set(["waitFor", "waitForFunction", "waitForSelector", "poll", "toPass", "toBeVisible", "toBeAttached", "toHaveText", "toContainText", "toHaveCount"]);
const EVAL_CALLS = new Set(["evaluate", "evaluateHandle", "$eval", "$$eval"]);
const FIXED_WAIT_CALLS = new Set(["waitForTimeout", "setTimeout", "setInterval", "sleep", "delay", "waitMs", "pause"]);
// 等待目标是会话内容：消息列表本身、加载中占位、某段消息文字或段落。只等 AI 名字（getByText(xxx_NAME / name)）不算。
const CONTENT_WAIT_RE = /conversation-(?:blocks|loading)|\bgetByText\(|\bgetByRole\(\s*["'`](?:paragraph|article)|querySelector(?:All)?\(\s*\\?["'`](?:p|article|pre)\b|\bU19_(?:AI|HIST)_|\bextraAssistantTexts\b|needle/iu;
const NAME_ONLY_TEXT_RE = /\bgetByText\(\s*(?:[A-Z_]*NAME|name|[\w$.]*\.name)\s*[,)]/gu;
// 同步查会话消息：在页面里直接找消息列表或其中的段落 / 气泡 / 代码块。
const SYNC_LOOKUP_RE = /conversation-blocks|querySelectorAll\(\s*\\?["'`](?:p|article|pre)\b/u;

interface ImportRef { readonly file: string; readonly name: string }
interface Mod { readonly file: string; readonly src: string; readonly body: readonly AstNode[]; readonly fns: ReadonlyMap<string, AstNode>; readonly consts: ReadonlyMap<string, string>; readonly imports: ReadonlyMap<string, ImportRef> }
interface Step { readonly kind: "content-wait" | "lookup"; readonly file: string; readonly line: number; readonly detail: string }
interface Hit { readonly file: string; readonly line: number; readonly detail: string }
interface Walk { readonly read: Read; readonly cache: Map<string, Mod | null>; readonly steps: Step[]; readonly stopAt: string | null; stopped: boolean; readonly stack: string[] }
type Read = (file: string) => string | null;

const diskRead: Read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const fmt = (hits: readonly Hit[]): readonly string[] => hits.map((h) => `${h.file}:${String(h.line)} ${h.detail}`);
const isContentWait = (text: string): boolean => CONTENT_WAIT_RE.test(text.replace(NAME_ONLY_TEXT_RE, ""));

function collectConsts(src: string, roots: readonly AstNode[], out = new Map<string, string>()): Map<string, string> {
  visit(roots, (n) => {
    const id = prop(n, "id");
    const init = prop(n, "init");
    if (n.type === "VariableDeclarator" && id?.type === "Identifier" && init !== null && !isFnNode(init)) out.set(strProp(id, "name"), src.slice(init.start, init.end));
  });
  return out;
}

function topLevelFns(body: readonly AstNode[]): Map<string, AstNode> {
  const fns = new Map<string, AstNode>();
  for (const raw of body) {
    const n = raw.type === "ExportNamedDeclaration" ? (prop(raw, "declaration") ?? raw) : raw;
    if (n.type === "FunctionDeclaration") fns.set(strProp(prop(n, "id"), "name"), n);
    const decls = n.type === "VariableDeclaration" ? asList(n["declarations"]) : [];
    for (const d of decls.filter((x) => isFnNode(prop(x, "init")))) fns.set(strProp(prop(d, "id"), "name"), prop(d, "init") ?? d);
  }
  return fns;
}

function relativeImports(file: string, body: readonly AstNode[]): Map<string, ImportRef> {
  const imports = new Map<string, ImportRef>();
  for (const n of body.filter((x) => x.type === "ImportDeclaration" && strProp(prop(x, "source"), "value").startsWith("."))) {
    const target = resolve(dirname(file), strProp(prop(n, "source"), "value"));
    for (const spec of asList(n["specifiers"]).filter((s) => s.type === "ImportSpecifier")) {
      imports.set(strProp(prop(spec, "local"), "name"), { file: target, name: strProp(prop(spec, "imported"), "name") });
    }
  }
  return imports;
}

function loadMod(file: string, read: Read, cache: Map<string, Mod | null>): Mod | null {
  if (cache.has(file)) return cache.get(file) ?? null;
  const src = read(file);
  const body = src === null ? [] : parseProgram(file, src);
  const mod = src === null ? null : { file, src, body, fns: topLevelFns(body), consts: collectConsts(src, body), imports: relativeImports(file, body) };
  cache.set(file, mod);
  return mod;
}

function resolveFn(mod: Mod, name: string, w: Walk): { readonly mod: Mod; readonly fn: AstNode } | null {
  const local = mod.fns.get(name);
  if (local !== undefined) return { mod, fn: local };
  const imp = mod.imports.get(name);
  const target = imp === undefined ? null : loadMod(imp.file, w.read, w.cache);
  const fn = imp === undefined ? undefined : target?.fns.get(imp.name);
  return target === null || fn === undefined ? null : { mod: target, fn };
}

/** 把一段代码里引用到的局部 / 模块常量的初值也拼进来（两层），用来判断等待目标和页面里查的是什么。 */
function expandText(text: string, consts: readonly ReadonlyMap<string, string>[]): string {
  let [out, frontier] = [text, text];
  for (let depth = 0; depth < 2; depth += 1) {
    frontier = [...new Set(frontier.match(/[A-Za-z_$][\w$]*/gu) ?? [])].flatMap((id) => consts.flatMap((m) => m.get(id) ?? [])).join("\n");
    out += `\n${frontier}`;
  }
  return out;
}

/** 这一处调用算不算一步：按条件等到会话内容 / 同步查会话消息 / 别的等待或求值（不再往里看）/ null（普通调用，继续往里看）。 */
function classifyCall(mod: Mod, n: AstNode, consts: readonly ReadonlyMap<string, string>[]): Step["kind"] | "other" | null {
  const { name, object } = calleeOf(n);
  const text = (node: AstNode): string => expandText(mod.src.slice(node.start, node.end), consts);
  if (WAIT_CALLS.has(name)) return isContentWait(text(n)) ? "content-wait" : "other";
  if (!EVAL_CALLS.has(name)) return null;
  const objText = object === null ? "" : text(object);
  if (/\bgetBy\w+\(|\blocator\(/u.test(objText)) return isContentWait(objText) ? "content-wait" : "other";
  return SYNC_LOOKUP_RE.test(text(n)) ? "lookup" : "other";
}

// 按源码顺序（近似执行顺序）走一遍函数体，跟进同文件和相对导入的辅助函数，记下「按条件等到会话内容」与「同步查会话消息」两类步骤。
function walkFn(w: Walk, mod: Mod, fn: AstNode): void {
  const key = `${mod.file}:${String(fn.start)}`;
  if (w.stack.includes(key) || w.stack.length > 6) return;
  w.stack.push(key);
  const consts = [collectConsts(mod.src, [fn]), mod.consts];
  const go = (n: AstNode): void => {
    if (w.stopped) return;
    if (n.type !== "CallExpression") { childrenOf(n).forEach(go); return; }
    const { name, bare } = calleeOf(n);
    if (bare && name === w.stopAt) { w.stopped = true; return; }
    const kind = classifyCall(mod, n, consts);
    if (kind === "content-wait" || kind === "lookup") w.steps.push({ kind, file: mod.file, line: lineOf(mod.src, n.start), detail: name });
    if (kind !== null) return;
    childrenOf(n).forEach(go);
    const target = bare ? resolveFn(mod, name, w) : null;
    if (target !== null) walkFn(w, target.mod, target.fn);
  };
  const body = prop(fn, "body");
  if (body !== null) go(body);
  w.stack.pop();
}

/** withU19Board 进回调（调用它的第二个参数）之前，有没有按条件等到会话内容。 */
function setupWaitsForContent(fixtureFile: string, read: Read, cache: Map<string, Mod | null>): boolean {
  const mod = loadMod(fixtureFile, read, cache);
  const fn = mod?.fns.get(ENTRY);
  if (mod === null || fn === undefined) return false;
  const runParam = asList(fn["params"])[1];
  const w: Walk = { read, cache, steps: [], stopAt: runParam?.type === "Identifier" ? strProp(runParam, "name") : null, stopped: false, stack: [] };
  walkFn(w, mod, fn);
  return w.steps.some((s) => s.kind === "content-wait");
}

function scanReadyRaces(fixtureFile: string, callerFiles: readonly string[], read: Read): readonly Hit[] {
  const cache = new Map<string, Mod | null>();
  if (setupWaitsForContent(fixtureFile, read, cache)) return [];
  return callerFiles.flatMap((file) => {
    const mod = loadMod(file, read, cache);
    if (mod === null || mod.imports.get(ENTRY)?.file !== fixtureFile) return [];
    const calls: AstNode[] = [];
    visit(mod.body, (n) => { if (n.type === "CallExpression" && calleeOf(n).bare && calleeOf(n).name === ENTRY) calls.push(n); });
    return calls.flatMap((call) => {
      const cb = asList(call["arguments"]).filter((a) => isFnNode(a)).at(-1);
      const w: Walk = { read, cache, steps: [], stopAt: null, stopped: false, stack: [] };
      if (cb !== undefined) walkFn(w, mod, cb);
      const first = w.steps[0];
      if (first?.kind !== "lookup") return [];
      const where = `${relative(SERVER_SRC_DIR, first.file)}:${String(first.line)} ${first.detail}`;
      return [{ file: relative(SERVER_SRC_DIR, file), line: lineOf(mod.src, call.start), detail: `回调里第一次同步查会话消息（${where}）之前没有按条件等到会话内容，withU19Board 进回调前也没等` }];
    });
  });
}

function loosenedCall(n: AstNode): string | null {
  const { name, object } = calleeOf(n);
  const num = numProp(asList(n["arguments"])[0]);
  if (FIXED_WAIT_CALLS.has(name)) return `固定等待 ${name}()`;
  if ((name === "setDefaultTimeout" || name === "setDefaultNavigationTimeout") && (num === null || num > MAX_DEFAULT_TIMEOUT_MS)) return `${name}(${String(num)}) 超过 ${String(MAX_DEFAULT_TIMEOUT_MS)}`;
  if (name === "setConfig" && strProp(object, "name") === "vi") return "vi.setConfig 改测试配置";
  return name === "retry" ? "retry()" : null;
}

function loosenedProperty(n: AstNode): string | null {
  const key = strProp(prop(n, "key"), "name");
  const v = numProp(prop(n, "value"));
  if (key === "retry" || key === "repeats") return `选项 ${key}`;
  const isTimeout = key === "timeout" || key === "testTimeout" || key === "hookTimeout";
  return isTimeout && (v === null || v > MAX_WAIT_TIMEOUT_MS) ? `${key}: ${v === null ? "非数字常量" : String(v)} 超过 ${String(MAX_WAIT_TIMEOUT_MS)}` : null;
}

/** 固定等待、放宽时限、重试 / 跳过。 */
function scanLoosening(file: string, src: string): readonly Hit[] {
  const hits: Hit[] = [];
  const hit = (n: AstNode, detail: string | null): void => { if (detail !== null) hits.push({ file: relative(SERVER_SRC_DIR, file), line: lineOf(src, n.start), detail }); };
  const body = parseProgram(file, src);
  visit(body, (n) => {
    if (n.type === "ImportDeclaration" && /^(?:node:)?timers(?:\/promises)?$/u.test(strProp(prop(n, "source"), "value"))) hit(n, "引入 timers 做固定等待");
    if (n.type === "CallExpression") hit(n, loosenedCall(n));
    if (n.type === "Property") hit(n, loosenedProperty(n));
  });
  for (const t of testCalls(body)) {
    const third = asList(t.node["arguments"])[2];
    if (t.modifiers.some((m) => /^(?:skip|only|todo|fails|skipIf|runIf|concurrent)$/u.test(m))) hit(t.node, `「${t.title}」用了 .${t.modifiers.join(".")}`);
    if (third !== undefined && !isFnNode(third)) hit(t.node, `「${t.title}」第三参数自定义超时`);
  }
  return hits;
}

function checkVitestConfig(src: string): readonly string[] {
  const [retries, e2eBlocks]: [AstNode[], AstNode[]] = [[], []];
  const keyIs = (p: AstNode, key: string): boolean => strProp(prop(p, "key"), "name") === key;
  visit(parseProgram(VITEST_CONFIG_PATH, src), (n) => {
    if (n.type === "Property" && keyIs(n, "retry")) retries.push(n);
    if (n.type === "ObjectExpression" && asList(n["properties"]).some((p) => keyIs(p, "name") && prop(p, "value")?.["value"] === "e2e")) e2eBlocks.push(n);
  });
  const e2e = e2eBlocks.length === 1 ? e2eBlocks[0] : undefined;
  const e2eTimeout = numProp(prop(asList(e2e?.["properties"]).find((p) => keyIs(p, "testTimeout")), "value"));
  return [
    ...(retries.length > 0 && retries.every((r) => numProp(prop(r, "value")) === 0) ? [] : ["vitest.config.ts 的 retry 必须存在且全部为 0"]),
    ...(e2e === undefined ? ["vitest.config.ts 里应恰有一个 name: \"e2e\" 的项目"] : e2eTimeout === 20_000 ? [] : ["vitest.config.ts e2e testTimeout 应为 20_000"]),
  ];
}

function withU19Callers(): readonly string[] {
  return listSourceFiles(SERVER_SRC_DIR).filter((f) => f !== U19_FIXTURE_PATH && /\bwithU19Board\b/u.test(readFileSync(f, "utf8")));
}

it("[AC-2] vitest.config.ts 保持 e2e testTimeout 20_000 与 retry 0", () => {
  expect(checkVitestConfig(readFileSync(VITEST_CONFIG_PATH, "utf8"))).toEqual([]);
});

it("[AC-2] withU19Board 夹具及其全部调用方不加固定 sleep / waitForTimeout、不放宽时限、不开重试或跳过", () => {
  const files = [U19_FIXTURE_PATH, ...withU19Callers().filter((f) => dirname(f) !== import.meta.dirname)];
  expect(files.map((f) => basename(f))).toEqual(expect.arrayContaining(["board-mobile-quote.e2e.test.ts", "board-mobile-quote-bottom.e2e.test.ts"]));
  expect(fmt(files.flatMap((f) => scanLoosening(f, readFileSync(f, "utf8"))))).toEqual([]);
});

it("[AC-2][AC-4] 打开对话后不再只等 AI 名字 / 输入框就同步查消息：withU19Board 进回调前等到会话内容，或每个调用方在第一次同步查消息前等到", () => {
  const callers = withU19Callers();
  expect(callers.map((f) => basename(f))).toEqual(expect.arrayContaining(["board-mobile-quote.e2e.test.ts", "board-mobile-quote-bottom.e2e.test.ts"]));
  expect(fmt(scanReadyRaces(U19_FIXTURE_PATH, callers, diskRead))).toEqual([]);
});

it("[AC-2][AC-4] 守卫自检：挡住只等名字 / 输入框、等网络回包或只等滚动容器就查段落，放行夹具里等内容、调用方先等再查、轮询着查等合理改法", () => {
  const [fx, caller] = [join(SERVER_SRC_DIR, "virtual-u19-test-fixture.ts"), join(SERVER_SRC_DIR, "virtual-caller.e2e.test.ts")];
  const fixture = (wait: string): string => `
    const AGENT_NAME = "u19-claude";
    async function openConversation(page, texts) {
      await page.getByTestId("conversation-view").getByText(AGENT_NAME).first().waitFor({ state: "visible", timeout: 8_000 });
      await page.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });
      ${wait}
    }
    export async function withU19Board(options, run) {
      await withServerAndBrowser("p-", boot, async (server, browser) => {
        const page = await browser.newPage();
        await openConversation(page, options.extraAssistantTexts ?? []);
        await run({ page });
      });
    }`;
  const callerSrc = (pre: string): string => `
    import { withU19Board } from "./virtual-u19-test-fixture.ts";
    async function placeParagraphAt(page, needle) {
      ${pre}
      await page.evaluate(\`(() => { const s = document.querySelector('[data-testid="conversation-scroll"]'); const p = Array.from(s.querySelectorAll("p")).find((x) => x.textContent.includes("\${needle}")); if (!p) throw new Error("missing paragraph"); })()\`);
    }
    it("x", async () => { await withU19Board({}, async ({ page }) => { await isCoarse(page); await placeParagraphAt(page, "Bar check bravo:"); }); });`;
  const scan = (fixtureWait: string, pre: string): number => {
    const files = new Map([[fx, fixture(fixtureWait)], [caller, callerSrc(pre)]]);
    return scanReadyRaces(fx, [caller], (f) => files.get(f) ?? null).length;
  };
  expect(scan("", ""), "旧写法：只等名字和输入框").toBe(1);
  expect(scan('await page.waitForResponse((r) => r.url().includes("/conversation"));', ""), "只等网络回包不算等到渲染").toBe(1);
  expect(scan('await page.getByTestId("conversation-scroll").waitFor({ state: "visible" });', ""), "只等滚动容器（加载中也在）不算").toBe(1);
  expect(scan("", 'await page.getByTestId("composer-textarea").click();'), "调用方只点输入框不算").toBe(1);
  expect(scan('const blocks = page.getByTestId("conversation-blocks");\n      for (const t of texts) await blocks.getByText(t.slice(0, 40)).first().waitFor({ state: "visible" });', ""), "夹具里逐条等 extraAssistantTexts").toBe(0);
  expect(scan('await expect(page.getByTestId("conversation-blocks")).toBeVisible();', ""), "夹具里等消息列表出现").toBe(0);
  expect(scan('await page.getByTestId("conversation-loading").waitFor({ state: "detached" });', ""), "夹具里等加载中占位消失").toBe(0);
  expect(scan("", 'await page.getByTestId("conversation-scroll").getByText(needle).first().waitFor({ state: "visible" });'), "调用方查段落前先等到这一段").toBe(0);
  expect(scan("", 'await page.waitForFunction((n) => Array.from(document.querySelectorAll("p")).some((p) => p.textContent.includes(n)), needle);'), "调用方轮询等段落").toBe(0);
  const loose = scanLoosening(caller, 'it("a", async () => { await page.waitForTimeout(500); await new Promise((r) => setTimeout(r, 300)); await x.waitFor({ timeout: 15_000 }); page.setDefaultTimeout(30_000); }, 60_000); it.skip("b", () => {}); it("c", { retry: 2 }, () => {});');
  expect(loose.map((h) => h.detail.split(" ")[0])).toEqual(["固定等待", "固定等待", "timeout:", "setDefaultTimeout(30000)", "选项", "「a」第三参数自定义超时", "「b」用了"]);
  expect(scanLoosening(caller, 'it("ok", async () => { await x.waitFor({ state: "visible", timeout: 8_000 }); await expect.poll(() => y(), { timeout: 5_000 }).toBe(true); page.setDefaultTimeout(6_000); });')).toEqual([]);
  expect(checkVitestConfig('export default { test: { retry: 0, projects: [{ test: { name: "e2e", testTimeout: 40_000, retry: 2 } }] } };')).toHaveLength(2);
});
