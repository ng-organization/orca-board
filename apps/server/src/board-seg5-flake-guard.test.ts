import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  asList, calleeOf, isFnNode, lineOf, parseProgram, prop, strProp, testCalls, visit, type AstNode,
} from "./testing/board-mobile-quote-ready-ast-test-fixture.ts";

// #885 验收测试（静态，只读源码，不起服务和浏览器）：board-seg5.e2e.test.ts 偶发 20s 超时。
// - AC-1：生产构建 viteBuild() 只准写在 beforeAll 钩子里，不占单条用例的 20s 预算；
// - AC-2：4 段验证都还在用例体里调用；改前每条 expect 断言、每处 waitFor 等待（按定位写法 + state 认，
//   另加 timeout 等选项不算改）一条不少；新增断言或等待不受限；
// - AC-3：不放宽时限、不重试、不跳过：用例和钩子不传超时或选项，没有 .skip/.only 一类修饰，
//   没有 retry / testTimeout / hookTimeout / vi.setConfig，不用 catch 吞掉失败；vitest e2e 仍 20_000ms、0 重试。

const SERVER_SRC_DIR = import.meta.dirname;
const SEG5_E2E_PATH = join(SERVER_SRC_DIR, "board-seg5.e2e.test.ts");
const VITEST_CONFIG_PATH = resolve(SERVER_SRC_DIR, "../../..", "vitest.config.ts");
const SEGMENTS = [
  "verifyDoubleClickAndXssAndDeviceAuth",
  "verifyWithdrawnQuestionOnSubmit",
  "verifyMobileAskUserAndReadOnlyInConversations",
  "verifyReconnectSyncAndPrivacy",
] as const;
const HOOKS: ReadonlySet<string> = new Set(["beforeAll", "afterAll", "beforeEach", "afterEach"]);
const RELAX_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bretry\b/u, "出现了 retry"],
  [/\b(?:testTimeout|hookTimeout|teardownTimeout)\b/u, "出现了 testTimeout / hookTimeout / teardownTimeout"],
  [/\bvi\.setConfig\b/u, "出现了 vi.setConfig"],
  [/\.(?:skip|only|todo|fails|skipIf|runIf)\b/u, "出现了 .skip / .only / .todo / .fails / .skipIf / .runIf"],
];

// 改前（提交 8ded662b）board-seg5.e2e.test.ts 里的全部 expect 断言，按语句原文认（空白归一）。
const BASELINE_EXPECTS: readonly string[] = [
  "expect(cliAttempt.status).toBe(403);",
  "expect(await dock.getByTestId(\"question-command-text\").textContent()).toBe(SEG5_XSS_COMMAND);",
  "expect(xssTriggered).toBe(false);",
  "expect(await page.getByText(/全部批准|Approve all/iu).count()).toBe(0);",
  "expect(await suggestionBtn.isDisabled()).toBe(true);",
  "expect(waitRes.status).toBe(\"answered\");",
  "expect(answerPostCount).toBe(1);",
  "expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);",
  "expect(await nextBtn.isDisabled()).toBe(true);",
  "expect(await nextBtn.isDisabled()).toBe(false);",
  "expect(await submitBtn.isDisabled()).toBe(true);",
  "expect(await submitBtn.isDisabled()).toBe(false);",
  "expect((await askWait).status).toBe(\"answered\");",
  "expect(await obsDock.getByTestId(\"question-fallback-screen\").textContent()).toBe(\"MANUAL_AGY_PROMPT\\nAllow?\");",
  "expect(await obsDock.getByText(\"这个 AI 不是用 orca run 起的，请回终端答\").count()).toBe(1);",
  "expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);",
  "expect(await page.locator('[data-testid^=\"question-card-\"]').count()).toBe(0);",
  "expect(await page.getByTestId(\"composer-textarea\").count()).toBe(0);",
  "expect(await loginBanner.textContent()).toContain(\"正在等登录\");",
  "expect(await loginBanner.getByRole(\"button\", { name: \"看终端画面\" }).isVisible()).toBe(true);",
  "expect(await loginBanner.getByTestId(\"question-fallback-screen\").count()).toBe(0);",
  "expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);",
  "expect(await page.getByTestId(\"composer-go-questions-button\").count()).toBe(0);",
  "expect(reconnectInfo.afterSeq).not.toBeNull();",
  "expect(Number.parseInt(reconnectInfo.afterSeq ?? \"0\", 10)).toBeGreaterThanOrEqual(1);",
  "expect(reconnectInfo.lastEventId).toBe(reconnectInfo.afterSeq);",
  "expect(afterId.length).toBeGreaterThan(0);",
  "expect(reconnectStreamText).not.toContain('\"kind\":\"snapshot\"');",
  "expect(reconnectStreamText).not.toContain('\"kind\":\"questions_changed\"');",
  "expect(storageDump).not.toContain(\"PRIVATE_DRAFT_TOKEN_90\");",
  "expect(storageDump).not.toContain(\"__seg5Xss\");",
  "expect(storageDump).not.toContain(\"AFTER_RECONNECT\");",
  "expect(page.url()).toBe(`${proxy.baseUrl}/`);",
];

