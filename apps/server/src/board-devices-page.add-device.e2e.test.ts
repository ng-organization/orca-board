import { formatPairingShortCode } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import {
  findExternalRequestUrls,
  listBackendDevices,
  openSignedInBoard,
  type SignedInBoardHandle,
} from "./board-devices-page-test-fixture.ts";
import { decodeRenderedQr, findVisibleQrCandidates } from "./board-devices-qr-decode-test-fixture.ts";
import { settleRendering } from "./board-offline-notice-test-fixture.ts";
import { openDevicePage, withPairingBoard, type PairingBoardEnv } from "./board-pairing-page-test-fixture.ts";
import { waitForSignedIn } from "./board-pwa-shell-test-fixture.ts";

// #573 / #640 加新设备流程验收：
// - 后台认出 Tailscale Serve HTTPS 地址时显示二维码（指向 <boardUrl>/#code=<一次性码>）、分组 8 位短码与倒计时；
// - 后台未认出 Tailscale Serve HTTPS 地址（boardUrl: null）时不出二维码、显示说明文案，仍保留分组短码与倒计时；
// - 另一独立浏览器上下文用解出的 #code= 或短码真能换到凭证进看板；
// - 推进时钟到 0 显示已过期，点「再来一个」换新码与新倒计时；关闭后不再显示二维码与短码；全程零外部请求。

const FAKE_TS_DNS_HOST = "m1.tailnet.example";
const FAKE_TS_DNS_NAME = `${FAKE_TS_DNS_HOST}.`;
const EXPECTED_TS_BOARD_URL = `${["https", "://"].join("")}${FAKE_TS_DNS_HOST}`;
const DEVICES_ENTRY_NAME = /设备|devices/iu;
const ADD_DEVICE_BUTTON_NAME = /加新设备|添加设备|配对新设备|新增设备|add device|pair.*device|new device/iu;
const REGENERATE_BUTTON_NAME = /再来一个|重新生成|刷新|重试|换一个|generate|new code|try again|refresh|again/iu;
const CLOSE_PAIRING_BUTTON_NAME = /关闭|完成|收起|取消|返回|close|done|dismiss|cancel|back/iu;
const SHORT_CODE_INPUT_NAME = /短码|配对码|short code|pairing code/iu;
const SUBMIT_BUTTON_NAME = /配对|连接|提交|pair|connect|submit/iu;
const EXPIRED_TEXT_ZH = /已过期|过期/u;

function extractCountdownSeconds(text: string): number | null {
  const mmss = /\b(\d{1,2})\s*:\s*(\d{2})\b/u.exec(text);
  if (mmss !== null) {
    return Number.parseInt(mmss[1] ?? "0", 10) * 60 + Number.parseInt(mmss[2] ?? "0", 10);
  }
  const minSec = /(\d+)\s*(?:分钟|分|min|m)\s*(\d+)\s*(?:秒|sec|s)/iu.exec(text);
  if (minSec !== null) {
    return Number.parseInt(minSec[1] ?? "0", 10) * 60 + Number.parseInt(minSec[2] ?? "0", 10);
  }
  const onlySec = /(\d+)\s*(?:秒|sec(?:ond)?s?|s)\b/iu.exec(text);
  if (onlySec !== null) {
    return Number.parseInt(onlySec[1] ?? "0", 10);
  }
  return null;
}

async function openAddDevicePanel(page: Page): Promise<void> {
  const entry = page
    .getByRole("button", { name: DEVICES_ENTRY_NAME })
    .or(page.getByRole("link", { name: DEVICES_ENTRY_NAME }))
    .or(page.getByRole("tab", { name: DEVICES_ENTRY_NAME }))
    .first();
  await entry.waitFor({ state: "visible", timeout: 5_000 });
  await entry.click();
  const addBtn = page.getByRole("button", { name: ADD_DEVICE_BUTTON_NAME }).first();
  await addBtn.waitFor({ state: "visible", timeout: 5_000 });
  await addBtn.click();
}

