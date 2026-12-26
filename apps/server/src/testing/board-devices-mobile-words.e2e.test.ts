// #2023（照 #1617）手机浏览器验收测试：390×844 与 320×568 触屏（hasTouch）。
// 塞长名字设备（含超过 30 天没用、30 天没收到提醒），验证：
// - 页面不横向滚动；
// - 每台设备的「测试提醒」按钮和推送状态在同一行；
// - 「撤掉」「测试提醒」「添加设备」「关闭」「配对」等按钮可点范围到 44×44；
// - 字不被切断又没有省略号，省略以后至少剩三个字；
// - 添加设备没有二维码时、配对页身份失效两处也量。
// 只按 DOM 几何与可见文本测量，不读源码字符串，不加固定毫秒等待。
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
} as const;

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

describe.each(VIEWPORTS)("#2023 手机浏览器 $label 触屏测量", (viewport) => {
  describe.each(LOCALES)("语言 %s", (locale) => {
    it("设备页：按钮与状态同行、热区到 44×44、字不被切断且页面不横滚", LONG_TIMEOUT, async () => {
      await withMobileDevicesBoard(viewport, locale, async (page) => {
        await openBoardPage(page, "devices", { press: tapEntry });
        await page.getByTestId(`device-row-${DEVICES.staleUnusedId}`).waitFor({ state: "visible", ...ACTION_TIMEOUT });

        await expectNoHorizontalScroll(page, `设备页 ${viewport.label} ${locale}`);
        expect(await findClipViolations('[data-testid="devices-view"]', page)).toEqual([]);

        const currentRow = page.getByTestId(`device-row-${DEVICES.currentId}`);
        const stalePushRow = page.getByTestId(`device-row-${DEVICES.stalePushId}`);
        const staleUnusedRow = page.getByTestId(`device-row-${DEVICES.staleUnusedId}`);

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
  });

  it("配对页身份失效（中文）：不横滚、不被切断、提示已收短、提交按钮热区到 44×44", LONG_TIMEOUT, async () => {
    await withMobileDevicesBoard(viewport, "zh-CN", async (page) => {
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

      await expectNoHorizontalScroll(page, `配对页身份失效 ${viewport.label}`);
      expect(await findClipViolations('[data-testid="auth-required"]', page)).toEqual([]);
      const alertText = await alert.innerText();
      expect(alertText).toContain("配对已失效，请重新配对");
      expect(alertText).not.toContain("身份凭证缺失、无效或已过期。");
      await expectMinTapTarget(page.locator('[data-testid="auth-required"] button[type="submit"]'), "配对提交按钮");
    });
  });
});
