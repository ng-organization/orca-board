// 验收测试：#765（#763 第 2 张）终端画面能直接输入。本文件管第 3 条：iPhone 常见坑检查
// （对照 dev-trial/prompts/iphone-pitfalls.md 坑 #1、#3、#4、#7；手机 390×844 触屏，全部用手指 .tap() 和触摸滑动）。
// 第 1 条在 board-terminal-input.mobile.e2e.test.ts（要工人提供的 data-testid 和字节约定见它开头），第 2 条在 board-terminal-input.e2e.test.ts。
//
// 只测外面看得到的行为：元素的计算字号、几何位置（getBoundingClientRect）、命中测试（elementFromPoint）、页面横向滚动宽度，
// 以及假 herdr-core 附着通道上实际收到的字节。安全区用注入 --space-safe-bottom 模拟（34px = 有底部横条的 iPhone），
// 软键盘用改 visualViewport 高度模拟（可视高度 520px，布局视口不变，跟 iOS 一样）。
// 「底部空白」= 终端画面内容区（terminal-live-screen 所在容器的内容框）底边以下、不放常用键的竖向空间之和：
//   有常用键条时 =（最上一个常用键顶边 − 内容区底边）+（可视区底边 − 最下一个常用键底边）；没有时 = 可视区底边 − 内容区底边。
//
// 真机核对项（测试里测不了，判单时交负责人转对接在 iPhone 上看）：
//   1. 加到主屏幕的独立窗口里（坑 #2），真实系统软键盘弹起/收起时常用键条跟着贴住键盘顶边，状态栏与页头不重叠、底下不空一块；
//   2. 真实 iOS 中文拼音输入法候选条与常用键条不互相遮挡，选字上屏只进一次（坑 #5 相关：系统自己的选字/拷贝菜单网页关不掉）；
//   3. 长按终端画面选字时系统拷贝菜单出现，常用键条与输入代理不抢走选区、不弹出多余的键盘；
//   4. 轻触常用键时 iOS 键盘不闪退、不收起，连续轻触方向键没有 300ms 延迟或双击放大。
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  KEYBOARD_VIEWPORT_HEIGHT, PHONE, SHELL, barKey, focusTerminal, inputProxyHasFocus, openShellScreen, typedInto, withInputBoard,
} from "./board-terminal-input-test-fixture.ts";
import { dispatchRealTouchSwipe, isMobileDrawerOpen } from "./board-swipe-open-drawer-test-fixture.ts";
import type { Page } from "playwright-core";

const SAFE_BOTTOM_PX = 34;
const KEY_SELECTOR = '[data-testid^="terminal-key-"]:not([data-testid="terminal-key-bar"])';

const FontSchema = z.object({ proxies: z.number(), fields: z.array(z.object({ what: z.string(), px: z.number() })) });
const BottomSchema = z.object({ blank: z.number(), keys: z.number() });
const BarSchema = z.object({
  barTop: z.number(), barBottom: z.number(), keysBottom: z.number(), covered: z.array(z.string()), hit: z.number(),
  docOverflow: z.number(), bodyOverflow: z.number(),
});

async function setSafeBottom(page: Page, px: number): Promise<void> {
  await page.evaluate(`document.documentElement.style.setProperty("--space-safe-bottom", "${String(px)}px")`);
  await settleFrames(page);
}

/** Computed font sizes of the input proxy and of every editable element inside the terminal screen and the key bar. */
async function editableFonts(page: Page): Promise<z.infer<typeof FontSchema>> {
  return FontSchema.parse(await page.evaluate(`(() => {
    const scopes = [...document.querySelectorAll('[data-testid="terminal-screen-view"], [data-testid="terminal-key-bar"]')];
    const editable = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
    const set = new Set(document.querySelectorAll('[data-testid="terminal-input-proxy"]'));
    for (const scope of scopes) for (const el of scope.querySelectorAll(editable)) set.add(el);
    for (const el of [...set]) for (const inner of el.querySelectorAll(editable)) set.add(inner);
    const fields = [...set].map((el) => ({ what: el.outerHTML.slice(0, 120), px: Number.parseFloat(getComputedStyle(el).fontSize) }));
    return { proxies: document.querySelectorAll('[data-testid="terminal-input-proxy"]').length, fields };
  })()`));
}