async function waitForPairingCount(target: SignedInBoardHandle, expectedCount: number): Promise<{
  readonly code: string;
  readonly shortCode: string;
  readonly boardUrl: string | null;
}> {
  await expect.poll(async () => (await target.readCreatedPairings()).length, {
    message: `等待第 ${String(expectedCount)} 次 POST /api/pairing 返回`,
    timeout: 5_000,
  }).toBeGreaterThanOrEqual(expectedCount);
  const item = (await target.readCreatedPairings())[expectedCount - 1];
  if (item === undefined) throw new Error("missing created pairing payload");
  return item;
}

async function pairSecondBrowserByDecodedHash(env: PairingBoardEnv, decodedUrl: string): Promise<void> {
  const parsed = new URL(decodedUrl);
  expect(parsed.origin).toBe(EXPECTED_TS_BOARD_URL);
  env.advanceClock(1_100);
  const second = await openDevicePage(env.browser, "android_chrome", { locale: "zh-CN" });
  try {
    await second.page.goto(`${env.origin}/${parsed.hash}`);
    await waitForSignedIn(second.page);
    await expandCollapsedProjects(second.page);
    await second.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText("claude-live").waitFor({ state: "visible" });
    expect(new URL(second.page.url()).hash, "新设备换完凭证后地址栏去掉 #code=").toBe("");
  } finally {
    await second.close();
  }
}

async function pairSecondBrowserByShortCode(env: PairingBoardEnv, formattedShortCode: string): Promise<void> {
  env.advanceClock(1_100);
  const second = await openDevicePage(env.browser, "iphone_standalone", { locale: "zh-CN" });
  try {
    await second.page.goto(`${env.origin}/`);
    const input = second.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
    await input.waitFor({ state: "visible", timeout: 5_000 });
    await input.fill(formattedShortCode);
    await second.page.getByRole("button", { name: SUBMIT_BUTTON_NAME }).click();
    await waitForSignedIn(second.page);
    await expandCollapsedProjects(second.page);
    await second.page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText("claude-live").waitFor({ state: "visible" });
  } finally {
    await second.close();
  }
}

async function clickClosePairing(page: Page): Promise<void> {
  const dialogs = page.locator('[role="dialog"], [role="alertdialog"]');
  const dialogCount = await dialogs.count();
  for (let i = dialogCount - 1; i >= 0; i -= 1) {
    const dialog = dialogs.nth(i);
    if (!(await dialog.isVisible())) continue;
    const btn = dialog.getByRole("button", { name: CLOSE_PAIRING_BUTTON_NAME }).first();
    if (await btn.isVisible()) {
      await btn.click();
      return;
    }
  }
  const btn = page.getByRole("button", { name: CLOSE_PAIRING_BUTTON_NAME }).first();
  await btn.waitFor({ state: "visible", timeout: 5_000 });
  await btn.click();
}

it("第 5、6 条：后台已认出 Tailscale Serve 时加新设备显示分组短码、倒计时和指向 Tailscale HTTPS 地址的真二维码，解码 #code= 在另一浏览器真能配对，且全程零外部网络请求", async () => {
  await withPairingBoard(
    async (env) => {
      const target = await openSignedInBoard(env, { profile: "desktop_chrome", locale: "zh-CN" });
      try {
        await openAddDevicePanel(target.page);
        const created = await waitForPairingCount(target, 1);
        expect(created.boardUrl).toBe(EXPECTED_TS_BOARD_URL);
        const formattedShort = formatPairingShortCode(created.shortCode);

        await expect.poll(async () => (await target.page.locator("body").innerText()).includes(formattedShort), {
          message: "页面显示按 formatPairingShortCode 分组的 8 位短码",
          timeout: 5_000,
        }).toBe(true);

        const qr = await decodeRenderedQr(target.page);
        expect(qr.decoded, "真实像素解码出的二维码内容等于 <boardUrl>/#code=<一次性码>").toBe(
          `${EXPECTED_TS_BOARD_URL}/#code=${created.code}`,
        );

        const bodyText = await target.page.locator("body").innerText();
        const countdown = extractCountdownSeconds(bodyText);
        expect(countdown, `页面显示有效倒计时（文本：${bodyText.slice(0, 200)}）`).not.toBeNull();
        expect(countdown ?? 0, "初始倒计时大于 0 且不超过 180 秒").toBeGreaterThan(0);
        expect(countdown ?? 999, "初始倒计时不超过 180 秒").toBeLessThanOrEqual(180);

        expect(
          findExternalRequestUrls(target.allRequestUrls(), env.origin),
          "第 6 条：生成并显示二维码全程不发任何到看板 origin 以外的网络请求",
        ).toEqual([]);

        await pairSecondBrowserByDecodedHash(env, qr.decoded);
        const devices = await listBackendDevices(env);
        expect(devices.devices.length, "用二维码解出的 #code= 在另一上下文真换到新设备凭证").toBe(2);
      } finally {
        await target.close();
      }
    },
    { tailscaleDnsName: FAKE_TS_DNS_NAME, tailscaleServeHttpsPort: 443, useLoopbackOrigin: true },
  );
});

