import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { asList, calleeOf, lineOf, parseProgram, prop, strProp, visit, type AstNode } from "./board-mobile-quote-ready-ast-test-fixture.ts";

// #922 验收测试（静态，不起子进程）AC1：工单列出的 19 个看板 E2E 不再自己用 vite 打包、不再自己 chromium.launch 起浏览器，
// 要看板产物的改用 board-browser-test-fixture.ts 的 resolvePrebuiltBoardDist，浏览器改用同一夹具的
// withBoardBrowserContext / getSharedBoardBrowser，且绝不关共享 Browser（只关自己开的 BrowserContext）。
// 按语法树认（注释里的字不算）；vite 的 parseSync 这类非打包导入不受限。
// 保留独立打包的 3 个例外（board.e2e / board-tailwind-theme.e2e / board-seg5.e2e）不在清单里。

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const FIXTURE_FILE = "board-browser-test-fixture.ts";
const BUNDLE_FNS: ReadonlySet<string> = new Set(["build", "createBuilder"]);
const SHARED_BROWSER_FNS: readonly string[] = ["withBoardBrowserContext", "getSharedBoardBrowser"];
const BROWSER_NAME_RE = /rowser$/u;
const LAUNCH_RE = /^launch/u;

interface Target { readonly path: string; readonly needsDist: boolean }
const target = (path: string, needsDist = true): Target => ({ path, needsDist });

// needsDist=false 的两个改前就不自己打包（产物来自 5a 的夹具），只查浏览器这一半。
const MIGRATED: readonly Target[] = [
  target("board-composer-interrupt-review.e2e.test.ts"),
  target("board-composer-review.e2e.test.ts"),
  target("board-conversation-question-card.narrow-head.e2e.test.ts"),
  target("board-conversation-slash-command.e2e.test.ts", false),
  target("board-dense-rows.e2e.test.ts"),
  target("board-devices-page.qr-tailscale.e2e.test.ts"),
  target("board-mobile-keyboard-stability.e2e.test.ts"),
  target("board-pairing-open.e2e.test.ts"),
  target("board-queued-messages-mobile.e2e.test.ts"),
  target("board-seg3.e2e.test.ts"),
  target("board-shell.review-fixes.e2e.test.ts"),
  target("board-sidebar-ci-tab.narrow-width.e2e.test.ts"),
  target("board-sidebar-issues-tab.narrow-width.e2e.test.ts"),
  target("board-status-words.e2e.test.ts"),
  target("board-terminal-viewport-resize.e2e.test.ts"),
  target("board-terminal-viewport-resize.real-herdr.e2e.test.ts"),
  target("board-tree-narrow-width.e2e.test.ts"),
  target("testing/board-composer-review-sending-visual.e2e.test.ts"),
  target("testing/board-mobile-quote-ready.e2e.test.ts", false),
];
const BUNDLE_EXCEPTIONS: readonly string[] = ["board.e2e.test.ts", "board-tailwind-theme.e2e.test.ts", "board-seg5.e2e.test.ts"];

/** 标识符名或字符串字面量的值（chromium["launch"] 这种写法也认）。 */
function nameOf(n: AstNode | null): string {
  const name = strProp(n, "name");
  return name !== "" ? name : strProp(n, "value");
}

function unwrap(n: AstNode | null): AstNode | null {
  const inner = n?.type === "AwaitExpression" ? "argument" : n?.type === "ParenthesizedExpression" || n?.type === "TSNonNullExpression" ? "expression" : null;
  return inner === null ? n : unwrap(prop(n, inner));
}

interface ImportSpec { readonly node: AstNode; readonly from: string; readonly imported: string; readonly local: string }

/** 每个导入名：来源、导出名（整包或默认导入记成 *）、本地名。 */
const importSpecs = (body: readonly AstNode[]): readonly ImportSpec[] => body.filter((n) => n.type === "ImportDeclaration").flatMap((decl) =>
  asList(decl["specifiers"]).map((node) => ({
    node, from: strProp(prop(decl, "source"), "value"),
    imported: node.type === "ImportSpecifier" ? nameOf(prop(node, "imported")) : "*", local: nameOf(prop(node, "local")),
  })));

/** 取到的是共享 Browser 的变量名：getSharedBoardBrowser() 的结果直接赋给的名字。 */
function sharedBrowserBindings(code: readonly AstNode[], fixtureLocals: ReadonlyMap<string, string>): ReadonlySet<string> {
  const out = new Set<string>();
  visit(code, (n) => {
    const [left, right] = n.type === "VariableDeclarator" ? [prop(n, "id"), prop(n, "init")] : n.type === "AssignmentExpression" ? [prop(n, "left"), prop(n, "right")] : [null, null];
    const call = unwrap(right);
    if (left?.type === "Identifier" && call?.type === "CallExpression" && fixtureLocals.get(calleeOf(call).name) === "getSharedBoardBrowser") out.add(nameOf(left));
  });
  return out;
}

interface ScanCtx {
  readonly at: (n: AstNode, msg: string) => void;
  readonly fixtureLocals: ReadonlyMap<string, string>;
  readonly viteNamespaces: ReadonlySet<string>;
  readonly sharedNames: ReadonlySet<string>;
  readonly used: Set<string>;
}

