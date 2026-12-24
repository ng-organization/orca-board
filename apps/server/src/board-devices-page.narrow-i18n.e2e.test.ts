import { formatPairingShortCode } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  findConfirmControls,
  findVisibleDeviceRow,
  openSignedInBoard,
  readElementBounds,
  seedNamedDevice,
} from "./board-devices-page-test-fixture.ts";
import { decodeRenderedQr } from "./board-devices-qr-decode-test-fixture.ts";
import { horizontalOverflow } from "./board-offline-notice-test-fixture.ts";
import { withPairingBoard, type PairingBoardEnv } from "./board-pairing-page-test-fixture.ts";
import { openBoardPage } from "./testing/board-open-page-test-fixture.ts";

// #573 / #640 验收标准第 7 条：
// 390px、360px 宽度下中英文设备页（含列表、本机标记、很久没用标记、撤设备二次确认）
// 和加新设备界面（含二维码、短码、倒计时）都能用且无横向滚动，文案按语言走词典。

const HAN_RE = /\p{Script=Han}/u;
const FAKE_TS_DNS_HOST = "m1.tailnet.example";
const FAKE_TS_DNS_NAME = `${FAKE_TS_DNS_HOST}.`;
const EXPECTED_TS_BOARD_URL = `${["https", "://"].join("")}${FAKE_TS_DNS_HOST}`;
const DEVICES_ENTRY_NAME = /设备|devices/iu;
const ADD_DEVICE_BUTTON_NAME = /加新设备|添加设备|配对新设备|新增设备|add device|pair.*device|new device/iu;
const REVOKE_BUTTON_NAME = /撤|移除|revoke|remove/iu;
const CANCEL_BUTTON_NAME = /取消|保留|cancel|keep/iu;
const CONFIRM_BUTTON_NAME = /确认|确定|撤|移除|confirm|revoke|remove/iu;

async function expectFitsWidth(locator: Locator, width: number, label: string): Promise<void> {
  const box = await readElementBounds(locator, label);
  expect(box.x, `${label}：左沿在视口内`).toBeGreaterThanOrEqual(-0.5);
  expect(box.x + box.width, `${label}：右沿在视口内`).toBeLessThanOrEqual(width + 0.5);
}

async function checkNarrowDevicesAndRevokeConfirm(
  page: Page,
  width: number,
  locale: "zh-CN" | "en",
): Promise<void> {
  const tag = `${String(width)}px ${locale} 设备页`;
  await page.getByTestId("more-open-button").filter({ visible: true }).click();
  const entry = page.getByRole("menuitem", { name: DEVICES_ENTRY_NAME });
  await expectFitsWidth(entry, width, `${tag}入口`);
  await openBoardPage(page, "devices", { entryMs: null });

  await expect.poll(async () => (await page.locator("body").innerText()).includes("Old Phone"), {
    message: `${tag}：列出超 30 天设备`,
    timeout: 5_000,
  }).toBe(true);

  const oldRow = await findVisibleDeviceRow(page, "Old Phone");
  const deskRow = await findVisibleDeviceRow(page, "Desk Pad");
  await expectFitsWidth(oldRow, width, `${tag} Old Phone 行`);
  await expectFitsWidth(deskRow, width, `${tag} Desk Pad 行`);
  expect(await horizontalOverflow(page), `${tag}：列表无横向滚动`).toBeLessThanOrEqual(1);

  const oldRowText = await oldRow.innerText();
  expect(HAN_RE.test(oldRowText), `${tag}：设备行文案按语言走词典`).toBe(locale === "zh-CN");

  const revokeBtn = oldRow.getByRole("button", { name: REVOKE_BUTTON_NAME }).first();
  await expectFitsWidth(revokeBtn, width, `${tag} 撤按钮`);
  await revokeBtn.click();

  const confirm = await findConfirmControls(page, oldRow, CANCEL_BUTTON_NAME, CONFIRM_BUTTON_NAME);
  await expectFitsWidth(confirm.cancelButton, width, `${tag} 取消按钮`);
  await expectFitsWidth(confirm.confirmButton, width, `${tag} 确认按钮`);
  expect(await horizontalOverflow(page), `${tag}：二次确认时无横向滚动`).toBeLessThanOrEqual(1);
  await confirm.cancelButton.click();
}

async function checkNarrowAddDevice(
  env: PairingBoardEnv,
  viewport: { readonly width: number; readonly height: number },
  locale: "zh-CN" | "en",
): Promise<number> {
  const tag = `${String(viewport.width)}px ${locale} 加新设备`;
  const target = await openSignedInBoard(env, { profile: "android_chrome", locale, viewport });
  try {
    await checkNarrowDevicesAndRevokeConfirm(target.page, viewport.width, locale);

    const addBtn = target.page.getByRole("button", { name: ADD_DEVICE_BUTTON_NAME }).first();
    await expectFitsWidth(addBtn, viewport.width, `${tag}按钮`);
    await addBtn.click();

    await expect.poll(async () => (await target.readCreatedPairings()).length, {
      message: `${tag}：发起配对返回 200`,
      timeout: 5_000,
    }).toBeGreaterThanOrEqual(1);
    const created = (await target.readCreatedPairings())[0];
    if (created === undefined) throw new Error("missing pairing response");
    const formattedShort = formatPairingShortCode(created.shortCode);

    await expect.poll(async () => (await target.page.locator("body").innerText()).includes(formattedShort), {
      message: `${tag}：显示分组短码`,
      timeout: 5_000,
    }).toBe(true);

    const qr = await decodeRenderedQr(target.page);
    expect(qr.decoded, `${tag}：二维码真解码正确`).toBe(`${EXPECTED_TS_BOARD_URL}/#code=${created.code}`);
    await expectFitsWidth(qr.locator, viewport.width, `${tag}二维码`);

    const mainText = await target.page.locator("main").innerText();
    expect(HAN_RE.test(mainText), `${tag}：文案按语言走词典`).toBe(locale === "zh-CN");
    return await horizontalOverflow(target.page);
  } finally {
    await target.close();
  }
}

// 宽度×语言各一条，每条只起一次看板（#1700）。
it.each([
  { width: 390, height: 844, locale: "zh-CN" },
  { width: 390, height: 844, locale: "en" },
  { width: 360, height: 740, locale: "zh-CN" },
  { width: 360, height: 740, locale: "en" },
] as const)("第 7 条：$width px 宽度下 $locale 设备页（列表、很久没用、二次确认）和加新设备（二维码、短码）可用且无横向滚动", async ({ width, height, locale }) => {
  await withPairingBoard(
    async (env) => {
      await seedNamedDevice(env, { name: "Old Phone", pairedAgoDays: 50, lastUsedAgoDays: 35 });
      await seedNamedDevice(env, { name: "Desk Pad", pairedAgoDays: 8, lastUsedAgoDays: 2 });
      const overflow = await checkNarrowAddDevice(env, { width, height }, locale);
      expect(overflow, `${String(width)}px ${locale} 加新设备界面无横向滚动`).toBeLessThanOrEqual(1);
    },
    { tailscaleDnsName: FAKE_TS_DNS_NAME, tailscaleServeHttpsPort: 443, useLoopbackOrigin: true },
  );
});
