import { formatPairingShortCode } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { horizontalOverflow, settleRendering } from "./board-offline-notice-test-fixture.ts";
import { openDevicePage, withPairingBoard } from "./board-pairing-page-test-fixture.ts";
import { boxOf } from "./board-shell-test-fixture.ts";
import {
  U15_DESKTOP,
  U15_MOBILE,
  U15_SAFE_BOTTOM_PX,
  U15_SAFE_TOP_PX,
  assertViewportMetaUnlocked,
  readBoardTailwindCheckedDirs,
  readFontSizePx,
  setMockVisualViewportHeight,
  setSafeAreaInsets,
  startPairingGateProxy,
} from "./board-u15-test-fixture.ts";

// #652（U15）配对页验收测试：补画 1-1（确认配对码、16px 输入框、中/EN 记忆、#613 安全区与键盘、1280×800 不回归）、
// 补画 1-2（配对中 / 配对成功）、补画 1-3（码过期直接换码重试且无双 alert）、iPhone Safari 引导页、Tailwind 清单。

const KEYBOARD_OPEN_HEIGHT = 520;
const SHORT_CODE_INPUT_NAME = /短码|配对码|short code|pairing code/iu;
const DEVICE_NAME_INPUT_NAME = /设备名|device name/iu;
const SUBMIT_BUTTON_NAME = /配对|重新配对|连接|提交|pair|retry|connect|submit/iu;
const PAIRING_PENDING_ZH_RE = /配对中|正在完成配对|正在配对/u;

const HeaderTopSchema = z.object({ top: z.number(), primaryTop: z.number() });
const VisibleAlertsSchema = z.object({
  totalCount: z.number(),
  inMainCount: z.number(),
  inMainTexts: z.array(z.string()),
});

async function readPairingHeaderTop(page: Page): Promise<z.infer<typeof HeaderTopSchema>> {
  await settleFrames(page);
  return HeaderTopSchema.parse(await page.evaluate(`(() => {
    const header = document.querySelector("header");
    if (header === null) throw new Error("missing pairing header");
    const r = header.getBoundingClientRect();
    const first = header.firstElementChild ?? header;
    return { top: r.top, primaryTop: first.getBoundingClientRect().top };
  })()`));
}

async function readVisibleAlerts(page: Page): Promise<z.infer<typeof VisibleAlertsSchema>> {
  return VisibleAlertsSchema.parse(await page.evaluate(`(() => {
    const shown = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    };
    const all = [...document.querySelectorAll('[role="alert"]')].filter(shown);
    const inMain = [...document.querySelectorAll('main [role="alert"]')].filter(shown);
    return {
      totalCount: all.length,
      inMainCount: inMain.length,
      inMainTexts: inMain.map((el) => el.innerText.replace(/\\s+/g, " ").trim()),
    };
  })()`));
}

async function installPairSuccessObserver(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const matches = () => /配对成功|\\bpaired\\b/iu.test(document.body.innerText);
    window.__orcaSawPairSuccess = matches();
    const obs = new MutationObserver(() => {
      if (matches()) {
        window.__orcaSawPairSuccess = true;
        obs.disconnect();
      }
    });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true });
  })()`);
}

async function enterBoardAfterSuccess(page: Page): Promise<void> {
  const boardList = page
    .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]')
    .filter({ visible: true })
    .first();
  await expect.poll(async () => {
    if (await boardList.isVisible()) return "board";
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll("button")].find((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && /进入看板|打开看板|继续|enter board|open board|continue/iu.test(el.innerText);
      });
      if (btn instanceof HTMLButtonElement) btn.click();
    })()`);
    return (await boardList.isVisible()) ? "board" : "waiting";
  }, { message: "配对成功后应自动或点按钮进入看板", timeout: 8_000 }).toBe("board");
}

async function isSwControlled(page: Page): Promise<boolean> {
  return z.boolean().parse(await page.evaluate("navigator.serviceWorker?.controller !== null"));
}