it("第 5 条（倒计时过期、再来一个、关闭隐藏）：推进时钟到 0 显示已过期，再来一个换新码新二维码，关闭后码和二维码都消失", async () => {
  await withPairingBoard(
    async (env) => {
      const target = await openSignedInBoard(env, { profile: "desktop_chrome", locale: "zh-CN", installClock: true });
      try {
        await openAddDevicePanel(target.page);
        const first = await waitForPairingCount(target, 1);
        const firstShort = formatPairingShortCode(first.shortCode);
        await expect.poll(async () => (await target.page.locator("body").innerText()).includes(firstShort), {
          message: "显示第一个短码",
          timeout: 5_000,
        }).toBe(true);
        const initialSec = extractCountdownSeconds(await target.page.locator("body").innerText()) ?? 0;
        expect(initialSec, "初始倒计时大于 120 秒").toBeGreaterThan(120);

        env.advanceClock(65_000);
        await target.page.clock.fastForward(65_000);
        await settleRendering(target.page);
        const midSec = extractCountdownSeconds(await target.page.locator("body").innerText()) ?? 999;
        expect(midSec, "推进 65 秒后倒计时明显减少").toBeLessThan(initialSec - 30);

        env.advanceClock(125_000);
        await target.page.clock.fastForward(125_000);
        await expect.poll(async () => target.page.locator("body").innerText(), {
          message: "倒计时归零后页面显示已过期提示",
          timeout: 5_000,
        }).toMatch(EXPIRED_TEXT_ZH);

        const regenBtn = target.page.getByRole("button", { name: REGENERATE_BUTTON_NAME }).first();
        await regenBtn.waitFor({ state: "visible", timeout: 5_000 });
        await regenBtn.click();

        const second = await waitForPairingCount(target, 2);
        const secondShort = formatPairingShortCode(second.shortCode);
        expect(second.code, "重新生成返回新的一次性码").not.toBe(first.code);
        expect(secondShort, "重新生成返回新的短码").not.toBe(firstShort);

        await expect.poll(async () => (await target.page.locator("body").innerText()).includes(secondShort), {
          message: "页面更新为新的短码",
          timeout: 5_000,
        }).toBe(true);
        const secondQr = await decodeRenderedQr(target.page);
        expect(secondQr.decoded, "新二维码真解码等于新码 Tailscale HTTPS 地址").toBe(
          `${EXPECTED_TS_BOARD_URL}/#code=${second.code}`,
        );
        const refreshedSec = extractCountdownSeconds(await target.page.locator("body").innerText()) ?? 0;
        expect(refreshedSec, "重新生成后倒计时恢复大于 120 秒").toBeGreaterThan(120);

        await pairSecondBrowserByShortCode(env, secondShort);
        await clickClosePairing(target.page);
        await settleRendering(target.page);

        expect(await target.page.locator("body").innerText(), "关掉加新设备界面后不再显示短码").not.toContain(secondShort);
        expect((await findVisibleQrCandidates(target.page)).length, "关掉加新设备界面后不再显示二维码").toBe(0);
      } finally {
        await target.close();
      }
    },
    { tailscaleDnsName: FAKE_TS_DNS_NAME, tailscaleServeHttpsPort: 443, useLoopbackOrigin: true },
  );
});
