import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { openBoardPage, tapEntry } from "./board-open-page-test-fixture.ts";
import { FakeNameCore } from "./board-rename-core-test-fixture.ts";
import { folderIn } from "./board-rename-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { makeRepo } from "./project-other-group-test-fixture.ts";

const FAST_TOML = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";
const LONG_TIMEOUT = { timeout: 90_000 } as const;
const ACTION_TIMEOUT = { timeout: 8_000 } as const;
const NOW_ISO = "2026-12-25T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const MS_PER_DAY = 86_400_000;
const MIN_HIT_PX = 43.5;

const VIEWPORTS = [
  { label: "390×844", width: 390, height: 844 },
  { label: "320×568", width: 320, height: 568 },
] as const;

const LOCALES = ["zh-CN", "en-US"] as const;

const DEVICES = {
  currentId: "dev:0194f0a1b2c30001",
  stalePushId: "dev:0194f0a1b2c30002",
  staleUnusedId: "dev:0194f0a1b2c30003",
  reenableId: "dev:0194f0a1b2c30004",
} as const;

const PAIRING_EXPIRED_CHECKS: Readonly<Record<(typeof LOCALES)[number], { readonly mustMatch: RegExp; readonly mustNotContain: string }>> = {
  "zh-CN": { mustMatch: /配对已失效，请重新配对/u, mustNotContain: "身份凭证缺失、无效或已过期。" },
  "en-US": { mustMatch: /pair/iu, mustNotContain: "Credential is missing, invalid, or expired." },
};

const OverflowSchema = z.object({
  scrollWidth: z.number(),
  clientWidth: z.number(),
  innerWidth: z.number(),
});

const BoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  left: z.number(),
  right: z.number(),
  top: z.number(),
  bottom: z.number(),
});

const ClipViolationSchema = z.object({
  text: z.string(),
  reason: z.string(),
  scrollWidth: z.number(),
  clientWidth: z.number(),
});

function isoDaysAgo(days: number): string {
  return new Date(NOW_MS - days * MS_PER_DAY).toISOString();
}

function buildDevicesFixture() {
  return {
    serverTime: NOW_ISO,
    currentDeviceId: DEVICES.currentId,
    devices: [
      {
        id: DEVICES.currentId,
        name: "工作室主力的超长名称 MacBook Pro 16-inch M4 Max",
        pairedAt: isoDaysAgo(15),
        lastUsedAt: NOW_ISO,
        push: {
          subscribed: true,
          vapidPublicKeyMatches: true,
          lastPushStatus: "ok",
          lastPushAt: isoDaysAgo(1),
          lastSuccessAt: isoDaysAgo(1),
          consecutiveFailures: 0,
          needsReenableAlert: false,
          staleReminderSuggested: false,
        },
      },
      {
        id: DEVICES.stalePushId,
        name: "备用测试长名字手机 iPhone-16-Pro-Max-Work-Device-01",
        pairedAt: isoDaysAgo(45),
        lastUsedAt: isoDaysAgo(2),
        push: {
          subscribed: true,
          vapidPublicKeyMatches: true,
          lastPushStatus: "ok",
          lastPushAt: isoDaysAgo(40),
          lastSuccessAt: isoDaysAgo(40),
          consecutiveFailures: 0,
          needsReenableAlert: false,
          staleReminderSuggested: true,
        },
      },
      {
        id: DEVICES.staleUnusedId,
        name: "很久没用的会议室长名称备用平板 Android-Tablet-2025",
        pairedAt: isoDaysAgo(120),
        lastUsedAt: isoDaysAgo(42),
        push: {
          subscribed: false,
          vapidPublicKeyMatches: false,
          lastPushStatus: null,
          lastPushAt: null,
          lastSuccessAt: null,
          consecutiveFailures: 0,
          needsReenableAlert: false,
          staleReminderSuggested: false,
        },
      },
      {
        id: DEVICES.reenableId,
        name: "需重新开启提醒的长名称备用机 Google-Pixel-9-Pro-XL",
        pairedAt: isoDaysAgo(70),
        lastUsedAt: new Date(NOW_MS - (1 * 60 + 57) * 60_000).toISOString(),
        push: {
          subscribed: true,
          vapidPublicKeyMatches: true,
          lastPushStatus: "expired",
          lastPushAt: isoDaysAgo(3),
          lastSuccessAt: isoDaysAgo(20),
          consecutiveFailures: 2,
          needsReenableAlert: true,
          staleReminderSuggested: false,
        },
      },
    ],
  };
}

