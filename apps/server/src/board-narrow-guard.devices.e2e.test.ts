import { API_PREFIX } from "@orca-board/contract";
import { expect, it } from "vitest";
import { withBoardBrowserContext } from "./board-browser-test-fixture.ts";
import { openBoardPage, tapEntry } from "./testing/board-open-page-test-fixture.ts";
import {
  DEFAULT_NARROW_VIEWPORT,
  NARROW_GUARD_LOCALES,
  NARROW_GUARD_LONG_CONTENT,
  NARROW_GUARD_VIEWPORTS,
  measureNarrowPageViolations,
  withNarrowGuardBoard,
} from "./testing/board-narrow-guard-test-fixture.ts";

const NOW_ISO = "2026-12-09T09:30:00.000Z";
const DEVICE_NAME_ZH = "用于窄屏溢出回归检查的超长已配对手机设备名称测试一二三四五六";

for (const locale of NARROW_GUARD_LOCALES) {
  it(`窄屏检查 devices（${locale}）：390/320 长设备名设备页无横向溢出、切断无省略或小热区`, async () => {
    await withNarrowGuardBoard(`devices-${locale}`, async (env) => {
      await withBoardBrowserContext({ locale, viewport: DEFAULT_NARROW_VIEWPORT, hasTouch: true }, async (context) => {
        const deviceName =
          locale === "zh-CN"
            ? DEVICE_NAME_ZH
            : NARROW_GUARD_LONG_CONTENT.deviceNameEn;
        await context.route((url) => url.pathname === `${API_PREFIX}/devices`, async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              serverTime: NOW_ISO,
              currentDeviceId: "dev:0000000000000001",
              devices: [
                {
                  id: "dev:0000000000000001",
                  name: deviceName,
                  pairedAt: NOW_ISO,
                  lastUsedAt: NOW_ISO,
                },
              ],
            }),
          });
        });
        const page = await context.newPage();
        await page.goto(new URL(`/#code=${encodeURIComponent(env.code)}`, env.server.baseUrl).href);
        await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 8_000 });
        await openBoardPage(page, "devices", { press: tapEntry, triggerPressMs: 5_000 });
        await page.getByText(deviceName).first().waitFor({ state: "visible", timeout: 5_000 });
        for (const viewport of NARROW_GUARD_VIEWPORTS) {
          await page.setViewportSize(viewport);
          const measured = await measureNarrowPageViolations(page);
          expect(measured.pageOverflow, `${locale} ${String(viewport.width)}px 设备页无横向滚动`).toBeLessThanOrEqual(1);
          expect(measured.clippedWithoutEllipsis, `${locale} ${String(viewport.width)}px 设备页无切断无省略号`).toEqual([]);
          expect(measured.ellipsisUnderThreeChars, `${locale} ${String(viewport.width)}px 设备页无省略后不足 3 字`).toEqual([]);
          expect(measured.tinyHitTarget, `${locale} ${String(viewport.width)}px 设备页热区 >= 44px`).toEqual([]);
        }
      });
    });
  });
}
