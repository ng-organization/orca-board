import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  findConfirmControls,
  findVisibleDeviceRow,
  listBackendDevices,
  openSignedInBoard,
  readRowTextWithoutButtons,
  seedNamedDevice,
} from "./board-devices-page-test-fixture.ts";
import { settleRendering } from "./board-offline-notice-test-fixture.ts";
import { withPairingBoard, type DeviceProfileId } from "./board-pairing-page-test-fixture.ts";
import { deviceApi } from "./device-revoke-test-fixture.ts";

// #573 验收标准第 1、2、3 条及 #652（U15）本机行更新：
// - 第 1 条：设备页列出后台返回的每台设备，显示名字、配对时间、最后使用时间（相对时间），本机标出来（电脑与手机宽度均能找到入口）。
// - 第 2 条：最后使用超过 30 天的设备有明显标记和撤的提示；未超过 30 天的没有。
// - 第 3 条：撤别的设备：先二次确认，取消不撤且不调接口；确认后调撤接口、列表少这一行、后台已撤销。
// - 第 4 条（#652 更新）：本机行显示「本机」小标且没有撤掉按钮；他机撤掉仍正常且凭证作废，本机保持已登录。

const HAN_RE = /\p{Script=Han}/u;
const DEVICES_ENTRY_NAME = /设备|devices/iu;
const REVOKE_BUTTON_NAME = /撤|移除|revoke|remove/iu;
const CANCEL_BUTTON_NAME = /取消|保留|cancel|keep/iu;
const CONFIRM_BUTTON_NAME = /确认|确定|撤|移除|confirm|revoke|remove/iu;

const CURRENT_DEVICE_MARK = {
  "zh-CN": /本机|当前设备/u,
  en: /this device|current device/iu,
} as const;

const STALE_DEVICE_MARK = {
  "zh-CN": /很久没用|久未用|长期未用|超过\s*30\s*天/u,
  en: /unused|inactive|stale|long time|30\s*days/iu,
} as const;

const STALE_REVOKE_HINT = {
  "zh-CN": /撤|移除/u,
  en: /revoke|remove/iu,
} as const;

const RECENT_RELATIVE_TIME = {
  "zh-CN": /刚刚|不到\s*1\s*分钟|1\s*分钟内|0\s*分钟|刚才|此刻/u,
  en: /just now|<\s*1\s*m|less than a minute|moments?\s+ago|seconds?\s+ago|0\s*m/iu,
} as const;

const PAIRED_DATE_RE = /(?:202\d|1[0-2][/\-月]\s*\d{1,2}|\d{1,2}\s*月\s*\d{1,2}\s*日|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))/iu;

async function openDevicesPage(page: Page): Promise<void> {
  const entry = page
    .getByRole("button", { name: DEVICES_ENTRY_NAME })
    .or(page.getByRole("link", { name: DEVICES_ENTRY_NAME }))
    .or(page.getByRole("tab", { name: DEVICES_ENTRY_NAME }))
    .first();
  await entry.waitFor({ state: "visible", timeout: 5_000 });
  await entry.click();
}

async function verifyDeviceListForProfile(
  page: Page,
  locale: "zh-CN" | "en",
  selfName: string,
): Promise<void> {
  await openDevicesPage(page);
  await expect.poll(async () => (await page.locator("body").innerText()).includes("Work Phone"), {
    message: `${locale}：设备列表加载出 Work Phone`,
    timeout: 5_000,
  }).toBe(true);

  const workRow = await findVisibleDeviceRow(page, "Work Phone");
  const ipadRow = await findVisibleDeviceRow(page, "Studio iPad");
  const selfRow = await findVisibleDeviceRow(page, selfName);
  const workText = await workRow.innerText();
  const ipadText = await ipadRow.innerText();
  const selfText = await selfRow.innerText();

  expect(workText, `${locale}：Work Phone 显示配对日期`).toMatch(PAIRED_DATE_RE);
  expect(ipadText, `${locale}：Studio iPad 显示配对日期`).toMatch(PAIRED_DATE_RE);
  expect(selfText, `${locale}：本机显示配对日期`).toMatch(PAIRED_DATE_RE);

  const daysRe = locale === "zh-CN" ? /3\s*天/u : /3\s*(?:d\b|days?)/iu;
  const hoursRe = locale === "zh-CN" ? /2\s*小时/u : /2\s*(?:h\b|hours?|hrs?)/iu;
  expect(workText, `${locale}：Work Phone 显示相对最后使用时间（3 天前）`).toMatch(daysRe);
  expect(ipadText, `${locale}：Studio iPad 显示相对最后使用时间（2 小时前）`).toMatch(hoursRe);
  expect(selfText, `${locale}：本机显示相对最后使用时间（刚刚）`).toMatch(RECENT_RELATIVE_TIME[locale]);

  expect(selfText, `${locale}：当前设备明确标出本机`).toMatch(CURRENT_DEVICE_MARK[locale]);
  expect(workText, `${locale}：其他设备不标本机`).not.toMatch(CURRENT_DEVICE_MARK[locale]);
  expect(ipadText, `${locale}：其他设备不标本机`).not.toMatch(CURRENT_DEVICE_MARK[locale]);
  expect(HAN_RE.test(selfText), `${locale}：设备行文案照界面语言走词典`).toBe(locale === "zh-CN");
}

