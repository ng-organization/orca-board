import { formatPairingShortCode } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  findVisibleDeviceRow, listBackendDevices, openSignedInBoard, readElementBounds, readRowTextWithoutButtons, seedNamedDevice,
} from "./board-devices-page-test-fixture.ts";
import { decodeRenderedQr } from "./board-devices-qr-decode-test-fixture.ts";
import { horizontalOverflow, settleRendering } from "./board-offline-notice-test-fixture.ts";
import { withPairingBoard } from "./board-pairing-page-test-fixture.ts";
import { boxOf, readLeftColumnBox, withShellBoard, type ShellTerminal } from "./board-shell-test-fixture.ts";
import {
  U15_DESKTOP, U15_MOBILE, U15_SAFE_BOTTOM_PX, U15_SAFE_TOP_PX,
  assertViewportMetaUnlocked, inspectQuietButtonStyle, isLocatorFocused, readBoardTailwindCheckedDirs, setSafeAreaInsets,
} from "./board-u15-test-fixture.ts";

// #652（U15）设备页验收测试：页头三条杠抽屉与桌面左栏、添加设备与 390 宽二维码完整、31 天 vs 29 天边界、
// 本机无撤掉、他机低调撤掉按钮 + Base UI AlertDialog 二次确认、#613 安全区与视口、Tailwind 目录清单。

const FAKE_TS_DNS_HOST = "m1.tailnet.example";
const FAKE_TS_DNS_NAME = `${FAKE_TS_DNS_HOST}.`;
const EXPECTED_TS_BOARD_URL = `${["https", "://"].join("")}${FAKE_TS_DNS_HOST}`;
const REVOKE_ANY_RE = /撤|移除|revoke|remove/iu;

const SCROLL_DRAWER_TERMINALS: readonly ShellTerminal[] = [
  { address: "t1", name: "alpha-working", project: "alpha-repo", status: "working" },
  { address: "t2", name: "alpha-waiting", project: "alpha-repo", status: "blocked" },
  ...Array.from(Array(26).keys(), (idx): ShellTerminal => ({
    address: `t${String(idx + 3)}`, name: `alpha-peer-${String(idx + 1)}`, project: "alpha-repo", status: "idle",
  })),
];

const DrawerScrollCheckSchema = z.object({
  foundScrollable: z.boolean(), overscrollBehavior: z.string(), canScroll: z.boolean(), scrolledTop: z.number(), pageScrollY: z.number(),
});
const DevicesSafeHeaderSchema = z.object({ headerTop: z.number(), primaryTop: z.number() });
const DevicesBottomGapSchema = z.object({ canScroll: z.boolean(), bottomGap: z.number() });

async function openDevicesFromEntry(page: Page): Promise<void> {
  const entry = page.getByTestId("devices-open-button").filter({ visible: true }).first();
  await entry.waitFor({ state: "visible", timeout: 8_000 });
  await entry.click();
  await page.getByTestId("devices-view").waitFor({ state: "visible", timeout: 5_000 });
}

async function waitForDialogClosed(page: Page, role: "dialog" | "alertdialog"): Promise<void> {
  await expect.poll(
    async () => page.locator(`[role="${role}"]`).filter({ visible: true }).count(),
    { message: `${role} 应已关闭`, timeout: 5_000 },
  ).toBe(0);
}