// 同一提交里的全部 waitFor 等待：「定位写法 → state」。
const BASELINE_WAITS: readonly string[] = [
  "dock → visible", "dock → detached", "dock → visible",
  "page.getByTestId(\"questions-feedback-banner\").filter({ hasText: \"已被撤回\" }) → visible",
  "dock → detached", "trigger → visible", "drawer → visible", "askDock → visible", "askDock → detached",
  "obsDock → visible", "loginBanner → visible", "page.getByTestId(\"approval-dock\") → visible",
  "page.getByTestId(`approval-dock-${beforeId}`) → visible",
  "page.getByTestId(\"offline-notice\") → visible", "page.getByTestId(\"offline-notice\") → hidden",
  "page.getByText(\"echo AFTER_RECONNECT\") → visible", "page.getByTestId(`approval-dock-${beforeId}`) → detached",
  "drawer → visible", "page.getByText(\"Allow once\") → visible",
  "page.getByTestId(\"sidebar-project-list\") → visible", "page.getByTestId(\"conversation-view\") → visible",
];

interface Seg5Source { readonly src: string; readonly body: readonly AstNode[] }

const load = (src: string): Seg5Source => ({ src, body: parseProgram(SEG5_E2E_PATH, src) });
const normalize = (s: string): string => s.replace(/\s+/gu, " ").replace(/\s*([.()])\s*/gu, "$1").replace(/,\)/gu, ")").trim();
const textOf = (s: Seg5Source, n: AstNode): string => normalize(s.src.slice(n.start, n.end));
const callbackOf = (call: AstNode): AstNode | null => asList(call["arguments"]).find((a) => isFnNode(a)) ?? null;
const within = (n: AstNode, outer: AstNode | null): boolean => outer !== null && n.start >= outer.start && n.end <= outer.end;

function collect(s: Seg5Source, pick: (n: AstNode) => boolean): readonly AstNode[] {
  const out: AstNode[] = [];
  visit(s.body, (n) => { if (pick(n)) out.push(n); });
  return out;
}

const bareCalls = (s: Seg5Source, names: ReadonlySet<string>): readonly AstNode[] =>
  collect(s, (n) => n.type === "CallExpression" && calleeOf(n).bare && names.has(calleeOf(n).name));
const testBodies = (s: Seg5Source): readonly (AstNode | null)[] => testCalls(s.body).map((t) => callbackOf(t.node));

function missingFrom(have: readonly string[], want: readonly string[]): readonly string[] {
  const left = [...have];
  return want.filter((w) => { const i = left.indexOf(w); if (i >= 0) left.splice(i, 1); return i < 0; });
}

function viteBuildLocalName(s: Seg5Source): string | null {
  const fromVite = s.body.filter((n) => n.type === "ImportDeclaration" && strProp(prop(n, "source"), "value") === "vite");
  const spec = fromVite.flatMap((n) => asList(n["specifiers"])).find((sp) => strProp(prop(sp, "imported"), "name") === "build");
  return spec === undefined ? null : strProp(prop(spec, "local"), "name");
}

