import { join, resolve } from "node:path";
import { type BrowserContext, type Page, type Route } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { getSharedBoardBrowser } from "../board-browser-test-fixture.ts";
import { U19_AI_PARAGRAPH, U19_DESKTOP, withU19Board } from "../board-u19-test-fixture.ts";

// #835 验收测试（真实看板，确定性复现）：CI 上偶发 `missing paragraph Bar check bravo:`，
// 是因为打开对话后只等到 AI 名字和输入框就开始同步查消息段落，而会话内容（GET /api/agents/<id>/conversation）还没渲染出来。
// 这里从「打开对话」那一刻（首屏 GET /api/agents/<id>/conversation 或事件流请求发出时）起，让 Chromium 给这个窗口之后的每个网络请求都加 500ms 往返延迟
// （模拟慢网络，不改看板代码、不改被测文件）。即便首屏与事件流并行发出，慢网络在两者放行前先开启，会话内容仍至少晚输入框 500ms 才出现，
// 于是「壳子已就绪、内容还没到」这段窗口每次都稳定出现，然后：
// 1. 前提自检：输入框出现后至少 500ms 消息段落才出现——旧的就绪条件确实早于内容满足，复现条件成立；
// 2. 原样跑共用 withU19Board 且读会话内容的 e2e 测试（下面 CALLER_FILES，连同全部既有断言）：同等慢网络下必须全部通过。
// 等内容的位置写在 withU19Board / openConversation 里，还是写在各调用方查段落之前都行；
// 靠固定 sleep、放宽超时或重试不算数（静态守卫见同目录 board-mobile-quote-ready-guard.test.ts）。

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const LATENCY_MS = 500;
const CONVERSATION_OPEN_PATH_RE = /^\/api\/agents\/[^/]+\/conversation(?:\/events)?$/u;
const CALLER_FILES: readonly string[] = [
  "board-mobile-quote.e2e.test.ts",
  "board-mobile-quote-bottom.e2e.test.ts",
  "board-u19-quote.e2e.test.ts",
];

// 页面里记下输入框和第一段消息各自第一次出现的时刻。
const TIMELINE_SCRIPT = `(() => {
  const t = { composerAt: null, paragraphAt: null };
  window.__orcaReadyTimeline = t;
  new MutationObserver(() => {
    const now = performance.now();
    if (t.composerAt === null && document.querySelector('[data-testid="composer-textarea"]')) t.composerAt = now;
    if (t.paragraphAt === null && document.querySelector('[data-testid="conversation-blocks"] p')) t.paragraphAt = now;
  }).observe(document, { childList: true, subtree: true });
})()`;
const TimelineSchema = z.object({ composerAt: z.number(), paragraphAt: z.number() });

const slowed = new WeakMap<Page, Promise<void>>();

async function emulateSlowNetwork(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: LATENCY_MS, downloadThroughput: -1, uploadThroughput: -1 });
}

/** 打开对话时并行发出的首屏 GET 与事件流请求先压住，等这个窗口的慢网络开好再放行，确保首屏一定带上延迟。 */
async function slowDownFromConversationOpen(context: BrowserContext, route: Route): Promise<void> {
  const page = route.request().frame().page();
  const pending = slowed.get(page) ?? emulateSlowNetwork(context, page);
  slowed.set(page, pending);
  await pending;
  await route.fallback();
}

// withU19Board 经 withServerAndBrowser 从 getSharedBoardBrowser() 取共用浏览器并调用 browser.newContext 开窗口；
// 在共用浏览器的 newContext 上套一层，给每个新窗口挂上记时脚本和「打开对话起放慢网络」的路由（先于夹具自己的路由注册，不影响它们）。
beforeAll(async () => {
  const shared = await getSharedBoardBrowser();
  const realNewContext = shared.newContext.bind(shared);
  vi.spyOn(shared, "newContext").mockImplementation(async (contextOptions) => {
    const context = await realNewContext(contextOptions);
    await context.addInitScript(TIMELINE_SCRIPT);
    await context.route((url) => CONVERSATION_OPEN_PATH_RE.test(decodeURIComponent(url.pathname)), (route) => slowDownFromConversationOpen(context, route));
    return context;
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

it("[AC-1] 前提自检：打开对话起放慢网络后，输入框出现至少 500ms 之后消息段落才出现（旧就绪条件早于内容满足）", async () => {
  await withU19Board({ viewport: U19_DESKTOP, locale: "zh-CN" }, async ({ page }) => {
    await page.getByTestId("conversation-blocks").getByText(U19_AI_PARAGRAPH.slice(0, 40)).first().waitFor({ state: "visible" });
    const t = TimelineSchema.parse(await page.evaluate("window.__orcaReadyTimeline"));
    expect(
      t.paragraphAt - t.composerAt,
      `输入框 ${t.composerAt.toFixed(0)}ms 出现，第一段消息 ${t.paragraphAt.toFixed(0)}ms 才出现`,
    ).toBeGreaterThanOrEqual(LATENCY_MS);
  });
});

// 原样执行共用 withU19Board 的调用方测试（含全部既有断言），在同等慢网络下必须全部通过。
for (const name of CALLER_FILES) await import(join(SERVER_SRC_DIR, name));