async function inspectDrawerScrollIsolation(page: Page): Promise<z.infer<typeof DrawerScrollCheckSchema>> {
  return DrawerScrollCheckSchema.parse(await page.evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].find((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (dialog === undefined) throw new Error("missing open drawer dialog");
    const scrollables = [dialog, ...dialog.querySelectorAll("*")].filter((el) => {
      const oy = getComputedStyle(el).overflowY;
      return oy === "auto" || oy === "scroll";
    });
    const preferred = scrollables.find((el) => el.scrollHeight > el.clientHeight + 4) ?? scrollables[0] ?? null;
    if (preferred === null) {
      return { foundScrollable: false, overscrollBehavior: "", canScroll: false, scrolledTop: 0, pageScrollY: window.scrollY };
    }
    const cs = getComputedStyle(preferred);
    const canScroll = preferred.scrollHeight > preferred.clientHeight + 4;
    if (canScroll) preferred.scrollTop = 120;
    return {
      foundScrollable: true,
      overscrollBehavior: cs.overscrollBehaviorY || cs.overscrollBehavior,
      canScroll,
      scrolledTop: preferred.scrollTop,
      pageScrollY: window.scrollY,
    };
  })()`));
}

async function readDevicesHeaderTop(page: Page): Promise<z.infer<typeof DevicesSafeHeaderSchema>> {
  await page.evaluate(`(() => {
    window.scrollTo(0, 0);
    const view = document.querySelector('[data-testid="devices-view"]');
    if (view !== null) view.scrollTop = 0;
    for (const el of view?.querySelectorAll("*") ?? []) {
      const oy = getComputedStyle(el).overflowY;
      if (oy === "auto" || oy === "scroll") el.scrollTop = 0;
    }
  })()`);
  await settleFrames(page);
  return DevicesSafeHeaderSchema.parse(await page.evaluate(`(() => {
    const header = document.querySelector('[data-testid="devices-view"] header');
    if (header === null) throw new Error("missing devices header");
    const r = header.getBoundingClientRect();
    const first = header.firstElementChild ?? header;
    return { headerTop: r.top, primaryTop: first.getBoundingClientRect().top };
  })()`));
}

async function readDevicesBottomGapAtScrollEnd(page: Page): Promise<z.infer<typeof DevicesBottomGapSchema>> {
  await page.evaluate(`(() => {
    const items = document.querySelectorAll('[data-testid="devices-list"] li');
    const last = items[items.length - 1] ?? null;
    let cur = last?.parentElement ?? null;
    while (cur !== null) {
      const oy = getComputedStyle(cur).overflowY;
      if ((oy === "auto" || oy === "scroll") && cur.scrollHeight > cur.clientHeight + 2) cur.scrollTop = cur.scrollHeight;
      cur = cur.parentElement;
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
  })()`);
  await settleFrames(page);
  return DevicesBottomGapSchema.parse(await page.evaluate(`(() => {
    const items = document.querySelectorAll('[data-testid="devices-list"] li');
    const last = items[items.length - 1] ?? null;
    if (last === null) throw new Error("missing device list items");
    let canScroll = document.documentElement.scrollHeight > window.innerHeight + 2;
    let cur = last.parentElement;
    while (cur !== null) {
      const oy = getComputedStyle(cur).overflowY;
      if ((oy === "auto" || oy === "scroll") && cur.scrollHeight > cur.clientHeight + 2) canScroll = true;
      cur = cur.parentElement;
    }
    return { canScroll, bottomGap: window.innerHeight - last.getBoundingClientRect().bottom };
  })()`));
}

async function assertTriggerFocusReturned(page: Page, label: string): Promise<void> {
  await expect.poll(
    () => page.evaluate('document.activeElement?.getAttribute("data-testid") ?? ""'),
    { message: `${label}：关闭后焦点回到三条杠按钮`, timeout: 3_000 },
  ).toBe("mobile-drawer-trigger");
}

async function verifyMobileDevicesDrawer(page: Page): Promise<void> {
  await openDevicesFromEntry(page);
  expect.soft(await page.getByTestId("devices-back-button").count(), "手机设备页不再有旧 devices-back-button").toBe(0);

  const trigger = page.getByTestId("mobile-drawer-trigger").filter({ visible: true });
  await trigger.waitFor({ state: "visible", timeout: 5_000 });
  const headerBox = await boxOf(page.locator('[data-testid="devices-view"] header').first());
  const triggerBox = await boxOf(trigger);
  expect.soft(triggerBox.left, "三条杠位于设备页页头左侧").toBeLessThan(headerBox.left + headerBox.width / 2);
  expect.soft(((await trigger.getAttribute("aria-label")) ?? "").trim().length, "三条杠带词典 aria-label").toBeGreaterThan(0);

  const scrollYBefore = z.number().parse(await page.evaluate("window.scrollY"));
  await trigger.click();
  const dialog = page.locator('[role="dialog"]').filter({ visible: true }).first();
  await dialog.waitFor({ state: "visible", timeout: 5_000 });
  await expandCollapsedProjects(dialog);
  await expect.poll(async () => dialog.getByText("alpha-working", { exact: true }).isVisible(), { timeout: 5_000 }).toBe(true);

  const scrollCheck = await inspectDrawerScrollIsolation(page);
  expect.soft(scrollCheck.foundScrollable, "抽屉存在可滚动区域").toBe(true);
  expect.soft(scrollCheck.overscrollBehavior, "抽屉滚动区 overscroll-behavior 包含 contain").toMatch(/contain/iu);
  expect.soft(scrollCheck.canScroll && scrollCheck.scrolledTop > 0, "抽屉内部可滚动").toBe(true);
  expect.soft(Math.abs(scrollCheck.pageScrollY - scrollYBefore), "打开并滚抽屉时底层 scrollY 不变").toBeLessThanOrEqual(1);

  await page.keyboard.press("Escape");
  await waitForDialogClosed(page, "dialog");
  await assertTriggerFocusReturned(page, "按 Esc 关抽屉");

  await trigger.click();
  await dialog.waitFor({ state: "visible", timeout: 5_000 });
  const panelBox = await boxOf(page.getByTestId("mobile-drawer-content").or(dialog).first());
  const backdropX = Math.min(U15_MOBILE.width - 2, Math.max(panelBox.right + 8, U15_MOBILE.width - 12));
  await page.mouse.click(backdropX, Math.round(U15_MOBILE.height / 2));
  await waitForDialogClosed(page, "dialog");
  await assertTriggerFocusReturned(page, "点遮罩关抽屉");
}

it("#652 验收 1（设备页页头与导航）：手机 390×844 左上三条杠抽屉与焦点恢复，电脑 1280×800 左栏常开无三条杠无返回按钮", async () => {
  await withShellBoard(SCROLL_DRAWER_TERMINALS, async ({ openBoard }) => {
    const mobilePage = await openBoard({ viewport: U15_MOBILE, locale: "zh-CN", waitForList: false });
    try {
      await verifyMobileDevicesDrawer(mobilePage);
    } finally {
      await mobilePage.context().close();
    }

    const desktopPage = await openBoard({ viewport: U15_DESKTOP, locale: "zh-CN", waitForList: false });
    try {
      await openDevicesFromEntry(desktopPage);
      const leftCol = await readLeftColumnBox(desktopPage);
      expect(leftCol, "电脑 1280×800 左栏常开可见").not.toBeNull();
      if (leftCol === null) throw new Error("missing left column");
      const devicesBox = await boxOf(desktopPage.getByTestId("devices-view"));
      expect.soft(devicesBox.left, "设备页位于左栏右侧").toBeGreaterThanOrEqual(leftCol.right - 1);
      expect.soft(await desktopPage.getByTestId("mobile-drawer-trigger").filter({ visible: true }).count(), "电脑端无三条杠按钮").toBe(0);
      expect.soft(await desktopPage.getByTestId("devices-back-button").count(), "电脑端无旧返回按钮").toBe(0);
      expect(await horizontalOverflow(desktopPage), "电脑 1280×800 设备页无横向溢出").toBeLessThanOrEqual(1);
    } finally {
      await desktopPage.context().close();
    }
  });
});

it("#652 验收 2（添加设备、390 宽二维码完整、31 天 vs 29 天边界）：页头按钮文案正确，二维码完整且真解码正确，31 天有小标 29 天无小标", async () => {
  await withPairingBoard(
    async (env) => {
      await seedNamedDevice(env, { name: "Stale 31d Pad", pairedAgoDays: 45, lastUsedAgoDays: 31 });
      await seedNamedDevice(env, { name: "Active 29d Phone", pairedAgoDays: 45, lastUsedAgoDays: 29 });

      const zh = await openSignedInBoard(env, { profile: "android_chrome", locale: "zh-CN", viewport: U15_MOBILE });
      try {
        await openDevicesFromEntry(zh.page);
        await expect.poll(async () => (await zh.page.getByTestId("devices-view").innerText()).includes("Stale 31d Pad"), { timeout: 5_000 }).toBe(true);

        const addBtn = zh.page.locator('[data-testid="devices-view"] header').getByRole("button", { name: /^添加设备$/u });
        await addBtn.waitFor({ state: "visible", timeout: 5_000 });
        expect.soft(await readRowTextWithoutButtons(await findVisibleDeviceRow(zh.page, "Stale 31d Pad")), "31 天设备带「很久没用」").toContain("很久没用");
        expect.soft(await readRowTextWithoutButtons(await findVisibleDeviceRow(zh.page, "Active 29d Phone")), "29 天设备无「很久没用」").not.toContain("很久没用");

        await addBtn.click();
        await expect.poll(async () => (await zh.readCreatedPairings()).length, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
        const created = (await zh.readCreatedPairings())[0];
        if (created === undefined) throw new Error("missing pairing payload");
        const formattedShort = formatPairingShortCode(created.shortCode);
        await expect.poll(async () => (await zh.page.getByTestId("devices-view").innerText()).includes(formattedShort), { timeout: 5_000 }).toBe(true);

        const qr = await decodeRenderedQr(zh.page.getByTestId("devices-view"));
        expect(qr.decoded, "390px 二维码像素真解码正确").toBe(`${EXPECTED_TS_BOARD_URL}/#code=${created.code}`);
        const qrBox = await readElementBounds(qr.locator, "390px 二维码");
        expect.soft(qrBox.width > 0 && qrBox.height > 0, "二维码宽高 > 0").toBe(true);
        expect.soft(qrBox.x, "二维码左沿 >= 0").toBeGreaterThanOrEqual(-0.5);
        expect.soft(qrBox.x + qrBox.width, "二维码右沿 <= 390").toBeLessThanOrEqual(U15_MOBILE.width + 0.5);
        expect(await horizontalOverflow(zh.page), "390px 展开二维码后无横向溢出").toBeLessThanOrEqual(1);
      } finally {
        await zh.close();
      }

      const en = await openSignedInBoard(env, { profile: "android_chrome", locale: "en", viewport: U15_MOBILE });
      try {
        await openDevicesFromEntry(en.page);
        await expect.poll(async () => (await en.page.getByTestId("devices-view").innerText()).includes("Stale 31d Pad"), { timeout: 5_000 }).toBe(true);
        await en.page.locator('[data-testid="devices-view"] header').getByRole("button", { name: /^Add device$/iu }).waitFor({ state: "visible", timeout: 5_000 });
        expect.soft(await readRowTextWithoutButtons(await findVisibleDeviceRow(en.page, "Stale 31d Pad")), "英文 31 天带 Inactive (30+ days)").toContain("Inactive (30+ days)");
        expect.soft(await readRowTextWithoutButtons(await findVisibleDeviceRow(en.page, "Active 29d Phone")), "英文 29 天无 Inactive (30+ days)").not.toContain("Inactive (30+ days)");
      } finally {
        await en.close();
      }
    },
    { tailscaleDnsName: FAKE_TS_DNS_NAME, tailscaleServeHttpsPort: 443, useLoopbackOrigin: true },
  );
});