/** AC-1：每处 viteBuild() 都写在 beforeAll 回调里，没有一处落在 it(...) 用例体或别的函数里。 */
function checkBuildPlacement(s: Seg5Source): readonly string[] {
  const local = viteBuildLocalName(s);
  if (local === null) return ["没有从 vite 引入 build（生产构建要在 beforeAll 里用它跑）"];
  const builds = bareCalls(s, new Set([local]));
  const bodies = testBodies(s);
  const beforeAlls = bareCalls(s, new Set(["beforeAll"])).map((h) => callbackOf(h));
  const misplaced = builds.flatMap((b) => {
    const where = `第 ${String(lineOf(s.src, b.start))} 行 ${local}()`;
    if (bodies.some((cb) => within(b, cb))) return [`${where} 在 it(...) 用例体里`];
    return beforeAlls.some((cb) => within(b, cb)) ? [] : [`${where} 不在 beforeAll 钩子里`];
  });
  return builds.length === 0 ? [`没有调用 ${local}()`] : misplaced;
}

/** AC-2：4 段验证都在用例体里调用，改前的断言与等待一条不少。 */
function checkCoverageKept(s: Seg5Source): readonly string[] {
  const bodies = testBodies(s);
  const notCalled = SEGMENTS.filter((name) => !bareCalls(s, new Set([name])).some((c) => bodies.some((cb) => within(c, cb))));
  const expects = collect(s, (n) => n.type === "ExpressionStatement").map((n) => textOf(s, n)).filter((t) => t.startsWith("expect("));
  const waits = collect(s, (n) => n.type === "CallExpression" && !calleeOf(n).bare && calleeOf(n).name === "waitFor").map((n) => {
    const target = calleeOf(n).object;
    const state = asList(asList(n["arguments"])[0]?.["properties"]).find((p) => strProp(prop(p, "key"), "name") === "state");
    const value = prop(state, "value")?.["value"];
    return `${target === null ? "" : textOf(s, target)} → ${typeof value === "string" ? value : "?"}`;
  });
  return [
    ...notCalled.map((name) => `用例体里不再调用 ${name}()`),
    ...missingFrom(expects, BASELINE_EXPECTS).map((e) => `少了断言：${e}`),
    ...missingFrom(waits, BASELINE_WAITS).map((w) => `少了等待：${w}`),
  ];
}

/** AC-3：不放宽时限、不重试、不跳过、不吞失败。 */
function checkNoRelaxation(s: Seg5Source): readonly string[] {
  const testShape = testCalls(s.body).flatMap((t) => {
    const args = asList(t.node["arguments"]);
    return [
      ...(t.modifiers.length > 0 ? [`「${t.title}」用了 .${t.modifiers.join(".")}`] : []),
      ...(args.some((a) => a.type === "ObjectExpression") || args.length > 2 ? [`「${t.title}」传了自定义选项或超时`] : []),
    ];
  });
  const hookShape = bareCalls(s, HOOKS).filter((h) => asList(h["arguments"]).length > 1).map((h) => `${calleeOf(h).name} 传了超时`);
  const swallowed = collect(s, (n) => n.type === "CatchClause" || (n.type === "CallExpression" && !calleeOf(n).bare && calleeOf(n).name === "catch"))
    .map((n) => `第 ${String(lineOf(s.src, n.start))} 行用 catch 吞掉失败`);
  const words = RELAX_PATTERNS.filter(([re]) => re.test(s.src)).map(([, why]) => why);
  return [...testShape, ...hookShape, ...swallowed, ...words];
}

const readSeg5 = (): Seg5Source => load(readFileSync(SEG5_E2E_PATH, "utf8"));

it("[AC-1] board-seg5.e2e.test.ts 的生产构建 viteBuild() 移到 beforeAll 钩子里，不在 it(...) 用例体里跑", () => {
  expect(checkBuildPlacement(readSeg5())).toEqual([]);
});

it("[AC-2] 4 段验证都还在用例体里调用，改前的 33 条 expect 断言和 21 处 waitFor 等待一条不少", () => {
  expect(checkCoverageKept(readSeg5())).toEqual([]);
});

it("[AC-3] 不放宽时限、不重试、不跳过：用例和钩子不传超时，没有 retry / .skip / .only，不用 catch 吞失败；e2e 仍 20_000ms、0 重试", () => {
  expect(checkNoRelaxation(readSeg5())).toEqual([]);
  const config = readFileSync(VITEST_CONFIG_PATH, "utf8");
  expect(config, "vitest 仍 retry: 0").toMatch(/\bretry:\s*0\b/u);
  expect(config, "e2e 项目仍是 20_000ms").toMatch(/name:\s*"e2e",\s*include:\s*\[[^\]]*\],\s*testTimeout:\s*20_000\b/u);
  expect(config, "没有另设 hookTimeout").not.toMatch(/\bhookTimeout\b/u);
});