async function verifyMobileFormAndKeyboard(page: Page, origin: string): Promise<void> {
  await page.goto(`${origin}/`);
  const codeInput = page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
  const nameInput = page.getByRole("textbox", { name: DEVICE_NAME_INPUT_NAME });
  await codeInput.waitFor({ state: "visible", timeout: 5_000 });
  await nameInput.waitFor({ state: "visible", timeout: 5_000 });

  const localeBtn = page.locator("header").getByTestId("locale-toggle").filter({ visible: true }).first();
  await localeBtn.waitFor({ state: "visible", timeout: 5_000 });
  await localeBtn.click();
  await expect.poll(() => page.evaluate("document.documentElement.lang"), { timeout: 3_000 }).toBe("en");
  await page.reload();
  await page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME }).waitFor({ state: "visible", timeout: 5_000 });
  expect.soft(await page.evaluate("document.documentElement.lang"), "刷新后记住英文语言").toBe("en");
  await page.locator("header").getByTestId("locale-toggle").first().click();
  await expect.poll(() => page.evaluate("document.documentElement.lang"), { timeout: 3_000 }).toBe("zh-CN");

  expect.soft(await readFontSizePx(codeInput), "短码输入框字号 >= 16px").toBeGreaterThanOrEqual(16);
  expect.soft(await readFontSizePx(nameInput), "设备名输入框字号 >= 16px").toBeGreaterThanOrEqual(16);
  await assertViewportMetaUnlocked(page);

  await setSafeAreaInsets(page, U15_SAFE_TOP_PX, U15_SAFE_BOTTOM_PX);
  expect.soft(await horizontalOverflow(page), "390×844 注入安全区无横向溢出").toBeLessThanOrEqual(1);
  const header = await readPairingHeaderTop(page);
  expect.soft(header.top, `配对页头顶边（${header.top.toFixed(1)}px）在 59–79px`).toBeGreaterThanOrEqual(U15_SAFE_TOP_PX - 0.5);
  expect.soft(header.top, `配对页头顶边（${header.top.toFixed(1)}px）在 59–79px`).toBeLessThanOrEqual(U15_SAFE_TOP_PX + 20 + 0.5);

  await nameInput.click();
  await setMockVisualViewportHeight(page, KEYBOARD_OPEN_HEIGHT);
  const openBox = await boxOf(nameInput);
  expect.soft(openBox.top, "键盘弹起时聚焦输入框顶边在可见区内").toBeGreaterThanOrEqual(0);
  expect.soft(openBox.bottom, "键盘弹起时聚焦输入框底边在 520px 内").toBeLessThanOrEqual(KEYBOARD_OPEN_HEIGHT + 1);

  await page.evaluate("if (document.activeElement instanceof HTMLElement) document.activeElement.blur()");
  await setMockVisualViewportHeight(page, U15_MOBILE.height);
  expect.soft(await horizontalOverflow(page), "键盘收起后无横向溢出").toBeLessThanOrEqual(1);
  expect.soft(z.number().parse(await page.evaluate("window.scrollY")), "键盘收起后 scrollY 恢复").toBeLessThanOrEqual(1);
  const restored = await readPairingHeaderTop(page);
  expect(restored.top, "键盘收起后页头顶边恢复在 59–79px").toBeGreaterThanOrEqual(U15_SAFE_TOP_PX - 0.5);
}