/** 是不是 Browser 实例：名字以 Browser 结尾、getSharedBoardBrowser() 的结果、或 context.browser() 这类调用。 */
function isBrowser(n: AstNode | null, ctx: ScanCtx): boolean {
  const o = unwrap(n);
  if (o?.type === "Identifier") return BROWSER_NAME_RE.test(nameOf(o)) || ctx.sharedNames.has(nameOf(o));
  const c = o?.type === "CallExpression" ? calleeOf(o) : null;
  return c !== null && (ctx.fixtureLocals.get(c.name) === "getSharedBoardBrowser" || (!c.bare && c.name === "browser"));
}

function checkMember(n: AstNode, ctx: ScanCtx): void {
  const object = prop(n, "object");
  const [obj, member] = [nameOf(object), nameOf(prop(n, "property"))];
  if (ctx.fixtureLocals.get(obj) === "*") ctx.used.add(member);
  if (obj === "chromium" && LAUNCH_RE.test(member)) ctx.at(n, `仍用 chromium.${member} 自起浏览器`);
  if (ctx.viteNamespaces.has(obj) && BUNDLE_FNS.has(member)) ctx.at(n, `仍用 vite 打包函数 ${obj}.${member}`);
  if (member === "close" && isBrowser(object, ctx)) ctx.at(n, "关了 Browser（共享实例只准关自己开的 BrowserContext）");
}

function checkNode(n: AstNode, ctx: ScanCtx): void {
  const local = ctx.fixtureLocals.get(nameOf(n));
  if (n.type === "Identifier" && local !== undefined && local !== "*") ctx.used.add(local);
  if (n.type === "ImportExpression" && nameOf(prop(n, "source")) === "vite") ctx.at(n, "动态 import(\"vite\")");
  const args = n.type === "CallExpression" && calleeOf(n).name === "spyOn" ? asList(n["arguments"]).map(nameOf) : [];
  if (args[0] === "chromium" && LAUNCH_RE.test(args[1] ?? "")) ctx.at(n, `spyOn(chromium, "${args[1] ?? ""}") 包着 chromium 自起浏览器`);
  if (n.type === "MemberExpression") checkMember(n, ctx);
}

interface Scan { readonly problems: readonly string[]; readonly usedFixtureExports: ReadonlySet<string> }

function scanFile(path: string): Scan {
  const src = readFileSync(path, "utf8");
  const body = parseProgram(path, src);
  const problems: string[] = [];
  const at = (n: AstNode, msg: string): void => { problems.push(`第 ${String(lineOf(src, n.start))} 行：${msg}`); };
  const specs = importSpecs(body);
  for (const s of specs.filter((x) => x.from === "vite" && BUNDLE_FNS.has(x.imported))) at(s.node, `从 "vite" 导入打包函数 ${s.imported}`);
  const fixtureLocals = new Map(specs.filter((x) => basename(x.from) === FIXTURE_FILE).map((x) => [x.local, x.imported] as const));
  const code = body.filter((n) => n.type !== "ImportDeclaration");
  const ctx: ScanCtx = {
    at, fixtureLocals, used: new Set<string>(), sharedNames: sharedBrowserBindings(code, fixtureLocals),
    viteNamespaces: new Set(specs.filter((x) => x.from === "vite" && x.imported === "*").map((x) => x.local)),
  };
  visit(code, (n) => { checkNode(n, ctx); });
  return { problems, usedFixtureExports: ctx.used };
}

function checkTarget(t: Target): readonly string[] {
  const { problems, usedFixtureExports } = scanFile(join(SERVER_SRC_DIR, t.path));
  return [
    ...problems,
    ...(t.needsDist && !usedFixtureExports.has("resolvePrebuiltBoardDist") ? [`没用 ${FIXTURE_FILE} 的 resolvePrebuiltBoardDist 取预打包看板产物`] : []),
    ...(SHARED_BROWSER_FNS.some((f) => usedFixtureExports.has(f)) ? [] : [`没用 ${FIXTURE_FILE} 的 ${SHARED_BROWSER_FNS.join(" / ")} 取共享浏览器`]),
  ];
}

it("[AC1] 清单自检：19 个待迁移文件各不相同且都在；3 个保留独立打包的例外仍在、且不在清单里", () => {
  const names = MIGRATED.map((t) => basename(t.path));
  expect(new Set(names).size, "清单去重后应为 19 个").toBe(19);
  expect(MIGRATED.filter((t) => !existsSync(join(SERVER_SRC_DIR, t.path))).map((t) => t.path), "清单里的文件都应存在").toEqual([]);
  for (const ex of BUNDLE_EXCEPTIONS) {
    expect(names, `例外 ${ex} 不应在 19 个待迁移清单里`).not.toContain(ex);
    expect(existsSync(join(SERVER_SRC_DIR, ex)), `例外 ${ex} 应保留原文件`).toBe(true);
  }
});

it.each(MIGRATED)("[AC1] $path：零自建打包、零自起浏览器，改用预打包产物与共享浏览器，且不关共享 Browser", (t) => {
  const problems = checkTarget(t);
  expect(problems, problems.join("\n")).toEqual([]);
});
