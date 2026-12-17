import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { horizontalOverflow } from "./board-offline-notice-test-fixture.ts";
import { openDevicePage, withPairingBoard } from "./board-pairing-page-test-fixture.ts";
import { waitForSignedIn } from "./board-pwa-shell-test-fixture.ts";

// #577 验收标准第 8、9 条：
// - 第 8 条：假 tailscale 报 m1.tailnet.example.，浏览器把该域名解析到本机，用该域名打开看板完成配对并看到 AI 列表。
// - 第 9 条：390px、360px 宽度下中英文配对页（短码输入页和主屏幕引导页）能用、无横向滚动、文案按语言走词典。

const HAN_RE = /\p{Script=Han}/u;
const SHORT_CODE_INPUT_NAME = /短码|配对码|short code|pairing code/iu;
const DEVICE_NAME_INPUT_NAME = /设备名|device name/iu;
const SUBMIT_BUTTON_NAME = /配对|连接|提交|pair|connect|submit/iu;
const FAKE_TS_DNS_NAME = "m1.tailnet.example.";

async function expectFitsViewport(locator: Locator, width: number, label: string): Promise<void> {
  await locator.waitFor({ state: "visible", timeout: 5_000 });
  const box = await locator.boundingBox();
  expect(box, `${label}：有可见尺寸`).not.toBeNull();
  if (box === null) return;
  expect(box.x, `${label}：左沿在屏幕内`).toBeGreaterThanOrEqual(-0.5);
  expect(box.x + box.width, `${label}：右沿在屏幕内`).toBeLessThanOrEqual(width + 0.5);
}

async function checkNarrowShortCodeView(
  page: Page,
  origin: string,
  width: number,
  locale: "zh-CN" | "en",
): Promise<number> {
  const tag = `${String(width)}px ${locale} 短码页`;
  await page.goto(`${origin}/`);
  const codeInput = page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
  const nameInput = page.getByRole("textbox", { name: DEVICE_NAME_INPUT_NAME });
  const submitButton = page.getByRole("button", { name: SUBMIT_BUTTON_NAME });

  await expectFitsViewport(codeInput, width, `${tag} 短码输入框`);
  await expectFitsViewport(nameInput, width, `${tag} 设备名输入框`);
  await expectFitsViewport(submitButton, width, `${tag} 提交按钮`);
  await codeInput.click({ trial: true, timeout: 2_000 });
  await submitButton.click({ trial: true, timeout: 2_000 });

  expect(await horizontalOverflow(page), `${tag}：无横向滚动`).toBeLessThanOrEqual(1);
  const mainText = await page.locator("main").innerText();
  expect(HAN_RE.test(mainText), `${tag}：文案按语言走词典`).toBe(locale === "zh-CN");

  await codeInput.fill("2345-6789");
  await submitButton.click();
  const alert = page.locator('[role="alert"]').first();
  await expectFitsViewport(alert, width, `${tag} 错误提示`);
  return horizontalOverflow(page);
}

async function checkNarrowGuideView(
  page: Page,
  origin: string,
  code: string,
  width: number,
  locale: "zh-CN" | "en",
): Promise<number> {
  const tag = `${String(width)}px ${locale} 主屏幕引导页`;
  await page.goto(`${origin}/#code=${encodeURIComponent(code)}`);
  await page.locator("main").waitFor({ state: "visible", timeout: 5_000 });
  const expectedGuide = locale === "zh-CN" ? /主屏幕/u : /home screen/iu;
  await expect.poll(() => page.locator("main").innerText(), {
    message: `${tag}：显示加到主屏幕引导`,
    timeout: 5_000,
  }).toMatch(expectedGuide);
  const mainText = await page.locator("main").innerText();
  expect(HAN_RE.test(mainText), `${tag}：文案按语言走词典`).toBe(locale === "zh-CN");
  return horizontalOverflow(page);
}

it("第 8 条：假 tailscale 报 m1.tailnet.example.，浏览器经该域名解析到本机打开看板完成配对并看到 AI 列表", async () => {
  await withPairingBoard(
    async (env) => {
      const pairing = await env.mintPairing();
      const shortTarget = await openDevicePage(env.browser, "iphone_standalone", { locale: "zh-CN" });
      try {
        const shellRes = await shortTarget.page.goto(`${env.origin}/`);
        expect(shellRes?.status(), "经 m1.tailnet.example 打开看板外壳返回 200").toBe(200);
        const codeInput = shortTarget.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
        await codeInput.waitFor({ state: "visible", timeout: 5_000 });
        await codeInput.fill(pairing.shortCode);
        await shortTarget.page.getByRole("button", { name: SUBMIT_BUTTON_NAME }).click();

        await waitForSignedIn(shortTarget.page);
        await expandCollapsedProjects(shortTarget.page);
        await shortTarget.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText("claude-live").waitFor({ state: "visible" });
        await shortTarget.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText("agy-wait").waitFor({ state: "visible" });
        expect(new URL(shortTarget.page.url()).hostname, "在 m1.tailnet.example 域名下完成配对").toBe("m1.tailnet.example");
        expect(
          z.boolean().parse(await shortTarget.page.evaluate("navigator.serviceWorker?.controller !== null")),
          "经 Tailscale 域名配对进看板后已由 Service Worker 接管",
        ).toBe(true);
      } finally {
        await shortTarget.close();
      }

      const code = await env.mintCode();
      const hashTarget = await openDevicePage(env.browser, "desktop_chrome", { locale: "zh-CN" });
      try {
        await hashTarget.page.goto(`${env.origin}/#code=${encodeURIComponent(code)}`);
        await waitForSignedIn(hashTarget.page);
        await expandCollapsedProjects(hashTarget.page);
        await hashTarget.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText("claude-live").waitFor({ state: "visible" });
        expect(new URL(hashTarget.page.url()).hostname, "桌面经 m1.tailnet.example 自动配对").toBe("m1.tailnet.example");
        expect(new URL(hashTarget.page.url()).hash, "地址栏去掉了 #code=").toBe("");
      } finally {
        await hashTarget.close();
      }
    },
    { tailscaleDnsName: FAKE_TS_DNS_NAME },
  );
});

it.each([
  { width: 390, height: 844 },
  { width: 360, height: 740 },
])("第 9 条：$width px 宽度下中英文配对页（短码页与主屏幕引导页）能用且无横向滚动", async (viewport) => {
  await withPairingBoard(async (env) => {
    for (const locale of ["zh-CN", "en"] as const) {
      env.advanceClock(1_100);
      const shortTarget = await openDevicePage(env.browser, "iphone_standalone", { locale, viewport });
      try {
        const overflow = await checkNarrowShortCodeView(shortTarget.page, env.origin, viewport.width, locale);
        expect(overflow, `${String(viewport.width)}px ${locale} 短码页出现错误后无横向滚动`).toBeLessThanOrEqual(1);
      } finally {
        await shortTarget.close();
      }

      const pairing = await env.mintPairing();
      const guideTarget = await openDevicePage(env.browser, "iphone_safari", { locale, viewport });
      try {
        const overflow = await checkNarrowGuideView(guideTarget.page, env.origin, pairing.code, viewport.width, locale);
        expect(overflow, `${String(viewport.width)}px ${locale} 主屏幕引导页无横向滚动`).toBeLessThanOrEqual(1);
      } finally {
        await guideTarget.close();
      }
    }
  });
});
