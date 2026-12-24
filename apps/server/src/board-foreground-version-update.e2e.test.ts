import type { BrowserContext, Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { dispatchVisibility } from "./board-quota-measure-test-fixture.ts";
import { U19_DESKTOP, U19_MOBILE, withU19Board } from "./board-u19-test-fixture.ts";

// 验收测试：#844（#704 看板切回页面比对构建号换新版）在真 Chromium 里测 AC2 的「手指 .tap()（及桌面鼠标点击）」：
// 390×844 + hasTouch + isMobile 的触屏上下文（`(pointer: coarse)` 为真）一律用 .tap()，1280×800 桌面用鼠标 .click()。
// 刷新走页面真正的刷新（不打桩 onReload），用页面上留的记号和 load 事件判断有没有刷新。
// 浏览器里拦下 GET /health 按需回 buildId，不依赖真后台有没有构建号（#826）。
// 末尾顺带测 AC4 的「再升到 b3 仍自动刷新」：手动刷新过一次后，真刷新函数不能被残留的标记拦住。
// 真机核对项（这里测不了）：iOS 真挂起冻结后切回、主屏幕独立窗口里切到别的 App 再切回来；交对接配合交办人看一次。

const CONVERSATION_AGENT_ID = "m1:t1";
const STALE_SHELL_CACHE = "orca-board-shell:e2e-stale:/sw.js";
const OTHER_CACHE = "e2e-unrelated-cache";
const MARKER = "__orca844SamePage";
const ZH_DRAFT = [
  "**结论。**后文：切回页面先比对构建号，再决定要不要刷新看板。",
  "",
  "第二段（全角标点！）：iPhone 主屏幕里的 Orca 看板升级到 v2 以后，输入框里没发出去的字——包括 `pnpm run check` 这种中英混排——都得原样留着；" +
    "长段落接着写：看换行、看全角逗号，看顿号、看问号？还有感叹号！以及「引号」和（括号）……这些都不能丢。".repeat(3),
].join("\n");
const EN_DRAFT = "Draft before upgrade: **结论。**后文 — keep this mixed 中英 text exactly as typed.";

interface BannerCopy {
  readonly text: RegExp;
  readonly button: RegExp;
}

const ZH_COPY: BannerCopy = { text: /新版本/u, button: /刷新/u };
const EN_COPY: BannerCopy = { text: /new version/iu, button: /reload/iu };

interface HealthRoute {
  buildId: string;
  calls: number;
}

const BoxSchema = z.object({ top: z.number(), bottom: z.number(), left: z.number(), right: z.number() });
const BannerGeoSchema = z.object({ banner: BoxSchema, textarea: BoxSchema, innerWidth: z.number(), innerHeight: z.number() });

async function routeHealth(context: BrowserContext, health: HealthRoute): Promise<void> {
  await context.route((url) => url.pathname === "/health", async (route) => {
    health.calls += 1;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, buildId: health.buildId }) });
  });
}

/** 重新载入页面（让挂载时的基线来自拦下的 /health），再打开 AI 的对话。 */
async function reloadAndOpenConversation(page: Page, health: HealthRoute): Promise<void> {
  const callsBefore = health.calls;
  await page.reload();
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  await list.waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(list);
  await list.getByTestId(`agent-open-${CONVERSATION_AGENT_ID}`).first().click();
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
  await expect.poll(() => health.calls).toBeGreaterThan(callsBefore);
}

async function plantCachesAndMarker(page: Page): Promise<void> {
  await page.evaluate(`Promise.all([caches.open(${JSON.stringify(STALE_SHELL_CACHE)}), caches.open(${JSON.stringify(OTHER_CACHE)})]).then(() => {
    window[${JSON.stringify(MARKER)}] = true;
  })`);
}

async function readMarker(page: Page): Promise<boolean> {
  return z.boolean().parse(await page.evaluate(`window[${JSON.stringify(MARKER)}] === true`));
}

async function readCacheNames(page: Page): Promise<readonly string[]> {
  return z.array(z.string()).parse(await page.evaluate("caches.keys()"));
}

async function switchAwayAndBack(page: Page, health: HealthRoute, nextBuildId: string): Promise<void> {
  await dispatchVisibility(page, "hidden");
  health.buildId = nextBuildId;
  await dispatchVisibility(page, "visible");
}

async function expectBannerOnTop(page: Page, copy: BannerCopy): Promise<void> {
  const pattern = JSON.stringify({ source: copy.text.source, flags: copy.text.flags });
  const geo = BannerGeoSchema.parse(await page.evaluate(`((p) => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
    const re = new RegExp(p.source, p.flags);
    const ta = document.querySelector('[data-testid="composer-textarea"]');
    const banner = Array.from(document.querySelectorAll('[role="status"], [role="alert"]'))
      .find((el) => el.checkVisibility() && re.test(el.textContent ?? ""));
    if (!ta || !banner) throw new Error("missing banner or composer");
    return { banner: box(banner), textarea: box(ta), innerWidth: window.innerWidth, innerHeight: window.innerHeight };
  })(${pattern})`));
  expect(geo.banner.top, "banner starts on screen").toBeGreaterThanOrEqual(0);
  expect(geo.banner.bottom, "banner sits above the composer").toBeLessThanOrEqual(geo.textarea.top);
  expect(geo.banner.left, "banner fits the viewport width").toBeGreaterThanOrEqual(-0.5);
  expect(geo.banner.right, "banner fits the viewport width").toBeLessThanOrEqual(geo.innerWidth + 0.5);
}