it("#652 验收 5 & 6（补画 1-1 确认配对码、16px 输入框、中/EN、#613 安全区与键盘、桌面不回归、Tailwind 清单）", async () => {
  expect.soft(readBoardTailwindCheckedDirs(), "tailwind-checked-dirs.json 包含 pairing/exchange").toContain("pairing/exchange");

  await withPairingBoard(async (env) => {
    const mobile = await openDevicePage(env.browser, "iphone_standalone", { locale: "zh-CN", viewport: U15_MOBILE });
    try {
      await verifyMobileFormAndKeyboard(mobile.page, env.origin);
    } finally {
      await mobile.close();
    }

    const desktop = await openDevicePage(env.browser, "desktop_chrome", { locale: "zh-CN", viewport: U15_DESKTOP });
    try {
      await desktop.page.goto(`${env.origin}/`);
      const codeBox = await boxOf(desktop.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME }));
      const nameBox = await boxOf(desktop.page.getByRole("textbox", { name: DEVICE_NAME_INPUT_NAME }));
      const btnBox = await boxOf(desktop.page.getByRole("button", { name: SUBMIT_BUTTON_NAME }));
      expect.soft(await desktop.page.locator("header").getByTestId("locale-toggle").isVisible(), "桌面配对页头有中/EN").toBe(true);
      expect.soft(codeBox.left >= 0 && codeBox.right <= U15_DESKTOP.width + 0.5, "桌面短码输入框在视口内").toBe(true);
      expect.soft(nameBox.left >= 0 && nameBox.right <= U15_DESKTOP.width + 0.5, "桌面设备名输入框在视口内").toBe(true);
      expect.soft(btnBox.left >= 0 && btnBox.right <= U15_DESKTOP.width + 0.5, "桌面配对按钮在视口内").toBe(true);
      expect(await horizontalOverflow(desktop.page), "1280×800 配对页无横向溢出").toBeLessThanOrEqual(1);
    } finally {
      await desktop.close();
    }
  });
});

it("#652 验收 5（补画 1-2 配对中与配对成功）：拦住换码/SW 时呈现配对中且未进看板，完成后呈现配对成功再进入看板", async () => {
  await withPairingBoard(async (env) => {
    const proxy = await startPairingGateProxy(env.server.baseUrl);
    try {
      const pairing = await env.mintPairing();
      const target = await openDevicePage(env.browser, "iphone_standalone", { locale: "zh-CN", viewport: U15_MOBILE });
      try {
        proxy.holdExchange();
        proxy.holdSw();
        await target.page.goto(`${proxy.baseUrl}/`, { waitUntil: "domcontentloaded" });
        const codeInput = target.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
        await codeInput.waitFor({ state: "visible", timeout: 5_000 });
        await codeInput.fill(pairing.shortCode);
        await target.page.getByRole("button", { name: SUBMIT_BUTTON_NAME }).click();

        await expect.poll(() => proxy.exchangePendingCount(), { message: "换码请求已被拦住", timeout: 5_000 }).toBe(1);
        await settleRendering(target.page);
        expect.soft(await target.page.locator("body").innerText(), "拦住换码响应时显示配对中文案").toMatch(PAIRING_PENDING_ZH_RE);
        expect.soft(
          await target.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).count(),
          "换码未返回前不进入看板",
        ).toBe(0);

        proxy.releaseExchange();
        await expect.poll(() => proxy.exchangeOkCount(), { message: "换码已返回 200", timeout: 5_000 }).toBe(1);
        await settleRendering(target.page);
        expect.soft(await target.page.locator("body").innerText(), "等待 SW 接管时仍呈现配对中状态").toMatch(PAIRING_PENDING_ZH_RE);
        expect.soft(await isSwControlled(target.page), "前提：SW 尚未接管").toBe(false);
        expect.soft(
          await target.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).count(),
          "SW 未接管前不进入看板",
        ).toBe(0);

        await installPairSuccessObserver(target.page);
        proxy.releaseSw();
        await expect.poll(
          () => target.page.evaluate("Boolean(window.__orcaSawPairSuccess)"),
          { message: "换码并完成接管后页面应呈现「配对成功」状态", timeout: 5_000 },
        ).toBe(true);

        await enterBoardAfterSuccess(target.page);
        await expandCollapsedProjects(target.page);
        await target.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText("claude-live").waitFor({ state: "visible", timeout: 5_000 });
        expect(await isSwControlled(target.page), "进入看板后已由 Service Worker 接管").toBe(true);
      } finally {
        await target.close();
      }
    } finally {
      await proxy.close();
    }
  });
});

