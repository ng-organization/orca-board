import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { BrowserContextOptions, Locator, Page } from "playwright-core";
import { build as viteBuild, type Plugin } from "vite";
import { z } from "zod";
import { withBoardBrowserContext } from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";

// 密码审批卡还没挂进看板，这里用看板自己的 vite 配置和样式单独打一个只有这张卡的页面，拿真浏览器打开。
// 页面上另有一个别处的输入框（#elsewhere）用来测抢不抢焦点。onApprove / onReject 收到什么记在页面里，由测试决定怎么了结。
// 不起服务：网址全由 Playwright 拦下来回本地文件。密码只用假的。

const BOARD_DIR = resolve(import.meta.dirname, "..", "..", "..", "board");
const ENTRY_ID = "virtual:askpass-card-page";
const ORIGIN = "http://localhost";
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><link rel="icon" href="data:,">
<link rel="stylesheet" href="/page.css"></head><body><textarea id="elsewhere" aria-label="elsewhere"></textarea>
<div id="askpass-root"></div><script type="module" src="/page.js"></script></body></html>`;

const ENTRY_SOURCE = `
import { createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles.css";
const modules = import.meta.glob(["/src/questions/*.ts", "/src/questions/*.tsx", "!/src/questions/*.test.ts", "!/src/questions/*.test.tsx"], { eager: true });
const Host = Object.values(modules).map((mod) => mod["AskpassApprovalHost"]).find((value) => value !== undefined);
const approvals = [];
const rejections = [];
const root = createRoot(document.getElementById("askpass-root"));
const onApprove = (requestId, password) => new Promise((settle) => { approvals.push({ requestId, password, text: new TextDecoder().decode(password), settle }); });
const onReject = (requestId) => new Promise((settle) => { rejections.push({ requestId, settle }); });
window.askpassPage = {
  approvals, rejections,
  show: (props) => {
    if (Host === undefined) throw new Error("apps/board/src/questions/ has no module exporting AskpassApprovalHost");
    root.render(createElement(StrictMode, null, createElement(Host, { ...props, onApprove, onReject })));
  },
};
`;

function askpassEntryPlugin(): Plugin {
  const resolved = `\0${ENTRY_ID}`;
  return {
    name: "askpass-card-page-entry",
    enforce: "pre",
    resolveId: (id) => (id === ENTRY_ID ? resolved : null),
    load: (id) => (id === resolved ? ENTRY_SOURCE : null),
  };
}

export interface AskpassPageBuild {
  readonly files: ReadonlyMap<string, string>;
}

/** 打一次包，读进内存；整份测试共用。 */
export async function buildAskpassPage(): Promise<AskpassPageBuild> {
  const outDir = await mkdtemp(join(tmpdir(), "orca-board-askpass-card-"));
  try {
    await viteBuild({
      root: BOARD_DIR, logLevel: "silent", plugins: [askpassEntryPlugin()],
      build: { outDir, emptyOutDir: true, copyPublicDir: false, minify: false, rolldownOptions: { input: ENTRY_ID } },
    });
    const assetsDir = join(outDir, "assets");
    const names = await readdir(assetsDir);
    const read = async (ext: string): Promise<string> => {
      const matched = names.filter((name) => extname(name) === ext);
      if (matched.length !== 1) throw new Error(`expected one ${ext} asset, got ${matched.join(", ")}`);
      return readFile(join(assetsDir, matched[0] ?? ""), "utf8");
    };
    return { files: new Map([["/", PAGE_HTML], ["/page.js", await read(".js")], ["/page.css", await read(".css")]]) };
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([["", "text/html"], [".js", "text/javascript"], [".css", "text/css"]]);

export interface AskpassPageRequest {
  readonly requestId: string;
  readonly program: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly reason: string;
  readonly terminalLabel: string | null;
  readonly prompt: string;
  readonly attempt: number;
  readonly requestedAt: string;
  readonly expiresAt: string;
}

const ApprovalsSchema = z.array(z.object({ requestId: z.string(), text: z.string(), zeroed: z.boolean() }));

interface AskpassPage {
  readonly page: Page;
  /** 页面开着期间控制台里出现过的所有文字，含没接住的错误。 */
  readonly consoleTexts: readonly string[];
  readonly show: (requests: readonly AskpassPageRequest[]) => Promise<void>;
  readonly approvals: () => Promise<z.infer<typeof ApprovalsSchema>>;
  readonly rejections: () => Promise<readonly string[]>;
  readonly settleApproval: (index: number, outcome: object) => Promise<void>;
}

export async function withAskpassPage(
  build: AskpassPageBuild, options: BrowserContextOptions, run: (askpass: AskpassPage) => Promise<void>,
): Promise<void> {
  await withBoardBrowserContext({ locale: "zh-CN", ...options }, async (context) => {
    await context.route("**/*", (route) => {
      const path = new URL(route.request().url()).pathname;
      const body = build.files.get(path);
      return body === undefined ? route.fulfill({ status: 404, body: "" })
        : route.fulfill({ status: 200, contentType: `${CONTENT_TYPES.get(extname(path)) ?? "text/plain"}; charset=utf-8`, body });
    });
    const page = await context.newPage();
    const consoleTexts: string[] = [];
    page.on("console", (message) => { consoleTexts.push(message.text()); });
    page.on("pageerror", (error) => { consoleTexts.push(String(error)); });
    await page.goto(`${ORIGIN}/`);
    await page.waitForFunction("window.askpassPage !== undefined");
    await run({
      page, consoleTexts,
      show: async (requests) => {
        const props = { locale: "zh-CN", requests, serverTime: new Date().toISOString() };
        await page.evaluate(`window.askpassPage.show(${JSON.stringify(props)})`);
        await settleFrames(page);
      },
      approvals: async () => ApprovalsSchema.parse(await page.evaluate(
        "window.askpassPage.approvals.map((c) => ({ requestId: c.requestId, text: c.text, zeroed: c.password.every((b) => b === 0) }))",
      )),
      rejections: async () => z.array(z.string()).parse(await page.evaluate("window.askpassPage.rejections.map((c) => c.requestId)")),
      settleApproval: async (index, outcome) => {
        await page.evaluate(`window.askpassPage.approvals[${String(index)}].settle(${JSON.stringify(outcome)})`);
        await settleFrames(page);
      },
    });
  });
}

export const cardOf = (page: Page): Locator => page.getByRole("dialog").or(page.getByRole("alertdialog"));

const MeasureSchema = z.object({
  top: z.number(), bottom: z.number(), left: z.number(), right: z.number(), width: z.number(), height: z.number(), uncovered: z.boolean(),
});
type Measured = z.infer<typeof MeasureSchema>;

interface PageElement {
  readonly disabled?: boolean;
  readonly ownerDocument: { readonly elementFromPoint: (x: number, y: number) => PageElement | null };
  readonly contains: (other: PageElement) => boolean;
  readonly getBoundingClientRect: () => Omit<Measured, "uncovered">;
}

/** 位置大小，以及正中那一点上最前面的是不是它自己（没被别的东西盖住）。 */
export async function measure(locator: Locator): Promise<Measured> {
  return MeasureSchema.parse(await locator.evaluate((el: PageElement) => {
    const r = el.getBoundingClientRect();
    const hit = el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const uncovered = hit !== null && (el.contains(hit) || (el.disabled === true && hit.contains(el)));
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height, uncovered };
  }));
}

const FIND_CARD = `const cardEl = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog')].find((el) => el.checkVisibility());
  if (cardEl === undefined) throw new Error("no approval dialog on screen");`;

/**
 * 把卡里的某段文字滚进来，看它能不能真的看见：只动允许滚动的层（overflow auto / scroll）；
 * 外面有 overflow hidden 把内容截掉的层、或滚完仍不在屏幕里、或被别的东西盖住，都算看不见。
 */
export async function canReveal(page: Page, marker: string): Promise<boolean> {
  return z.boolean().parse(await page.evaluate(`((marker) => {
    ${FIND_CARD}
    const reveal = (node, at) => {
      const range = document.createRange();
      range.setStart(node, at); range.setEnd(node, at + marker.length);
      for (let el = node.parentElement; el !== null; el = el.parentElement) {
        const cs = getComputedStyle(el);
        const [overX, overY] = [el.scrollWidth > el.clientWidth + 1, el.scrollHeight > el.clientHeight + 1];
        if ((overX && /hidden|clip/.test(cs.overflowX)) || (overY && /hidden|clip/.test(cs.overflowY))) return false;
        const [r, box] = [range.getBoundingClientRect(), el.getBoundingClientRect()];
        if (overY && /auto|scroll/.test(cs.overflowY)) el.scrollTop += r.top + r.height / 2 - (box.top + el.clientHeight / 2);
        if (overX && /auto|scroll/.test(cs.overflowX)) el.scrollLeft += r.left + r.width / 2 - (box.left + el.clientWidth / 2);
        if (el === cardEl) break;
      }
      const rect = range.getClientRects()[0];
      if (rect === undefined || rect.width < 1 || rect.top < -1 || rect.bottom > innerHeight + 1 || rect.left < -1 || rect.right > innerWidth + 1) return false;
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return hit !== null && node.parentElement.contains(hit);
    };
    const walker = document.createTreeWalker(cardEl, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const at = node.data.indexOf(marker);
      if (at >= 0 && reveal(node, at)) return true;
    }
    return false;
  })(${JSON.stringify(marker)})`));
}

const CardFrameSchema = z.object({
  centerX: z.number(), centerY: z.number(), width: z.number(), height: z.number(), ownsBottomEdge: z.boolean(),
});

/** 卡片的框（从密码框往外，还没铺满整个屏幕的最外一层），以及屏幕最底下那一行是不是卡片占着。 */
export async function readCardFrame(page: Page): Promise<z.infer<typeof CardFrameSchema>> {
  return CardFrameSchema.parse(await page.evaluate(`(() => {
    ${FIND_CARD}
    let frame = cardEl.querySelector('input[type="password"]');
    for (let el = frame; el !== null && el !== document.body && el.id !== "askpass-root"; el = el.parentElement) {
      const r = el.getBoundingClientRect();
      if (r.width >= innerWidth && r.height >= innerHeight) break;
      if (r.width > 0 && r.height > 0) frame = el;
    }
    const r = frame.getBoundingClientRect();
    const atBottom = document.elementFromPoint(innerWidth / 2, innerHeight - 2);
    return { centerX: r.left + r.width / 2, centerY: r.top + r.height / 2, width: r.width, height: r.height, ownsBottomEdge: atBottom !== null && frame.contains(atBottom) };
  })()`));
}

const RgbaSchema = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const PaintedTextSchema = z.array(z.object({ text: z.string(), fg: RgbaSchema, bg: RgbaSchema }));

/** 卡上每段看得见的文字（不可用的按钮除外）和密码框：实际画出来的字色与底色（透明度层层叠进去）。 */
export async function readPaintedTexts(page: Page): Promise<z.infer<typeof PaintedTextSchema>> {
  return PaintedTextSchema.parse(await page.evaluate(`(() => {
    ${FIND_CARD}
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const paint = (el) => {
      const chain = [];
      for (let n = el; n !== null; n = n.parentElement) chain.unshift(n);
      let opacity = 1;
      const fill = (css) => { ctx.globalAlpha = opacity; ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); };
      const pixel = () => { const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], 1]; };
      ctx.globalAlpha = 1; ctx.fillStyle = "white"; ctx.fillRect(0, 0, 1, 1);
      for (const n of chain) { const cs = getComputedStyle(n); opacity *= Number(cs.opacity); fill(cs.backgroundColor); }
      const bg = pixel();
      fill(getComputedStyle(el).color);
      return { fg: pixel(), bg };
    };
    const out = [{ text: "password input", ...paint(cardEl.querySelector('input[type="password"]')) }];
    const walker = document.createTreeWalker(cardEl, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const host = node.parentElement;
      if (node.data.trim() === "" || !host.checkVisibility() || host.closest("button:disabled") !== null) continue;
      out.push({ text: node.data, ...paint(host) });
    }
    return out;
  })()`));
}

const TracesSchema = z.object({ dump: z.string(), databases: z.number() });

/** 密码可能留下痕迹的地方：网址、历史、cookie、两种存储、页面 HTML 拼成一串；另数 IndexedDB 有几个库。 */
export async function readTraces(page: Page): Promise<z.infer<typeof TracesSchema>> {
  return TracesSchema.parse(await page.evaluate(`(async () => ({
    dump: [location.href, JSON.stringify(history.state), document.cookie, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), document.documentElement.outerHTML].join("\\n"),
    databases: (await indexedDB.databases()).length,
  }))()`));
}