it("第 1 条：电脑和手机宽度都能打开设备页，列出每台设备的名字、配对时间、相对最后使用时间，并明确标出本机", async () => {
  await withPairingBoard(async (env) => {
    await seedNamedDevice(env, { name: "Work Phone", pairedAgoDays: 10, lastUsedAgoDays: 3 });
    await seedNamedDevice(env, { name: "Studio iPad", pairedAgoDays: 6, lastUsedAgoHours: 2 });

    const cases: readonly { readonly profile: DeviceProfileId; readonly locale: "zh-CN" | "en" }[] = [
      { profile: "desktop_chrome", locale: "zh-CN" },
      { profile: "android_chrome", locale: "zh-CN" },
      { profile: "desktop_chrome", locale: "en" },
    ];
    for (const item of cases) {
      const target = await openSignedInBoard(env, { profile: item.profile, locale: item.locale });
      try {
        const backend = await listBackendDevices(env);
        const selfDevice = backend.devices.at(-1);
        expect(selfDevice, "前提：后台已登记当前浏览器设备").toBeDefined();
        if (selfDevice === undefined) throw new Error("missing self device");
        await verifyDeviceListForProfile(target.page, item.locale, selfDevice.name);
      } finally {
        await target.close();
      }
    }
  });
});

it("第 2 条：最后使用超过 30 天的设备标出很久没用并提示要不要撤，未超过 30 天的设备没有该标记和提示", async () => {
  await withPairingBoard(async (env) => {
    await seedNamedDevice(env, { name: "Old Backup Phone", pairedAgoDays: 60, lastUsedAgoDays: 35 });
    await seedNamedDevice(env, { name: "Edge 29d Tablet", pairedAgoDays: 60, lastUsedAgoDays: 29 });
    await seedNamedDevice(env, { name: "Recent Laptop", pairedAgoDays: 10, lastUsedAgoDays: 5 });

    for (const locale of ["zh-CN", "en"] as const) {
      const target = await openSignedInBoard(env, { profile: "desktop_chrome", locale });
      try {
        await openDevicesPage(target.page);
        await expect.poll(async () => (await target.page.locator("body").innerText()).includes("Old Backup Phone"), {
          message: `${locale}：设备列表渲染完成`,
          timeout: 5_000,
        }).toBe(true);

        const staleRow = await findVisibleDeviceRow(target.page, "Old Backup Phone");
        const edgeRow = await findVisibleDeviceRow(target.page, "Edge 29d Tablet");
        const recentRow = await findVisibleDeviceRow(target.page, "Recent Laptop");

        const staleStatic = await readRowTextWithoutButtons(staleRow);
        const edgeStatic = await readRowTextWithoutButtons(edgeRow);
        const recentStatic = await readRowTextWithoutButtons(recentRow);

        expect(staleStatic, `${locale}：超 30 天设备标出很久没用`).toMatch(STALE_DEVICE_MARK[locale]);
        expect(staleStatic, `${locale}：超 30 天设备正文提示要不要撤`).toMatch(STALE_REVOKE_HINT[locale]);

        expect(edgeStatic, `${locale}：29 天设备不标很久没用`).not.toMatch(STALE_DEVICE_MARK[locale]);
        expect(edgeStatic, `${locale}：29 天设备正文无撤提示`).not.toMatch(STALE_REVOKE_HINT[locale]);
        expect(recentStatic, `${locale}：5 天设备不标很久没用`).not.toMatch(STALE_DEVICE_MARK[locale]);
        expect(recentStatic, `${locale}：5 天设备正文无撤提示`).not.toMatch(STALE_REVOKE_HINT[locale]);
      } finally {
        await target.close();
      }
    }
  });
});