function buildPairingWithoutQrFixture() {
  return {
    code: "otc_e2e_no_qr_2023",
    shortCode: "W4HS9K2M",
    expiresAt: new Date(NOW_MS + 180_000).toISOString(),
    ttlSeconds: 180,
    boardUrl: null,
  };
}

async function withMobileDevicesBoard(
  viewport: { readonly width: number; readonly height: number },
  locale: "zh-CN" | "en-US",
  body: (page: Page) => Promise<void>,
): Promise<void> {
  await withBoardTools(async (tools) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-devices-mobile-2023-")));
    const core = await FakeNameCore.start(
      [{ address: "t1", name: "demo-agent", cwd: makeRepo(join(root, "demo-proj"), null) }],
      [],
    );
    let server: RunningServer | null = null;
    try {
      const env = {
        ORCA_HOME: join(root, "orca-home"),
        ORCA_PORT: "0",
        ORCA_HC_BIN: core.relayIn(root),
        HC_SESSION: "orca-devices-mobile-2023-test",
        XDG_RUNTIME_DIR: folderIn(root, "xdg-run"),
        XDG_DATA_HOME: folderIn(root, "xdg-data"),
        XDG_CONFIG_HOME: folderIn(root, "xdg-config"),
      };
      server = await bootWithBoardClock((now) =>
        startServer({
          boardDistDir: tools.distDir,
          now,
          configOptions: { env, homeDir: folderIn(root, "home"), readFileText: () => FAST_TOML },
        }),
      );
      const page = await tools.openBoard(server, locale, {
        viewport: { width: viewport.width, height: viewport.height },
        hasTouch: true,
      });
      await page.route("**/api/devices", (route) =>
        route.request().method() === "GET"
          ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(buildDevicesFixture()) })
          : route.continue(),
      );
      await page.route("**/api/pairing", (route) =>
        route.request().method() === "POST"
          ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(buildPairingWithoutQrFixture()) })
          : route.continue(),
      );
      await body(page);
    } finally {
      if (server !== null) await server.stop();
      await core.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

async function expectNoHorizontalScroll(page: Page, where: string): Promise<void> {
  const raw: unknown = await page.evaluate(
    "({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, innerWidth: window.innerWidth })",
  );
  const m = OverflowSchema.parse(raw);
  expect(m.scrollWidth, `${where}: scrollWidth ${String(m.scrollWidth)} > clientWidth ${String(m.clientWidth)}`).toBeLessThanOrEqual(m.clientWidth);
  expect(m.scrollWidth, `${where}: scrollWidth ${String(m.scrollWidth)} > innerWidth ${String(m.innerWidth)}`).toBeLessThanOrEqual(m.innerWidth);
}

async function readBox(locator: Locator, label: string): Promise<z.infer<typeof BoxSchema>> {
  const raw = await locator.boundingBox();
  expect(raw, `${label} 应可见并有边界框`).not.toBeNull();
  const rect = BoxSchema.parse({
    x: raw?.x ?? 0,
    y: raw?.y ?? 0,
    width: raw?.width ?? 0,
    height: raw?.height ?? 0,
    left: raw?.x ?? 0,
    right: (raw?.x ?? 0) + (raw?.width ?? 0),
    top: raw?.y ?? 0,
    bottom: (raw?.y ?? 0) + (raw?.height ?? 0),
  });
  return rect;
}

async function expectMinTapTarget(locator: Locator, label: string): Promise<void> {
  const box = await readBox(locator, label);
  expect(box.width, `${label} 可点宽度 ${box.width.toFixed(1)}px < 44px`).toBeGreaterThanOrEqual(MIN_HIT_PX);
  expect(box.height, `${label} 可点高度 ${box.height.toFixed(1)}px < 44px`).toBeGreaterThanOrEqual(MIN_HIT_PX);
}

async function expectSameRow(first: Locator, second: Locator, label: string): Promise<void> {
  const a = await readBox(first, `${label}（状态）`);
  const b = await readBox(second, `${label}（按钮）`);
  const centerDiff = Math.abs(a.top + a.height / 2 - (b.top + b.height / 2));
  expect(centerDiff, `${label} 垂直中心差 ${centerDiff.toFixed(1)}px，不在同一行`).toBeLessThanOrEqual(12);
}

async function expectInsideViewport(locator: Locator, viewportWidth: number, label: string): Promise<void> {
  const box = await readBox(locator, label);
  expect(box.left, `${label} 左沿 ${box.left.toFixed(1)}px 超出视口`).toBeGreaterThanOrEqual(-0.5);
  expect(box.right, `${label} 右沿 ${box.right.toFixed(1)}px 超出视口 ${String(viewportWidth)}px`).toBeLessThanOrEqual(viewportWidth + 0.5);
}

async function expectNoOverlap(first: Locator, second: Locator, label: string): Promise<void> {
  const a = await readBox(first, `${label}（前）`);
  const b = await readBox(second, `${label}（后）`);
  const separatedX = a.right <= b.left + 1 || b.right <= a.left + 1;
  const separatedY = a.bottom <= b.top + 1 || b.bottom <= a.top + 1;
  expect(separatedX || separatedY, `${label} 发生重叠（[${a.left.toFixed(1)},${a.right.toFixed(1)}]×[${a.top.toFixed(1)},${a.bottom.toFixed(1)}] 与 [${b.left.toFixed(1)},${b.right.toFixed(1)}]×[${b.top.toFixed(1)},${b.bottom.toFixed(1)}]）`).toBe(true);
}

async function findClipViolations(scopeSelector: string, page: Page): Promise<readonly z.infer<typeof ClipViolationSchema>[]> {
  const raw: unknown = await page.evaluate(`((selector) => {
    const root = document.querySelector(selector);
    if (root === null) return [];
    const violations = [];
    for (const el of root.querySelectorAll("span, p, button, h2, h3, code, a")) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const text = (el.innerText ?? "").replace(/\\s+/g, " ").trim();
      if (text.length === 0) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none") continue;
      if (el.classList.contains("sr-only") && rect.width <= 1.5 && rect.height <= 1.5) continue;
      const clipsX = style.overflowX === "hidden" || style.overflowX === "clip";
      if (clipsX && el.scrollWidth > el.clientWidth + 1) {
        if (style.textOverflow !== "ellipsis") {
          violations.push({ text, reason: "被切断且没有省略号", scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
        } else {
          const fontSize = parseFloat(style.fontSize) || 14;
          const minWidth = fontSize * 2.5;
          if (el.clientWidth < minWidth) {
            violations.push({ text, reason: "省略后不足三个字", scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
          }
        }
      }
    }
    return violations;
  })(${JSON.stringify(scopeSelector)})`);
  return z.array(ClipViolationSchema).parse(raw);
}

async function expectVisibleStaleHintStillChecked(page: Page, deviceId: string): Promise<void> {
  const row = page.getByTestId(`device-row-${deviceId}`);
  const hint = row.locator('p > span[aria-hidden="true"]').first();
  const srOnly = row.locator("p > span.sr-only").first();
  await hint.waitFor({ state: "visible", ...ACTION_TIMEOUT });
  expect(await srOnly.count()).toBe(1);
  const hintText = (await hint.innerText()).replace(/\s+/gu, " ").trim();
  expect(hintText.length).toBeGreaterThan(0);

  const hintSelector = `[data-testid="device-row-${deviceId}"] p > span[aria-hidden="true"]`;
  const prevStyle = z.string().nullable().parse(
    await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(hintSelector)});
      if (el === null) return null;
      const prev = el.getAttribute("style");
      el.style.display = "inline-block";
      el.style.width = "16px";
      el.style.overflowX = "hidden";
      el.style.whiteSpace = "nowrap";
      return prev;
    })()`),
  );
  try {
    const violations = await findClipViolations('[data-testid="devices-view"]', page);
    expect(violations.some((v) => v.text === hintText && v.reason === "被切断且没有省略号")).toBe(true);
  } finally {
    await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(hintSelector)});
      if (el === null) return;
      const prev = ${JSON.stringify(prevStyle)};
      if (prev === null) el.removeAttribute("style");
      else el.setAttribute("style", prev);
    })()`);
  }
}