const PAGE_HELPERS = `
  const visibleHeight = () => window.visualViewport ? window.visualViewport.height : window.innerHeight;
  const keys = () => [...document.querySelectorAll('${KEY_SELECTOR}')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
  const contentBottom = () => {
    const holder = document.querySelector('[data-testid="terminal-live-screen"]').parentElement;
    const style = getComputedStyle(holder);
    return holder.getBoundingClientRect().bottom - Number.parseFloat(style.paddingBottom) - Number.parseFloat(style.borderBottomWidth);
  };`;

/** The vertical blank below the terminal content area that holds no keys (see the header comment). */
async function bottomBlank(page: Page): Promise<z.infer<typeof BottomSchema>> {
  await settleFrames(page);
  return BottomSchema.parse(await page.evaluate(`(() => {${PAGE_HELPERS}
    const rects = keys().map((el) => el.getBoundingClientRect());
    if (rects.length === 0) return { blank: visibleHeight() - contentBottom(), keys: 0 };
    const top = Math.min(...rects.map((r) => r.top)), bottom = Math.max(...rects.map((r) => r.bottom));
    return { blank: (top - contentBottom()) + (visibleHeight() - bottom), keys: rects.length };
  })()`));
}

/** Where the key bar sits, which on-screen keys another element covers, and the page's horizontal overflow. */
async function barGeometry(page: Page): Promise<z.infer<typeof BarSchema>> {
  await settleFrames(page);
  return BarSchema.parse(await page.evaluate(`(() => {${PAGE_HELPERS}
    const bar = document.querySelector('[data-testid="terminal-key-bar"]').getBoundingClientRect();
    const onScreen = keys().filter((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth; });
    const covered = onScreen.filter((el) => {
      const r = el.getBoundingClientRect(), top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return top === null || !(el === top || el.contains(top));
    }).map((el) => el.getAttribute("data-testid"));
    const doc = document.documentElement, body = document.body;
    return {
      barTop: bar.top, barBottom: bar.bottom, keysBottom: Math.max(...keys().map((el) => el.getBoundingClientRect().bottom)),
      covered, hit: onScreen.length, docOverflow: doc.scrollWidth - doc.clientWidth, bodyOverflow: body.scrollWidth - window.innerWidth,
    };
  })()`));
}

it("第 3 条（坑 #1）：手机打开终端画面并轻触后，terminal-input-proxy 和终端画面、常用键条里所有可输入元素的计算字号都 ≥ 16px（防 iOS 一点就整页放大）", async () => {
  await withInputBoard("phone", async (board) => {
    await openShellScreen(board, "ti765-font-ready");
    await focusTerminal(board);
    const fonts = await editableFonts(board.page);
    expect(fonts.proxies, "页面上有 terminal-input-proxy").toBeGreaterThanOrEqual(1);
    for (const field of fonts.fields) expect(field.px, `可输入元素字号 ≥ 16px：${field.what}`).toBeGreaterThanOrEqual(16);
  });
});

it("第 3 条（坑 #3）：注入底部安全区 34px，键盘收起时终端画面底部只让一次安全区（比 0px 时只多 34px，不与 .terminal-screen-body 叠出双份）；键盘弹起后常用键条贴住键盘、不再让安全区", async () => {
  await withInputBoard("phone", async (board) => {
    const { page } = board;
    await openShellScreen(board, "ti765-safe-ready");
    await setSafeBottom(page, 0);
    const closedNoSafe = await bottomBlank(page);
    await setSafeBottom(page, SAFE_BOTTOM_PX);
    const closedSafe = await bottomBlank(page);
    const extra = closedSafe.blank - closedNoSafe.blank;
    expect(extra, `键盘收起时安全区让了 ${extra.toFixed(1)}px（应正好 34px：没让是 0，叠了两层是 68）`).toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 1.5);
    expect(extra, `键盘收起时安全区让了 ${extra.toFixed(1)}px（应正好 34px：没让是 0，叠了两层是 68）`).toBeLessThanOrEqual(SAFE_BOTTOM_PX + 1.5);

    await focusTerminal(board);
    await page.getByTestId("terminal-key-bar").waitFor({ state: "visible", timeout: 3_000 });
    const open = await bottomBlank(page);
    expect(open.keys, "键盘弹起后常用键条上有键").toBeGreaterThan(0);
    const geo = await barGeometry(page);
    expect(KEYBOARD_VIEWPORT_HEIGHT - geo.keysBottom, `键盘弹起后最下一排键底边离键盘顶 ${(KEYBOARD_VIEWPORT_HEIGHT - geo.keysBottom).toFixed(1)}px，不夹 34px 安全区`).toBeLessThan(SAFE_BOTTOM_PX);
  });
});

