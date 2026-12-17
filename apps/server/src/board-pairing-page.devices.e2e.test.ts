import { expect, it } from "vitest";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { settleRendering } from "./board-offline-notice-test-fixture.ts";
import {
  openDevicePage,
  withPairingBoard,
  type DeviceProfileId,
} from "./board-pairing-page-test-fixture.ts";
import { waitForSignedIn } from "./board-pwa-shell-test-fixture.ts";

// #577 验收标准第 1、2、3 条：
// - 第 1 条：iPhone / iPad Safari（触屏、非主屏幕，iPad 浏览器标识为 Mac）带 #code= 打开：显示加到主屏幕引导、不调换码接口、后台码仍有效。
// - 第 2 条：从主屏幕打开的 iPhone（display-mode: standalone）：显示短码输入框，输入小写带短横线的短码进看板。
// - 第 3 条：安卓和电脑带 #code= 打开直接进看板并去掉 #code=；不带码时显示短码输入框。

const SHORT_CODE_INPUT_NAME = /短码|配对码|short code|pairing code/iu;
const SUBMIT_BUTTON_NAME = /配对|连接|提交|pair|connect|submit/iu;
const A2HS_GUIDE_ZH = /主屏幕/u;
const A2HS_ACTION_ZH = /分享|添加/u;

function formatLowerHyphenShortCode(shortCode: string): string {
  return `${shortCode.slice(0, 4).toLowerCase()}-${shortCode.slice(4).toLowerCase()}`;
}

it("第 1 条：模拟 iPhone 和 iPad Safari（非主屏幕）打开带 #code= 的地址，显示加到主屏幕引导、不调换码接口、后台码仍有效", async () => {
  await withPairingBoard(async (env) => {
    const profiles: readonly { readonly id: DeviceProfileId; readonly label: string }[] = [
      { id: "iphone_safari", label: "iPhone Safari" },
      { id: "ipad_safari", label: "iPad Safari（Mac 浏览器标识 + 触屏）" },
    ];

    for (const profile of profiles) {
      const pairing = await env.mintPairing();
      const target = await openDevicePage(env.browser, profile.id, { locale: "zh-CN" });
      try {
        await target.page.goto(`${env.origin}/#code=${encodeURIComponent(pairing.code)}`);
        await target.page.locator("main").waitFor({ state: "visible" });
        await settleRendering(target.page);

        const mainText = await target.page.locator("main").innerText();
        expect(mainText, `${profile.label}：显示加到主屏幕的引导`).toMatch(A2HS_GUIDE_ZH);
        expect(mainText, `${profile.label}：说明怎么点分享/添加到主屏幕`).toMatch(A2HS_ACTION_ZH);
        expect(
          await target.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().isVisible(),
          `${profile.label}：不进看板`,
        ).toBe(false);
        expect(target.exchangeRequests(), `${profile.label}：没有调换码接口`).toEqual([]);

        const direct = await env.exchangeCodeDirect(pairing.code);
        expect(direct.status, `${profile.label}：后台的一次性码没被消耗，直接换码仍回 200`).toBe(200);
      } finally {
        await target.close();
      }
    }
  });
});

it("第 2 条：模拟从主屏幕打开的 iPhone（display-mode: standalone）显示短码输入框，输入小写带短横线的短码进看板", async () => {
  await withPairingBoard(async (env) => {
    const pairing = await env.mintPairing();
    const target = await openDevicePage(env.browser, "iphone_standalone", { locale: "zh-CN" });
    try {
      await target.page.goto(`${env.origin}/`);
      const codeInput = target.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
      await codeInput.waitFor({ state: "visible", timeout: 5_000 });
      await codeInput.fill(formatLowerHyphenShortCode(pairing.shortCode));
      await target.page.getByRole("button", { name: SUBMIT_BUTTON_NAME }).click();

      await waitForSignedIn(target.page);
      await expandCollapsedProjects(target.page);
      await target.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText("claude-live").waitFor({ state: "visible" });
      expect(
        target.exchangeRequests().some((req) => req.body.includes('"short_code"')),
        "通过短码换凭证",
      ).toBe(true);
    } finally {
      await target.close();
    }
  });
});

it("第 3 条：模拟安卓和电脑打开带 #code= 的地址直接进看板并去掉 #code=，不带码时显示短码输入框", async () => {
  await withPairingBoard(async (env) => {
    const profiles: readonly { readonly id: DeviceProfileId; readonly label: string }[] = [
      { id: "android_chrome", label: "安卓手机" },
      { id: "desktop_chrome", label: "电脑浏览器" },
    ];

    for (const profile of profiles) {
      const noCodeTarget = await openDevicePage(env.browser, profile.id, { locale: "zh-CN" });
      try {
        await noCodeTarget.page.goto(`${env.origin}/`);
        await noCodeTarget.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME }).waitFor({
          state: "visible",
          timeout: 5_000,
        });
      } finally {
        await noCodeTarget.close();
      }

      const code = await env.mintCode();
      const target = await openDevicePage(env.browser, profile.id, { locale: "zh-CN" });
      try {
        await target.page.goto(`${env.origin}/#code=${encodeURIComponent(code)}`);
        await waitForSignedIn(target.page);
        await expandCollapsedProjects(target.page);
        await target.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText("claude-live").waitFor({ state: "visible" });
        expect(new URL(target.page.url()).hash, `${profile.label}：地址栏里不再有 #code=`).toBe("");
        expect(target.page.url(), `${profile.label}：完整地址里不含 #code=`).not.toContain("#code=");
      } finally {
        await target.close();
      }
    }
  });
});