/** 有草稿时切回页面拿到 b2：不刷新、草稿原样、顶上出提示条；按下提示条里的刷新按钮 → 页面真刷新、旧壳缓存清掉。 */
async function draftThenPressReload(
  page: Page, health: HealthRoute, opts: { readonly draft: string; readonly copy: BannerCopy; readonly press: (button: Locator) => Promise<void> },
): Promise<number> {
  await reloadAndOpenConversation(page, health);
  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill(opts.draft);
  await plantCachesAndMarker(page);
  const callsBefore = health.calls;
  await switchAwayAndBack(page, health, "b2");
  await expect.poll(() => health.calls).toBeGreaterThan(callsBefore);
  const banner = page.locator('[role="status"], [role="alert"]').filter({ hasText: opts.copy.text }).filter({ visible: true }).first();
  await banner.waitFor({ state: "visible" });
  expect(await readMarker(page), "no reload while a draft is unsent").toBe(true);
  expect(await textarea.inputValue()).toBe(opts.draft);
  await expectBannerOnTop(page, opts.copy);

  await expect.poll(() => page.evaluate("navigator.serviceWorker.controller !== null")).toBe(true);
  const callsAtPress = health.calls;
  const loaded = page.waitForEvent("load");
  await opts.press(banner.getByRole("button", { name: opts.copy.button }));
  await loaded;
  expect(await readMarker(page), "the page reloaded").toBe(false);
  const names = await readCacheNames(page);
  expect(names).not.toContain(STALE_SHELL_CACHE);
  expect(names).toContain(OTHER_CACHE);
  return callsAtPress;
}

async function openRestoredConversation(page: Page, press: (target: Locator) => Promise<void>): Promise<Locator> {
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  await list.waitFor({ state: "visible", timeout: 8_000 });
  const toggles = list.locator('[data-testid^="project-row-"] [aria-expanded="false"]').filter({ visible: true });
  for (let round = 0; round < 32; round += 1) {
    if ((await toggles.count()) === 0) break;
    await press(toggles.first());
  }
  await press(list.getByTestId(`agent-open-${CONVERSATION_AGENT_ID}`).first());
  const textarea = page.getByTestId("composer-textarea");
  await textarea.waitFor({ state: "visible" });
  return textarea;
}

/** 刷新后的新页面（基线 b2）：找回原对话草稿后升到 b3 切回页面不自动刷新；清空找回的草稿后再切回页面仍自动刷新到 b3。 */
async function upgradeToB3WithoutDraft(
  page: Page,
  health: HealthRoute,
  callsAtPress: number,
  opts: { readonly draft: string; readonly copy: BannerCopy; readonly press: (button: Locator) => Promise<void> },
): Promise<boolean> {
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible" });
  // 新页面挂载时问过一次 /health（基线 b2）之后再打开原对话并切后台。
  await expect.poll(() => health.calls).toBeGreaterThan(callsAtPress);
  const textarea = await openRestoredConversation(page, opts.press);
  await expect.poll(() => textarea.inputValue(), { message: "draft restored verbatim after manual reload" }).toBe(opts.draft);

  await page.evaluate(`window[${JSON.stringify(MARKER)}] = true`);
  const callsBeforeBlockedB3 = health.calls;
  await switchAwayAndBack(page, health, "b3");
  await expect.poll(() => health.calls).toBeGreaterThan(callsBeforeBlockedB3);
  const banner = page.locator('[role="status"], [role="alert"]').filter({ hasText: opts.copy.text }).filter({ visible: true }).first();
  await banner.waitFor({ state: "visible" });
  expect(await readMarker(page), "no auto reload to b3 while restored draft is unsent").toBe(true);
  expect(await textarea.inputValue()).toBe(opts.draft);

  await textarea.fill("");
  expect(await textarea.inputValue()).toBe("");
  const loaded = page.waitForEvent("load");
  await switchAwayAndBack(page, health, "b3");
  await loaded;
  return readMarker(page);
}

it("#844 AC2（390×844 触屏、中文）：有中文草稿时切回页面 /health 回 b2 → 不刷新、草稿原样、顶上出提示条；手指 .tap() 刷新按钮 → 页面刷新、旧壳缓存清掉；AC4：之后再升到 b3 仍自动刷新", async () => {
  await withU19Board({ viewport: U19_MOBILE, locale: "zh-CN", touch: true }, async ({ page }) => {
    const health: HealthRoute = { buildId: "b1", calls: 0 };
    await routeHealth(page.context(), health);
    const opts = { draft: ZH_DRAFT, copy: ZH_COPY, press: (button: Locator) => button.tap() };
    const callsAtPress = await draftThenPressReload(page, health, opts);
    expect(await upgradeToB3WithoutDraft(page, health, callsAtPress, opts), "AC4: still auto reloads to b3").toBe(false);
  });
});

it("#844 AC2（1280×800 桌面、英文）：有草稿时切回页面 /health 回 b2 → 不刷新、草稿原样、顶上出英文提示条；鼠标点 Reload → 页面刷新、旧壳缓存清掉；AC4：之后再升到 b3 仍自动刷新", async () => {
  await withU19Board({ viewport: U19_DESKTOP, locale: "en" }, async ({ page }) => {
    const health: HealthRoute = { buildId: "b1", calls: 0 };
    await routeHealth(page.context(), health);
    const opts = { draft: EN_DRAFT, copy: EN_COPY, press: (button: Locator) => button.click() };
    const callsAtPress = await draftThenPressReload(page, health, opts);
    expect(await upgradeToB3WithoutDraft(page, health, callsAtPress, opts), "AC4: still auto reloads to b3").toBe(false);
  });
});