it("第 3 条（坑 #4）：模拟软键盘弹起（可视高度 520px），键盘开着时终端持续输出多行新内容，常用键条始终紧贴 520px 可视区底边、不被遮挡、没掉到键盘后面，整页零横向溢出，键还能轻触送字", async () => {
  await withInputBoard("phone", async (board) => {
    const { page, core } = board;
    await setSafeBottom(page, SAFE_BOTTOM_PX);
    await openShellScreen(board, "ti765-kb-ready");
    await focusTerminal(board);
    await page.getByTestId("terminal-key-bar").waitFor({ state: "visible", timeout: 3_000 });
    for (let round = 0; round < 4; round += 1) {
      const lines = [...Array(40).keys()].map((i) => `ti765-kb-r${String(round)}-line-${String(i).padStart(2, "0")} ${"x".repeat(i * 4)}`);
      core.write(SHELL.address, `${lines.join("\r\n")}\r\n`);
      await page.getByTestId("terminal-live-screen").filter({ hasText: `ti765-kb-r${String(round)}-line-39` }).waitFor({ state: "attached", timeout: 3_000 });
      const geo = await barGeometry(page);
      const label = `第 ${String(round + 1)} 轮输出后`;
      expect(geo.barBottom, `${label}常用键条底边（${geo.barBottom.toFixed(1)}px）不超出 520px 可视区`).toBeLessThanOrEqual(KEYBOARD_VIEWPORT_HEIGHT + 1);
      expect(geo.barBottom, `${label}常用键条底边（${geo.barBottom.toFixed(1)}px）紧贴 520px 可视区底边`).toBeGreaterThanOrEqual(KEYBOARD_VIEWPORT_HEIGHT - 4);
      expect(geo.barTop, `${label}常用键条顶边在屏幕内`).toBeGreaterThanOrEqual(0);
      expect(geo.hit, `${label}屏幕内能看到常用键`).toBeGreaterThan(0);
      expect(geo.covered, `${label}屏幕内的常用键没被别的元素盖住`).toEqual([]);
      expect(Math.max(geo.docOverflow, geo.bodyOverflow), `${label}整页零横向溢出`).toBeLessThanOrEqual(0);
      expect(await inputProxyHasFocus(page), `${label}焦点仍在 terminal-input-proxy（键盘不收起）`).toBe(true);
    }
    const from = board.recorder.offset(SHELL.address);
    await barKey(page, "enter").tap();
    expect(await typedInto(board, SHELL.address, from, "\r", 1_500), "输出撑高画面后轻触 Enter 仍送出 \\r").toBe("\r");
  });
});

it("第 3 条（坑 #7）：手机上横向轻扫常用键条和终端画面（往右扫、往左扫），都不会误拉出左侧对话列表", async () => {
  await withInputBoard("phone", async (board) => {
    const { page } = board;
    await openShellScreen(board, "ti765-swipe-ready");
    await focusTerminal(board);
    const bar = await page.getByTestId("terminal-key-bar").boundingBox({ timeout: 3_000 });
    const screen = await page.getByTestId("terminal-live-screen").boundingBox();
    if (bar === null || screen === null) throw new Error("terminal-key-bar or terminal-live-screen has no box");
    const barY = bar.y + bar.height / 2;
    const screenY = screen.y + Math.min(screen.height / 2, 120);
    const swipes = [
      { where: "常用键条往右扫", fromX: 30, fromY: barY, toX: PHONE.width - 30, toY: barY + 2 },
      { where: "常用键条往左扫", fromX: PHONE.width - 30, fromY: barY, toX: 30, toY: barY + 2 },
      { where: "终端画面往右扫", fromX: 30, fromY: screenY, toX: PHONE.width - 30, toY: screenY + 2 },
    ];
    for (const swipe of swipes) {
      await dispatchRealTouchSwipe(page, swipe);
      expect(await isMobileDrawerOpen(page), `${swipe.where}不拉出对话列表`).toBe(false);
    }
  });
});
