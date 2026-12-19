import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runInThisContext } from "node:vm";
import { chromium, type Browser, type Page } from "playwright-core";
import { build as viteBuild, parseSync, transformWithOxc } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, expandCollapsedProjects, resolveBoardBrowserExecutable } from "../board-browser-test-fixture.ts";
import { mintBoardLoginCode } from "../board-composer-review-test-fixture.ts";
import { createSeg3E2eFixture } from "../board-seg3-test-fixture.ts";
import { startServer } from "../index.ts";

// #836 验收测试：发送按钮带 transition-colors，颜色过渡一旦晚起步，按固定帧数读 getComputedStyle 会读到旧颜色。
// 这里在真实看板上把发送按钮的颜色过渡拉长（先停 600ms 再走 600ms，模拟高负载下过渡迟迟不起步），
// 原样执行 board-composer-review.e2e.test.ts 里的 verifySendingVisualState（连同它用到的同文件声明和导入）：
// 1. 慢过渡下它必须通过——等的是颜色真正落定，而不是固定帧数；
// 2. 同样慢过渡下，若发送中颜色与可发送态相同（模拟产品回退），它必须仍然报错——颜色断言没被削弱，
//    可发送态也得读落定后的颜色，不能拿过渡中途的旧值去比。
// 等待写在 verifySendingVisualState 自己还是它调用的读取函数里都行；靠在别处全局关掉过渡不算数。

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const REVIEW_E2E_PATH = join(SERVER_SRC_DIR, "board-composer-review.e2e.test.ts");
const BOARD_DIR = resolve(SERVER_SRC_DIR, "../../board");
const TARGET = "verifySendingVisualState";
const SEND_BUTTON = '[data-testid="composer-send-button"]';
const SENDING_LABEL = "发送中…";
const SLOW_SEND_TRANSITION_CSS = `${SEND_BUTTON} { transition-delay: 600ms; transition-duration: 600ms; }`;
const SENDING_SAME_AS_READY_CSS = `${SEND_BUTTON}:not(:disabled):not([aria-label="${SENDING_LABEL}"]), ${SEND_BUTTON}[aria-label="${SENDING_LABEL}"] { background-color: rgb(1, 2, 3); color: rgb(4, 5, 6); }`;

type Verify = (page: Page) => Promise<void>;
interface AstNode { readonly type: string; readonly start: number; readonly end: number; readonly [key: string]: unknown; }
interface ImportRef { readonly source: string; readonly imported: string; }

let distDir = "";
let browser: Browser | null = null;
let verifySendingVisualState: Verify | null = null;

const isNode = (v: unknown): v is AstNode => typeof v === "object" && v !== null && "type" in v && typeof v.type === "string";
const nodes = (v: unknown): readonly AstNode[] => (Array.isArray(v) ? v.filter(isNode) : isNode(v) ? [v] : []);
const child = (n: AstNode | null, key: string): AstNode | null => nodes(n?.[key])[0] ?? null;
const str = (n: AstNode | null, key: string): string => { const v = n?.[key]; return typeof v === "string" ? v : ""; };

// 运行时引用到的标识符（跳过类型标注、非计算的属性名与对象键）。
function referencedNames(node: AstNode, out = new Set<string>()): Set<string> {
  if (node.type.startsWith("TSType") || node.type === "TSInterfaceDeclaration") return out;
  if (node.type === "Identifier") out.add(str(node, "name"));
  for (const [key, value] of Object.entries(node)) {
    const isPlainKey = node["computed"] !== true && ((node.type === "MemberExpression" && key === "property") || (node.type === "Property" && key === "key"));
    if (!isPlainKey) for (const c of nodes(value)) referencedNames(c, out);
  }
  return out;
}

function declOf(raw: AstNode): { readonly name: string; readonly node: AstNode } | null {
  const n = raw.type === "ExportNamedDeclaration" ? (child(raw, "declaration") ?? raw) : raw;
  if (n.type === "FunctionDeclaration") return { name: str(child(n, "id"), "name"), node: n };
  const decls = n.type === "VariableDeclaration" ? nodes(n["declarations"]) : [];
  const id = decls.length === 1 ? child(decls[0] ?? null, "id") : null;
  return id?.type === "Identifier" ? { name: str(id, "name"), node: n } : null;
}

function runtimeImports(body: readonly AstNode[]): Map<string, ImportRef> {
  const out = new Map<string, ImportRef>();
  for (const imp of body.filter((n) => n.type === "ImportDeclaration" && n["importKind"] !== "type")) {
    for (const spec of nodes(imp["specifiers"]).filter((s) => s["importKind"] !== "type")) {
      const imported = spec.type === "ImportSpecifier" ? str(child(spec, "imported"), "name") : spec.type === "ImportDefaultSpecifier" ? "default" : "*";
      out.set(str(child(spec, "local"), "name"), { source: str(child(imp, "source"), "value"), imported });
    }
  }
  return out;
}

async function importBinding(ref: ImportRef): Promise<unknown> {
  const mod: unknown = await import(ref.source.startsWith(".") ? resolve(dirname(REVIEW_E2E_PATH), ref.source) : ref.source);
  return ref.imported === "*" || typeof mod !== "object" || mod === null ? mod : Reflect.get(mod, ref.imported);
}