it("#652 验收 3（本机无撤掉、他机低调按钮 + AlertDialog）：本机行无撤掉按钮，他机撤掉透明无框、弹 alertdialog、Esc/取消不调接口并回焦点、确认撤掉", async () => {
  await withPairingBoard(async (env) => {
    const spare = await seedNamedDevice(env, { name: "Spare Tablet", pairedAgoDays: 5, lastUsedAgoDays: 1 });
    const target = await openSignedInBoard(env, { profile: "desktop_chrome", locale: "zh-CN" });
    try {
      const selfDevice = (await listBackendDevices(env)).devices.find((d) => d.id !== spare.deviceId);
      if (selfDevice === undefined) throw new Error("missing self device");
      await openDevicesFromEntry(target.page);
      await expect.poll(async () => (await target.page.getByTestId("devices-view").innerText()).includes(spare.name), { timeout: 5_000 }).toBe(true);

      const selfRow = await findVisibleDeviceRow(target.page, selfDevice.name);
      expect.soft(await selfRow.innerText(), "本机行显示「本机」小标").toContain("本机");
      expect.soft(await selfRow.getByRole("button", { name: REVOKE_ANY_RE }).count(), "本机行内没有任何撤掉按钮").toBe(0);

      const spareRow = await findVisibleDeviceRow(target.page, spare.name);
      const revokeBtn = spareRow.getByRole("button", { name: /撤掉/u }).first();
      const quietStyle = await inspectQuietButtonStyle(revokeBtn);
      expect.soft(quietStyle.backgroundTransparent, "他机撤掉按钮背景透明").toBe(true);
      expect.soft(quietStyle.hasVisibleBorder, "他机撤掉按钮无明显描边边框").toBe(false);

      await revokeBtn.click();
      const alertDialog = target.page.locator('[role="alertdialog"]').filter({ visible: true }).first();
      await alertDialog.waitFor({ state: "visible", timeout: 5_000 });
      expect.soft(target.revokeRequests(), "打开确认框时尚未调 DELETE").toEqual([]);
      await target.page.keyboard.press("Escape");
      await waitForDialogClosed(target.page, "alertdialog");
      expect.soft(target.revokeRequests(), "按 Esc 取消不调 DELETE").toEqual([]);
      await expect.poll(() => isLocatorFocused(revokeBtn), { message: "Esc 关闭后焦点回到该行撤掉按钮", timeout: 3_000 }).toBe(true);

      await revokeBtn.click();
      await alertDialog.waitFor({ state: "visible", timeout: 5_000 });
      await alertDialog.getByRole("button", { name: /取消|cancel/iu }).first().click();
      await waitForDialogClosed(target.page, "alertdialog");
      await settleRendering(target.page);
      expect.soft(target.revokeRequests(), "点取消不调 DELETE").toEqual([]);
      await expect.poll(() => isLocatorFocused(revokeBtn), { message: "点取消关闭后焦点回到该行撤掉按钮", timeout: 3_000 }).toBe(true);

      await revokeBtn.click();
      await alertDialog.waitFor({ state: "visible", timeout: 5_000 });
      await alertDialog.getByRole("button", { name: /确认撤掉|confirm revoke/iu }).first().click();
      await expect.poll(() => target.revokeResponses().some((r) => r.deviceId === spare.deviceId && r.status === 200), { timeout: 5_000 }).toBe(true);
      await expect.poll(async () => (await target.page.getByTestId("devices-view").innerText()).includes(spare.name), { timeout: 5_000 }).toBe(false);
      expect((await listBackendDevices(env)).devices.some((d) => d.id === spare.deviceId), "后台已移除该设备").toBe(false);
    } finally {
      await target.close();
    }
  });
});