it("第 3 条：撤别的设备先二次确认，取消时不调撤接口且保留该行；确认后调撤接口、列表移除且后台已撤销", async () => {
  await withPairingBoard(async (env) => {
    const spare = await seedNamedDevice(env, { name: "Spare Android", pairedAgoDays: 4, lastUsedAgoDays: 1 });
    const target = await openSignedInBoard(env, { profile: "desktop_chrome", locale: "zh-CN" });
    try {
      await openDevicesPage(target.page);
      await expect.poll(async () => (await target.page.locator("body").innerText()).includes(spare.name), {
        message: "设备列表显示 Spare Android",
        timeout: 5_000,
      }).toBe(true);

      const spareRow = await findVisibleDeviceRow(target.page, spare.name);
      await spareRow.getByRole("button", { name: REVOKE_BUTTON_NAME }).first().click();
      await settleRendering(target.page);
      expect(target.revokeRequests(), "点撤后尚未确认时不调撤接口").toEqual([]);

      const firstConfirm = await findConfirmControls(target.page, spareRow, CANCEL_BUTTON_NAME, CONFIRM_BUTTON_NAME);
      await firstConfirm.cancelButton.click();
      await settleRendering(target.page);

      expect(target.revokeRequests(), "取消确认后不调撤接口").toEqual([]);
      expect(await spareRow.isVisible(), "取消后列表中仍保留 Spare Android").toBe(true);
      expect((await listBackendDevices(env)).devices.some((d) => d.id === spare.deviceId), "后台仍保留该设备").toBe(true);

      await spareRow.getByRole("button", { name: REVOKE_BUTTON_NAME }).first().click();
      const secondConfirm = await findConfirmControls(target.page, spareRow, CANCEL_BUTTON_NAME, CONFIRM_BUTTON_NAME);
      await secondConfirm.confirmButton.click();

      await expect.poll(() => target.revokeResponses().some((r) => r.deviceId === spare.deviceId && r.status === 200), {
        message: "确认后调用 DELETE /api/devices/:id 并返回 200",
        timeout: 5_000,
      }).toBe(true);
      await expect.poll(async () => (await target.page.locator("body").innerText()).includes(spare.name), {
        message: "撤销后列表少掉 Spare Android 这一行",
        timeout: 5_000,
      }).toBe(false);

      expect((await listBackendDevices(env)).devices.some((d) => d.id === spare.deviceId), "后台列表已移除该设备").toBe(false);
      expect((await deviceApi(env.server, "GET", "/agents", { token: spare.token })).status, "已撤设备凭证回 401").toBe(401);
    } finally {
      await target.close();
    }
  });
});

it("第 4 条（#652 更新）：本机行显示本机小标且不渲染撤掉按钮，撤掉其他设备后他机凭证作废且本机仍保持已登录", async () => {
  await withPairingBoard(async (env) => {
    const keep = await seedNamedDevice(env, { name: "Keep Desktop", pairedAgoDays: 3, lastUsedAgoHours: 1 });
    const target = await openSignedInBoard(env, { profile: "desktop_chrome", locale: "zh-CN" });
    try {
      const before = await listBackendDevices(env);
      const selfDevice = before.devices.find((d) => d.id !== keep.deviceId);
      if (selfDevice === undefined) throw new Error("expected self device in backend list");

      await openDevicesPage(target.page);
      await expect.poll(async () => (await target.page.locator("body").innerText()).includes(selfDevice.name), {
        message: "设备页列出本机与他机",
        timeout: 5_000,
      }).toBe(true);

      const selfRow = await findVisibleDeviceRow(target.page, selfDevice.name);
      expect(await selfRow.innerText(), "本机行标出本机").toMatch(CURRENT_DEVICE_MARK["zh-CN"]);
      expect(await selfRow.getByRole("button", { name: REVOKE_BUTTON_NAME }).count(), "本机行不放撤掉按钮").toBe(0);

      const keepRow = await findVisibleDeviceRow(target.page, keep.name);
      await keepRow.getByRole("button", { name: REVOKE_BUTTON_NAME }).first().click();
      const controls = await findConfirmControls(target.page, keepRow, CANCEL_BUTTON_NAME, CONFIRM_BUTTON_NAME);
      await controls.confirmButton.click();

      await expect.poll(() => target.revokeResponses().some((r) => r.deviceId === keep.deviceId && r.status === 200), {
        message: "确认撤他机后调用撤接口返回 200",
        timeout: 5_000,
      }).toBe(true);
      await expect.poll(async () => (await target.page.locator("body").innerText()).includes(keep.name), {
        message: "撤掉后列表移除 Keep Desktop",
        timeout: 5_000,
      }).toBe(false);

      expect(await selfRow.isVisible(), "撤他机后本机行仍保留在设备页").toBe(true);
      expect((await deviceApi(env.server, "GET", "/agents", { token: keep.token })).status, "被撤他机凭证回 401").toBe(401);
      expect((await deviceApi(env.server, "GET", "/agents", { token: target.token })).status, "本机凭证仍有效回 200").toBe(200);

      const after = await listBackendDevices(env);
      expect(after.devices.map((d) => d.id), "后台仅保留本机").toEqual([selfDevice.id]);
    } finally {
      await target.close();
    }
  });
});