function asVerify(fn: unknown): Verify {
  if (typeof fn !== "function") throw new Error(`${TARGET} is not a function`);
  return async (page) => { await Reflect.apply(fn, undefined, [page]); };
}

// 取出 verifySendingVisualState 及它传递用到的同文件顶层声明，配上真实导入原样执行（不会注册该文件里的测试）。
async function loadVerifySendingVisualState(): Promise<Verify> {
  const src = readFileSync(REVIEW_E2E_PATH, "utf8");
  const body = nodes(parseSync(REVIEW_E2E_PATH, src, { lang: "ts" }).program.body);
  const imports = runtimeImports(body);
  const direct = imports.get(TARGET);
  if (direct !== undefined) return asVerify(await importBinding(direct));
  const decls = new Map(body.flatMap((n) => { const d = declOf(n); return d === null ? [] : [[d.name, d.node] as const]; }));
  const [picked, usedImports] = [new Set<string>(), new Set<string>()];
  for (const queue = [TARGET]; queue.length > 0; ) {
    const name = queue.pop() ?? "";
    const node = decls.get(name);
    if (node === undefined || picked.has(name)) continue;
    picked.add(name);
    for (const ref of referencedNames(node)) {
      if (decls.has(ref)) queue.push(ref);
      else if (imports.has(ref)) usedImports.add(ref);
    }
  }
  if (!picked.has(TARGET)) throw new Error(`${REVIEW_E2E_PATH} 里找不到 ${TARGET}`);
  const ts = [...decls].filter(([name]) => picked.has(name)).map(([, n]) => src.slice(n.start, n.end)).join("\n");
  const js = (await transformWithOxc(ts, REVIEW_E2E_PATH, { lang: "ts" })).code;
  const deps = [...usedImports];
  const factory: unknown = runInThisContext(`(function (${deps.join(", ")}) {\n${js}\nreturn ${TARGET};\n})`, { filename: REVIEW_E2E_PATH });
  if (typeof factory !== "function") throw new Error("factory is not a function");
  const values = await Promise.all(deps.map(async (d) => { const ref = imports.get(d); return ref === undefined ? undefined : importBinding(ref); }));
  return asVerify(Reflect.apply(factory, undefined, values));
}

async function withSlowSendTransitionBoard(extraCss: string, fn: (page: Page) => Promise<void>): Promise<void> {
  if (browser === null) throw new Error("browser not initialized");
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-sending-visual-"));
  try {
    const fixture = createSeg3E2eFixture(rootDir);
    const server = await bootWithBoardClock((now) => startServer({
      boardDistDir: distDir, now,
      configOptions: {
        env: {
          ORCA_HOME: fixture.orcaHome, ORCA_PORT: "0", ORCA_HC_BIN: fixture.fakeHcBin,
          HC_SESSION: "isolated-board-sending-visual", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
        },
      },
      sessionLocator: fixture.sessionLocator,
    }));
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    try {
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => { pageErrors.push(err.message); });
      await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardLoginCode(server))}`);
      const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
      await list.waitFor({ state: "visible" });
      await expandCollapsedProjects(list);
      await list.getByTestId("agent-open-m1:t1").click();
      await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
      // 看板 CSP 不许内联 <style>：用 CSSOM 挂一张构造样式表，不放宽 CSP。
      await page.evaluate(`(() => {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(${JSON.stringify(`${SLOW_SEND_TRANSITION_CSS}\n${extraCss}`)});
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      })()`);
      await fn(page);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      await server.stop();
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  distDir = mkdtempSync(join(tmpdir(), "orca-board-sending-visual-dist-"));
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
  browser = await chromium.launch({
    executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
    headless: true, args: [...CHROMIUM_LAUNCH_ARGS],
  });
  verifySendingVisualState = await loadVerifySendingVisualState();
});

afterAll(async () => {
  const [b, d] = [browser, distDir];
  [browser, distDir] = [null, ""];
  try { if (b !== null) await b.close(); }
  finally { if (d !== "") rmSync(d, { recursive: true, force: true }); }
});

it("[AC-2][AC-3] 发送按钮颜色过渡被拉长（先停 600ms 再走 600ms）时，原样的 verifySendingVisualState 仍然通过", async () => {
  const verify = verifySendingVisualState;
  if (verify === null) throw new Error(`${TARGET} not loaded`);
  let completed = false;
  await withSlowSendTransitionBoard("", async (page) => {
    await verify(page);
    completed = true;
  });
  expect(completed).toBe(true);
});

it("[AC-2] 同等慢过渡下，若发送中颜色与可发送态相同，verifySendingVisualState 仍在进入发送中后报错（颜色断言没被削弱）", async () => {
  const verify = verifySendingVisualState;
  if (verify === null) throw new Error(`${TARGET} not loaded`);
  await withSlowSendTransitionBoard(SENDING_SAME_AS_READY_CSS, async (page) => {
    await expect(verify(page)).rejects.toThrow();
    expect(await page.locator(SEND_BUTTON).getAttribute("aria-label"), "报错发生在已进入发送中之后").toBe(SENDING_LABEL);
  });
});
