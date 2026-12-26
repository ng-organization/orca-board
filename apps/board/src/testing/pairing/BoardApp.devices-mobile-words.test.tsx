// @vitest-environment happy-dom
import { enMessages, zhCnMessages, type Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { BoardAlerts } from "../../agents/alerts/BoardAlerts.tsx";
import { MobileDrawerContext } from "../../agents/shell/MobileDrawerContext.tsx";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { DevicesView } from "../../pairing/devices/DevicesView.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { HAN_RE, stripNames, visibleCopyOf } from "../board-alerts/board-alerts-copy-test-fixture.ts";
import { SERVER_MS, SERVER_TIME } from "../board-alerts/board-alerts-data-test-fixture.ts";
import { IPHONE_VIEWPORT, setViewport, tap } from "../board-alerts/board-alerts-render-test-fixture.tsx";
import { createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";

const API_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const MS_PER_DAY = 86_400_000;
const CURRENT_DEVICE_ID = "dev:0194e0a1b2c30001";
const STALE_PUSH_DEVICE_ID = "dev:0194e0a1b2c30002";
const STALE_UNUSED_DEVICE_ID = "dev:0194e0a1b2c30003";
const DEVICE_NAMES = ["Studio Mac", "Backup Phone", "Old Tablet"] as const;

const OLD_COPY = {
  testPushButtonZh: "发一条测试提醒",
  testPushButtonEn: "Send a test alert",
  staleRevokeHintZh: "已超过 30 天没用，不用了可以撤掉。",
  staleRevokeHintEn: "Unused for over 30 days — revoke it if no longer needed.",
  pushStaleHintZh: "已超过 30 天未收到提醒，建议发一条测试提醒确认",
  pushStaleHintEn: "No alerts received in over 30 days — send a test alert to confirm",
  qrUnavailableOldZh: "后台尚未识别到可用的 Tailscale HTTPS 地址",
  qrUnavailableOldEn: "No Tailscale HTTPS address is detected on the backend yet",
  qrUnavailableOldCmd: "orca tailscale check",
  unauthorizedZh: "身份凭证缺失、无效或已过期。",
  unauthorizedEn: "Credential is missing, invalid, or expired.",
} as const;

const NEW_COPY = {
  testPushButtonZh: "测试提醒",
  testPushButtonEn: "Test alert",
  staleBadgeZh: "很久没用",
  staleBadgeEn: "Inactive (30+ days)",
  pushStaleHintZh: "30 天未收到提醒",
  pushStaleHintEn: "No alerts in 30 days",
  qrUnavailableZh: "没有可用的 Tailscale 地址，请输入短码",
  pairingExpiredZh: "配对已失效，请重新配对",
} as const;

const ZH: Readonly<Record<string, unknown>> = zhCnMessages;
const EN: Readonly<Record<string, unknown>> = enMessages;

afterEach(() => {
  cleanup();
  setViewport(1024, 768);
});

function isoDaysAgo(days: number): string {
  return new Date(SERVER_MS - days * MS_PER_DAY).toISOString();
}

function makeDevicesPayload() {
  return {
    serverTime: SERVER_TIME,
    currentDeviceId: CURRENT_DEVICE_ID,
    devices: [
      {
        id: CURRENT_DEVICE_ID,
        name: "Studio Mac",
        pairedAt: isoDaysAgo(12),
        lastUsedAt: SERVER_TIME,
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
        id: STALE_PUSH_DEVICE_ID,
        name: "Backup Phone",
        pairedAt: isoDaysAgo(50),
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
        id: STALE_UNUSED_DEVICE_ID,
        name: "Old Tablet",
        pairedAt: isoDaysAgo(90),
        lastUsedAt: isoDaysAgo(35),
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

function makePairingPayloadWithoutQr() {
  return {
    code: "otc_mobile_words_no_qr_2023",
    shortCode: "K4M8N2P6",
    expiresAt: new Date(SERVER_MS + 180_000).toISOString(),
    ttlSeconds: 180,
    boardUrl: null,
  };
}

function createDevicesFetch(): typeof globalThis.fetch {
  const devicesJson = JSON.stringify(makeDevicesPayload());
  const pairingJson = JSON.stringify(makePairingPayloadWithoutQr());
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = new URL(req.url).pathname;
    if (req.method === "GET" && pathname === "/api/devices") {
      return Promise.resolve(new Response(devicesJson, { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (req.method === "POST" && pathname === "/api/pairing") {
      return Promise.resolve(new Response(pairingJson, { status: 200, headers: { "content-type": "application/json" } }));
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
}

function renderMobileDevices(locale: Locale) {
  setViewport(IPHONE_VIEWPORT.width, IPHONE_VIEWPORT.height);
  const apiBundle = createBoardApiClient({
    baseUrl: API_ORIGIN,
    getToken: () => "tok-owner",
    fetch: createDevicesFetch(),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false, networkMode: "always" } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MobileDrawerContext value={null}>
        <DevicesView
          locale={locale}
          apiBundle={apiBundle}
          now={() => SERVER_MS}
          nowMs={SERVER_MS}
          onUnauthorized={() => undefined}
          onVersionMismatch={() => undefined}
        />
      </MobileDrawerContext>
    </QueryClientProvider>,
  );
}

function renderUnauthorizedBoard(locale: Locale) {
  setViewport(IPHONE_VIEWPORT.width, IPHONE_VIEWPORT.height);
  const apiBundle = createBoardApiClient({
    baseUrl: API_ORIGIN,
    getToken: () => "tok-expired",
    fetch: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ defined: true, code: "UNAUTHORIZED", status: 401, message: "UNAUTHORIZED" }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      ),
  });
  const store = createBrowserCredentialStore(createMemoryStorage());
  store.write("tok-expired");
  return render(
    <BoardApp
      apiBundle={apiBundle}
      credentialStore={store}
      initialLocale={locale}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
      deviceEnvironment={{
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
        platform: "iPhone",
        maxTouchPoints: 5,
        navigatorStandalone: true,
        displayModeStandalone: true,
      }}
    />,
  );
}

function visibleTextWithoutSrOnly(el: Element): string {
  const clone = el.cloneNode(true);
  if (clone instanceof Element) {
    for (const hidden of clone.querySelectorAll(".sr-only, [hidden]")) {
      hidden.remove();
    }
    return clone.textContent.replace(/\s+/gu, " ").trim();
  }
  return el.textContent.replace(/\s+/gu, " ").trim();
}

function srOnlyTextOf(el: Element): string {
  return [...el.querySelectorAll(".sr-only")]
    .map((node) => node.textContent.trim())
    .filter((text) => text.length > 0)
    .join(" ");
}

describe("#2023 设备页、添加设备与配对页收短文案", () => {
  it("中文：测试提醒按钮收短且旧字消失，读屏与悬停各自保留完整说明", async () => {
    renderMobileDevices("zh-CN");
    const row = await screen.findByTestId(`device-row-${CURRENT_DEVICE_ID}`);
    const button = within(row).getByTestId(`device-test-push-${CURRENT_DEVICE_ID}`);

    expect(visibleTextWithoutSrOnly(button)).toBe(NEW_COPY.testPushButtonZh);
    expect(visibleTextWithoutSrOnly(button)).not.toContain(OLD_COPY.testPushButtonZh);
    expect(button.getAttribute("aria-label") ?? "", "按钮读屏 aria-label 须保留完整说明").toContain(OLD_COPY.testPushButtonZh);
    expect(button.getAttribute("title") ?? "", "按钮悬停 title 须保留完整说明").toContain(OLD_COPY.testPushButtonZh);
  });

  it("英文：测试提醒按钮收短且旧字消失，读屏与悬停各自保留完整说明且界面除设备名外无中文", async () => {
    renderMobileDevices("en");
    const row = await screen.findByTestId(`device-row-${CURRENT_DEVICE_ID}`);
    const button = within(row).getByTestId(`device-test-push-${CURRENT_DEVICE_ID}`);

    expect(visibleTextWithoutSrOnly(button)).toBe(NEW_COPY.testPushButtonEn);
    expect(visibleTextWithoutSrOnly(button)).not.toContain(OLD_COPY.testPushButtonEn);
    expect(button.getAttribute("aria-label") ?? "", "英文按钮读屏 aria-label 须保留完整说明").toContain(OLD_COPY.testPushButtonEn);
    expect(button.getAttribute("title") ?? "", "英文按钮悬停 title 须保留完整说明").toContain(OLD_COPY.testPushButtonEn);
    expect(HAN_RE.test(stripNames(visibleCopyOf(row), DEVICE_NAMES))).toBe(false);
  });

  it("中文：30 天未收到提醒收短为定稿，读屏通过 .sr-only 且悬停通过 title 各自保留完整句", async () => {
    renderMobileDevices("zh-CN");
    const row = await screen.findByTestId(`device-row-${STALE_PUSH_DEVICE_ID}`);
    const visibleRow = visibleTextWithoutSrOnly(row);

    expect(visibleRow).toContain(NEW_COPY.pushStaleHintZh);
    expect(visibleRow).not.toContain(OLD_COPY.pushStaleHintZh);
    const hintVisible = within(row).getByText(NEW_COPY.pushStaleHintZh);
    const hintBlock = hintVisible.closest("p") ?? hintVisible;
    expect(hintVisible.getAttribute("aria-hidden"), "短提示可见节点须标记 aria-hidden 避免读屏重复念两遍").toBe("true");
    expect(srOnlyTextOf(hintBlock), "30 天提示须通过 .sr-only 提供完整读屏句").toContain(OLD_COPY.pushStaleHintZh);
    expect(hintBlock.getAttribute("title") ?? "", "30 天提示须通过 title 提供完整悬停句").toContain(OLD_COPY.pushStaleHintZh);
  });

  it("英文：30 天未收到提醒收短且旧长句消失，读屏与悬停各自保留完整句", async () => {
    renderMobileDevices("en");
    const row = await screen.findByTestId(`device-row-${STALE_PUSH_DEVICE_ID}`);
    const visibleRow = visibleTextWithoutSrOnly(row);

    expect(visibleRow).toContain(NEW_COPY.pushStaleHintEn);
    expect(visibleRow).not.toContain(OLD_COPY.pushStaleHintEn);
    const hintVisible = within(row).getByText(NEW_COPY.pushStaleHintEn);
    const hintBlock = hintVisible.closest("p") ?? hintVisible;
    expect(hintVisible.getAttribute("aria-hidden"), "英文短提示可见节点须标记 aria-hidden").toBe("true");
    expect(srOnlyTextOf(hintBlock), "英文 30 天提示须通过 .sr-only 提供完整读屏句").toContain(OLD_COPY.pushStaleHintEn);
    expect(hintBlock.getAttribute("title") ?? "", "英文 30 天提示须通过 title 提供完整悬停句").toContain(OLD_COPY.pushStaleHintEn);
    expect(HAN_RE.test(stripNames(visibleCopyOf(row), DEVICE_NAMES))).toBe(false);
  });

  it("中文：超过 30 天没用的设备删掉重复提示句", async () => {
    renderMobileDevices("zh-CN");
    const row = await screen.findByTestId(`device-row-${STALE_UNUSED_DEVICE_ID}`);

    expect(row.textContent).not.toContain(OLD_COPY.staleRevokeHintZh);
    expect(row.textContent).toContain(NEW_COPY.staleBadgeZh);
  });

  it("英文：超过 30 天没用的设备删掉重复提示句", async () => {
    renderMobileDevices("en");
    const row = await screen.findByTestId(`device-row-${STALE_UNUSED_DEVICE_ID}`);

    expect(row.textContent).not.toContain(OLD_COPY.staleRevokeHintEn);
    expect(row.textContent).toContain(NEW_COPY.staleBadgeEn);
    expect(HAN_RE.test(stripNames(visibleCopyOf(row), DEVICE_NAMES))).toBe(false);
  });

  it("中文：添加设备没有二维码时改用定稿短句且不再出现 orca tailscale check", async () => {
    renderMobileDevices("zh-CN");
    await screen.findByTestId(`device-row-${CURRENT_DEVICE_ID}`);
    await tap(userEvent.setup(), screen.getByTestId("devices-add-button"));

    const hint = await screen.findByTestId("pairing-qr-unavailable");
    expect(hint.textContent.trim()).toBe(NEW_COPY.qrUnavailableZh);
    expect(hint.textContent).not.toContain(OLD_COPY.qrUnavailableOldZh);
    expect(hint.textContent).not.toContain(OLD_COPY.qrUnavailableOldCmd);
  });

  it("英文：添加设备没有二维码时去掉长说明和 orca tailscale check，保留 Tailscale 与 short code", async () => {
    renderMobileDevices("en");
    await screen.findByTestId(`device-row-${CURRENT_DEVICE_ID}`);
    await tap(userEvent.setup(), screen.getByTestId("devices-add-button"));

    const hint = await screen.findByTestId("pairing-qr-unavailable");
    expect(hint.textContent).not.toContain(OLD_COPY.qrUnavailableOldEn);
    expect(hint.textContent).not.toContain(OLD_COPY.qrUnavailableOldCmd);
    expect(hint.textContent).toMatch(/tailscale/iu);
    expect(hint.textContent).toMatch(/short code/iu);
    expect(HAN_RE.test(visibleCopyOf(hint))).toBe(false);
  });

  it("中文：配对页身份失效显示「配对已失效，请重新配对」，不再显示命令行用的旧报错", async () => {
    renderUnauthorizedBoard("zh-CN");
    const alert = await screen.findByTestId("error-banner");
    await waitFor(() => {
      expect(alert.textContent).toContain(NEW_COPY.pairingExpiredZh);
    });
    expect(alert.textContent).not.toContain(OLD_COPY.unauthorizedZh);
  });

  it("英文：配对页身份失效不再显示 errors.message.unauthorized 原文，且无中文", async () => {
    renderUnauthorizedBoard("en");
    const alert = await screen.findByTestId("error-banner");
    await waitFor(() => {
      expect(alert.textContent).toMatch(/pair/iu);
    });
    expect(alert.textContent).not.toContain(OLD_COPY.unauthorizedEn);
    expect(HAN_RE.test(visibleCopyOf(alert))).toBe(false);
  });

  it("中英文：看板顶部错误横幅收到 UNAUTHORIZED 显示配对已失效，不再显示命令行旧报错", () => {
    const zhView = render(
      <BoardAlerts locale="zh-CN" versionMismatch={false} isOffline={false} activeError="UNAUTHORIZED" onDismissError={() => undefined} />,
    );
    const zhAlert = within(zhView.container).getByTestId("error-banner");
    expect(zhAlert.textContent).toContain(NEW_COPY.pairingExpiredZh);
    expect(zhAlert.textContent).not.toContain(OLD_COPY.unauthorizedZh);
    zhView.unmount();

    const enView = render(
      <BoardAlerts locale="en" versionMismatch={false} isOffline={false} activeError="UNAUTHORIZED" onDismissError={() => undefined} />,
    );
    const enAlert = within(enView.container).getByTestId("error-banner");
    expect(enAlert.textContent).toMatch(/pair/iu);
    expect(enAlert.textContent).not.toContain(OLD_COPY.unauthorizedEn);
    expect(HAN_RE.test(visibleCopyOf(enAlert))).toBe(false);
  });
});

describe("#2023 守住的词（现在就绿，改完还得绿）", () => {
  it("词典中保留「很久没用」/ Inactive (30+ days)", () => {
    expect(ZH["board.devices_stale_badge"]).toBe(NEW_COPY.staleBadgeZh);
    expect(EN["board.devices_stale_badge"]).toBe(NEW_COPY.staleBadgeEn);
  });

  it("词典中 errors.message.unauthorized 原样不动（命令行共用）", () => {
    expect(ZH["errors.message.unauthorized"]).toBe(OLD_COPY.unauthorizedZh);
    expect(EN["errors.message.unauthorized"]).toBe(OLD_COPY.unauthorizedEn);
  });
});