it("#652 验收 4 & 6（设备页 #613 安全区视口与 Tailwind 清单）：390×844 注入 59px/34px 页头与底部安全区正确且不锁缩放，清单含 pairing/devices", async () => {
  expect.soft(readBoardTailwindCheckedDirs(), "tailwind-checked-dirs.json 包含 pairing/devices").toContain("pairing/devices");

  await withPairingBoard(async (env) => {
    for (let i = 1; i <= 16; i += 1) {
      await seedNamedDevice(env, { name: `List Device ${String(i).padStart(2, "0")}`, pairedAgoDays: 10, lastUsedAgoDays: i });
    }
    const mobile = await openSignedInBoard(env, { profile: "iphone_standalone", locale: "zh-CN", viewport: U15_MOBILE });
    try {
      await openDevicesFromEntry(mobile.page);
      await expect.poll(async () => (await mobile.page.getByTestId("devices-view").innerText()).includes("List Device 16"), { timeout: 5_000 }).toBe(true);
      await assertViewportMetaUnlocked(mobile.page);

      const beforeBottom = await readDevicesBottomGapAtScrollEnd(mobile.page);
      expect.soft(beforeBottom.canScroll, "前提：注入安全区前设备列表已超出视口可滚动").toBe(true);
      await setSafeAreaInsets(mobile.page, U15_SAFE_TOP_PX, U15_SAFE_BOTTOM_PX);
      expect.soft(await horizontalOverflow(mobile.page), "注入安全区后无横向溢出").toBeLessThanOrEqual(1);

      const header = await readDevicesHeaderTop(mobile.page);
      expect.soft(header.headerTop, `设备页头顶边（${header.headerTop.toFixed(1)}px）在 59–79px`).toBeGreaterThanOrEqual(U15_SAFE_TOP_PX - 0.5);
      expect.soft(header.headerTop, `设备页头顶边（${header.headerTop.toFixed(1)}px）在 59–79px`).toBeLessThanOrEqual(U15_SAFE_TOP_PX + 20 + 0.5);
      expect.soft(header.primaryTop - header.headerTop, "设备页头内部不重复让出顶部安全区").toBeLessThan(40);

      const afterBottom = await readDevicesBottomGapAtScrollEnd(mobile.page);
      expect.soft(afterBottom.canScroll, "前提：设备列表超出视口可滚动").toBe(true);
      expect.soft(afterBottom.bottomGap, `底部安全区留白（${afterBottom.bottomGap.toFixed(1)}px）>= 34px`).toBeGreaterThanOrEqual(U15_SAFE_BOTTOM_PX - 0.5);
      const bottomShift = afterBottom.bottomGap - beforeBottom.bottomGap;
      expect.soft(bottomShift, `注入 --space-safe-bottom 后底部留白增加（${bottomShift.toFixed(1)}px）`).toBeGreaterThanOrEqual(22);
      expect(bottomShift, `底部安全区不重复叠加（${bottomShift.toFixed(1)}px）`).toBeLessThanOrEqual(45);
    } finally {
      await mobile.close();
    }
  });
});