describe.each(VIEWPORTS)("#2023 手机浏览器 $label 触屏测量", (viewport) => {
  describe.each(LOCALES)("语言 %s", (locale) => {
    it("设备页：按钮与状态同行、不重叠、撤掉弹窗与页内按钮热区到 44×44、字不被切断且页面不横滚", LONG_TIMEOUT, async () => {
      await withMobileDevicesBoard(viewport, locale, async (page) => {
        await openBoardPage(page, "devices", { press: tapEntry });
        await page.getByTestId(`device-row-${DEVICES.reenableId}`).waitFor({ state: "visible", ...ACTION_TIMEOUT });

        await expectNoHorizontalScroll(page, `设备页 ${viewport.label} ${locale}`);
        expect(await findClipViolations('[data-testid="devices-view"]', page)).toEqual([]);
        await expectVisibleStaleHintStillChecked(page, DEVICES.stalePushId);

        const currentRow = page.getByTestId(`device-row-${DEVICES.currentId}`);
        const stalePushRow = page.getByTestId(`device-row-${DEVICES.stalePushId}`);
        const staleUnusedRow = page.getByTestId(`device-row-${DEVICES.staleUnusedId}`);
        const reenableRow = page.getByTestId(`device-row-${DEVICES.reenableId}`);

        await expectSameRow(
          currentRow.getByTestId(`device-push-status-${DEVICES.currentId}`),
          currentRow.getByTestId(`device-test-push-${DEVICES.currentId}`),
          `本机设备 ${viewport.label}`,
        );
        await expectSameRow(
          stalePushRow.getByTestId(`device-push-status-${DEVICES.stalePushId}`),
          stalePushRow.getByTestId(`device-test-push-${DEVICES.stalePushId}`),
          `30 天未收到提醒设备 ${viewport.label}`,
        );

        await expectMinTapTarget(page.getByTestId("devices-add-button"), "添加设备按钮");
        await expectMinTapTarget(currentRow.getByTestId(`device-test-push-${DEVICES.currentId}`), "本机测试提醒按钮");
        await expectMinTapTarget(stalePushRow.getByTestId(`device-test-push-${DEVICES.stalePushId}`), "备用机测试提醒按钮");
        await expectMinTapTarget(stalePushRow.getByRole("button").last(), "备用机撤掉按钮");
        await expectMinTapTarget(staleUnusedRow.getByRole("button").first(), "久未用设备撤掉按钮");

        const reenableStatus = reenableRow.getByTestId(`device-push-status-${DEVICES.reenableId}`);
        const reenableTestPush = reenableRow.getByTestId(`device-test-push-${DEVICES.reenableId}`);
        const reenableRevoke = reenableRow.getByRole("button").last();
        await expectMinTapTarget(reenableTestPush, "需重开设备测试提醒按钮");
        await expectMinTapTarget(reenableRevoke, "需重开设备撤掉按钮");
        await expectInsideViewport(reenableTestPush, viewport.width, "需重开设备测试提醒按钮");
        await expectInsideViewport(reenableRevoke, viewport.width, "需重开设备撤掉按钮");
        await expectNoOverlap(reenableStatus, reenableTestPush, `需重开设备状态与测试按钮 ${viewport.label} ${locale}`);
        await expectNoOverlap(reenableTestPush, reenableRevoke, `需重开设备测试提醒与撤掉按钮 ${viewport.label} ${locale}`);

        await staleUnusedRow.getByRole("button").first().tap(ACTION_TIMEOUT);
        const dialog = page.getByTestId("device-revoke-dialog");
        await dialog.waitFor({ state: "visible", ...ACTION_TIMEOUT });
        await expectNoHorizontalScroll(page, `撤掉确认弹窗 ${viewport.label} ${locale}`);
        expect(await findClipViolations('[data-testid="device-revoke-dialog"]', page)).toEqual([]);
        const dialogButtons = dialog.getByRole("button");
        expect(await dialogButtons.count()).toBe(2);
        await expectMinTapTarget(dialogButtons.nth(0), "撤掉弹窗取消按钮");
        await expectMinTapTarget(dialogButtons.nth(1), "撤掉弹窗确认按钮");
        await expectInsideViewport(dialogButtons.nth(0), viewport.width, "撤掉弹窗取消按钮");
        await expectInsideViewport(dialogButtons.nth(1), viewport.width, "撤掉弹窗确认按钮");
        await dialogButtons.nth(0).tap(ACTION_TIMEOUT);
        await dialog.waitFor({ state: "hidden", ...ACTION_TIMEOUT });
      });
    });

    it("添加设备没有二维码时：短文案不横滚、不被切断、关闭按钮热区到 44×44", LONG_TIMEOUT, async () => {
      await withMobileDevicesBoard(viewport, locale, async (page) => {
        await openBoardPage(page, "devices", { press: tapEntry });
        await page.getByTestId("devices-add-button").waitFor({ state: "visible", ...ACTION_TIMEOUT });
        await page.getByTestId("devices-add-button").tap(ACTION_TIMEOUT);

        const panel = page.getByTestId("add-device-panel");
        await panel.getByTestId("pairing-qr-unavailable").waitFor({ state: "visible", ...ACTION_TIMEOUT });

        await expectNoHorizontalScroll(page, `添加设备无二维码 ${viewport.label} ${locale}`);
        expect(await findClipViolations('[data-testid="add-device-panel"]', page)).toEqual([]);
        await expectMinTapTarget(panel.getByRole("button").first(), "添加设备关闭按钮");

        const hintText = await panel.getByTestId("pairing-qr-unavailable").innerText();
        expect(hintText).not.toContain("orca tailscale check");
      });
    });

    it("配对页身份失效：不横滚、不被切断、提示已收短、按钮热区到 44×44", LONG_TIMEOUT, async () => {
      const expected = PAIRING_EXPIRED_CHECKS[locale];
      await withMobileDevicesBoard(viewport, locale, async (page) => {
        await page.unroute("**/api/devices");
        await page.route("**/api/devices", (route) =>
          route.fulfill({
            status: 401,
            contentType: "application/json",
            body: JSON.stringify({ defined: true, code: "UNAUTHORIZED", status: 401, message: "UNAUTHORIZED" }),
          }),
        );
        const drawer = page.getByTestId("mobile-drawer-content").filter({ visible: true }).first();
        const more = page.getByTestId("more-open-button").filter({ visible: true });
        const trigger = page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first();
        await more.first().or(trigger).first().waitFor({ state: "visible", ...ACTION_TIMEOUT });
        if ((await more.count()) === 0) {
          await trigger.tap(ACTION_TIMEOUT);
          await drawer.getByTestId("more-open-button").filter({ visible: true }).waitFor({ state: "visible", ...ACTION_TIMEOUT });
        }
        const scope = (await drawer.count()) > 0 ? drawer : page;
        await scope.getByTestId("more-open-button").filter({ visible: true }).tap(ACTION_TIMEOUT);
        const devicesEntry = page.getByTestId("more-menu-popup").getByTestId("devices-open-button").filter({ visible: true });
        await devicesEntry.waitFor({ state: "visible", ...ACTION_TIMEOUT });
        await devicesEntry.tap(ACTION_TIMEOUT);

        const alert = page.getByTestId("error-banner");
        await alert.waitFor({ state: "visible", ...ACTION_TIMEOUT });

        await expectNoHorizontalScroll(page, `配对页身份失效 ${viewport.label} ${locale}`);
        expect(await findClipViolations('[data-testid="auth-required"]', page)).toEqual([]);
        const alertText = await alert.innerText();
        expect(alertText).toMatch(expected.mustMatch);
        expect(alertText).not.toContain(expected.mustNotContain);
        await expectMinTapTarget(page.locator('[data-testid="auth-required"] button[type="submit"]'), "配对提交按钮");
        await expectMinTapTarget(page.getByTestId("locale-toggle"), "配对页切换语言按钮");
      });
    });
  });
});