it("[守卫自检 AC-1] 构建写在 beforeAll 里才过；写在 it(...) 用例体或别的函数里都会被挡住", () => {
  const lines = [
    'import { build as viteBuild } from "vite";',
    'import { beforeAll, it } from "vitest";',
    'let dist = "";',
    'beforeAll(async () => { await viteBuild({ root: "b" }); dist = "d"; });',
    'it("t", async () => { await use(dist); });',
  ];
  expect(checkBuildPlacement(load(lines.join("\n")))).toEqual([]);
  const inTest = [...lines.slice(0, 3), 'it("t", async () => { await viteBuild({ root: "b" }); await use(dist); });'];
  expect(checkBuildPlacement(load(inTest.join("\n")))).toEqual(["第 4 行 viteBuild() 在 it(...) 用例体里"]);
  const inHelper = [...lines.slice(0, 3), 'async function b() { await viteBuild({ root: "b" }); dist = "d"; }', "beforeAll(b);", lines[4]];
  expect(checkBuildPlacement(load(inHelper.join("\n")))).toEqual(["第 4 行 viteBuild() 不在 beforeAll 钩子里"]);
  expect(checkBuildPlacement(load(lines.slice(1).join("\n")))).toEqual(["没有从 vite 引入 build（生产构建要在 beforeAll 里用它跑）"]);
});

it("[守卫自检 AC-2/AC-3] 删断言 / 等待 / 段落调用、加 skip / 超时 / retry / catch 都会被挡住；等待另加 timeout 不算削弱", () => {
  const src = readSeg5().src;
  const drop = (from: string | RegExp, to = ""): Seg5Source => {
    const next = src.replace(from, to);
    expect(next, `自检改动 ${String(from)} 没有落到源码上`).not.toBe(src);
    return load(next);
  };
  expect(checkCoverageKept(drop(/^\s*expect\(answerPostCount\)\.toBe\(1\);\n/mu))).toEqual(["少了断言：expect(answerPostCount).toBe(1);"]);
  expect(checkCoverageKept(drop('waitFor({ state: "hidden" })', 'waitFor({ state: "attached" })'))).toEqual(["少了等待：page.getByTestId(\"offline-notice\") → hidden"]);
  expect(checkCoverageKept(drop('waitFor({ state: "hidden" })', 'waitFor({ state: "hidden", timeout: 5_000 })'))).toEqual([]);
  expect(checkCoverageKept(drop(/await verifyWithdrawnQuestionOnSubmit\([^)]*\);/u))).toEqual(["用例体里不再调用 verifyWithdrawnQuestionOnSubmit()"]);

  const base = ['import { afterEach, it } from "vitest";', "afterEach(() => { done(); });", 'it("t", async () => { await page.close(); });'];
  const variant = (i: number, line: string): Seg5Source => load(base.map((l, j) => (j === i ? line : l)).join("\n"));
  expect(checkNoRelaxation(load(base.join("\n")))).toEqual([]);
  expect(checkNoRelaxation(variant(2, 'it.only("t", async () => { await page.close(); });'))).toEqual(["「t」用了 .only", "出现了 .skip / .only / .todo / .fails / .skipIf / .runIf"]);
  expect(checkNoRelaxation(variant(2, 'it("t", async () => { await page.close(); }, 60_000);'))).toEqual(["「t」传了自定义选项或超时"]);
  expect(checkNoRelaxation(variant(2, 'it("t", { retry: 2 }, async () => { await page.close(); });'))).toEqual(["「t」传了自定义选项或超时", "出现了 retry"]);
  expect(checkNoRelaxation(variant(1, "afterEach(() => { done(); }, 30_000);"))).toEqual(["afterEach 传了超时"]);
  expect(checkNoRelaxation(variant(2, 'it("t", async () => { await page.close().catch(() => undefined); });'))).toEqual(["第 3 行用 catch 吞掉失败"]);
  expect(checkNoRelaxation(variant(2, 'it("t", async (ctx) => { ctx.skip(); });'))).toEqual(["出现了 .skip / .only / .todo / .fails / .skipIf / .runIf"]);
});