it("#652 验收 5（补画 1-3 码过期/无效与直接换码重试）：过期码留在表单页且页内单个 role=alert，直接替换有效短码可完成配对进看板", async () => {
  await withPairingBoard(async (env) => {
    const expired = await env.mintPairing();
    env.advanceClock(10 * 60_000);

    const target = await openDevicePage(env.browser, "iphone_standalone", { locale: "zh-CN", viewport: U15_MOBILE });
    try {
      await target.page.goto(`${env.origin}/`);
      const codeInput = target.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
      await codeInput.waitFor({ state: "visible", timeout: 5_000 });
      await codeInput.fill(formatPairingShortCode(expired.shortCode));
      await target.page.getByRole("button", { name: SUBMIT_BUTTON_NAME }).click();

      await expect.poll(async () => (await readVisibleAlerts(target.page)).inMainCount, {
        message: "配对页内（main 中）应显示 role=alert 错误提示",
        timeout: 5_000,
      }).toBe(1);
      const alerts = await readVisibleAlerts(target.page);
      expect.soft(alerts.totalCount, "不与顶栏重复出现两个 alert").toBe(1);
      expect.soft(alerts.inMainTexts.join(" "), "错误提示说明码已过期或无效").toMatch(/过期|无效|不对/u);
      expect.soft(await codeInput.isVisible(), "提交过期码后留在配对表单页").toBe(true);
      expect.soft(await codeInput.isEditable(), "短码输入框仍可直接编辑").toBe(true);
      expect.soft(await horizontalOverflow(target.page), "码过期状态下 390×844 无横向溢出").toBeLessThanOrEqual(1);

      const fresh = await env.mintPairing();
      await codeInput.fill(formatPairingShortCode(fresh.shortCode));
      await target.page.getByRole("button", { name: SUBMIT_BUTTON_NAME }).click();
      await enterBoardAfterSuccess(target.page);
      await expandCollapsedProjects(target.page);
      await target.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText("claude-live").waitFor({ state: "visible", timeout: 5_000 });
    } finally {
      await target.close();
    }
  });
});

it("#652 验收 5（iPhone 非主屏幕 Safari 引导页）：390×844 显示先添加到主屏幕引导与中/EN 页头、安全区无横向溢出、不消耗 #code=", async () => {
  await withPairingBoard(async (env) => {
    const pairing = await env.mintPairing();
    const target = await openDevicePage(env.browser, "iphone_safari", { locale: "zh-CN", viewport: U15_MOBILE });
    try {
      await target.page.goto(`${env.origin}/#code=${encodeURIComponent(pairing.code)}`);
      await target.page.locator("main").waitFor({ state: "visible", timeout: 5_000 });
      await settleRendering(target.page);

      expect.soft(await target.page.locator("main").innerText(), "显示先添加到主屏幕引导").toMatch(/先添加到主屏幕|主屏幕/u);
      const localeBtn = target.page.locator("header").getByTestId("locale-toggle").filter({ visible: true }).first();
      await localeBtn.waitFor({ state: "visible", timeout: 5_000 });

      await setSafeAreaInsets(target.page, U15_SAFE_TOP_PX, U15_SAFE_BOTTOM_PX);
      expect.soft(await horizontalOverflow(target.page), "390×844 引导页无横向溢出").toBeLessThanOrEqual(1);
      const header = await readPairingHeaderTop(target.page);
      expect.soft(header.top, `引导页头顶边（${header.top.toFixed(1)}px）在 59–79px`).toBeGreaterThanOrEqual(U15_SAFE_TOP_PX - 0.5);
      expect.soft(header.top, `引导页头顶边（${header.top.toFixed(1)}px）在 59–79px`).toBeLessThanOrEqual(U15_SAFE_TOP_PX + 20 + 0.5);

      await localeBtn.click();
      await expect.poll(() => target.page.evaluate("document.documentElement.lang"), { timeout: 3_000 }).toBe("en");
      expect.soft(await target.page.locator("main").innerText(), "切英文后显示 Add to Home Screen 引导").toMatch(/home screen/iu);
      expect.soft(target.exchangeRequests(), "引导页不调换码接口").toEqual([]);

      const direct = await env.exchangeCodeDirect(pairing.code);
      expect(direct.status, "后台一次性码未被消耗，直接换码仍回 200").toBe(200);
    } finally {
      await target.close();
    }
  });
});
