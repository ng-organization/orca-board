// @vitest-environment happy-dom
import { DeviceIdSchema, DeviceNameSchema, PushDeliveryAlertEventSchema } from "@orca-board/contract";
import { cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardStore } from "../agents/state/board-store.ts";
import { useDevicesController } from "../pairing/devices/use-devices-controller.ts";
import { detectPairingDeviceEnvironment } from "../pairing/exchange/device-environment.ts";
import { createBoardApiClient } from "../shared/api/api-client.ts";
import { installFakePushEnvironment, type FakePushEnvironment } from "../testing/board-alerts/board-alerts-browser-test-fixture.ts";
import { PageAlertStack } from "./PageAlertStack.tsx";
import { createServiceWorkerPushHandlers, type AlertDisplayOptions } from "./service-worker-push.ts";
import { useBoardPushController } from "./use-board-push-controller.ts";

const API_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const SERVER_TIME = "2026-12-20T09:30:00.000Z";
const OTHER_DEVICE_ID = DeviceIdSchema.parse("dev:0194c0a1b2c30009");

let pushEnv: FakePushEnvironment | null = null;

afterEach(() => {
  cleanup();
  pushEnv?.restore();
  pushEnv = null;
});

it("forwards keepalive: true through BoardClientContext when reporting hidden presence", async () => {
  const seenRequests: Array<{ readonly path: string; readonly keepalive: boolean | undefined }> = [];
  const fakeFetch: typeof globalThis.fetch = (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    seenRequests.push({ path: new URL(req.url).pathname, keepalive: init?.keepalive });
    return Promise.resolve(
      new Response(JSON.stringify({ serverTime: SERVER_TIME, pushSuppressed: false, suppressUntil: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  const bundle = createBoardApiClient({ baseUrl: API_ORIGIN, getToken: () => "tok-test", fetch: fakeFetch });

  await bundle.client.alerts.reportPresence({ visible: true }, { context: { keepalive: false } });
  await bundle.client.alerts.reportPresence({ visible: false }, { context: { keepalive: true } });

  expect(seenRequests).toEqual([
    { path: "/api/alerts/presence", keepalive: undefined },
    { path: "/api/alerts/presence", keepalive: true },
  ]);
});

it("sets renotify: true on push alerts so escalated alerts replace the same-tag alert visibly", async () => {
  const showNotification = vi.fn<(title: string, options: AlertDisplayOptions) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const handlers = createServiceWorkerPushHandlers({
    origin: "https://board.example",
    showNotification,
    matchWindowClients: () => Promise.resolve([]),
    openWindow: () => Promise.resolve(null),
  });

  await handlers.handlePush(
    JSON.stringify({
      title: "Claude · orca-board",
      body: "Waiting for approval",
      tag: "agent:m1:t1",
      url: "/?agent=m1:t1&focus=waiting",
      kind: "waiting",
      merged: false,
      agentId: "m1:t1",
      questionId: null,
      unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 },
    }),
  );

  expect(showNotification).toHaveBeenCalledTimes(1);
  expect(showNotification.mock.calls[0]?.[1]).toMatchObject({
    tag: "agent:m1:t1",
    renotify: true,
  });
});

it("does not show local re-enable button when an unsubscribed mobile device receives another device's push_delivery_alert", () => {
  pushEnv = installFakePushEnvironment({ device: "iphone_standalone", permission: "default" });
  const fakeFetch: typeof globalThis.fetch = () =>
    Promise.resolve(
      new Response(JSON.stringify({ serverTime: SERVER_TIME, pushSuppressed: true, suppressUntil: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  const apiBundle = createBoardApiClient({ baseUrl: API_ORIGIN, getToken: () => "tok-test", fetch: fakeFetch });
  const boardStore = createBoardStore();
  const deviceEnvironment = detectPairingDeviceEnvironment({
    userAgent: "Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    platform: "iPad",
    maxTouchPoints: 5,
    navigatorStandalone: true,
    displayModeStandalone: true,
  });

  const { result } = renderHook(() =>
    useBoardPushController({
      token: "tok-test",
      hasSnapshot: true,
      unhandledAgentCount: 0,
      latestVapidRotation: null,
      deviceEnvironment,
      apiBundle,
      boardStore,
    }),
  );

  expect(result.current.canReenableOnThisDevice(OTHER_DEVICE_ID)).toBe(false);

  const deliveryAlert = PushDeliveryAlertEventSchema.parse({
    kind: "push_delivery_alert",
    seq: 1,
    serverTime: SERVER_TIME,
    deviceId: OTHER_DEVICE_ID,
    deviceName: DeviceNameSchema.parse("交办人的 iPhone"),
    reason: "expired",
    consecutiveFailures: 0,
  });

  render(
    <PageAlertStack
      locale="zh-CN"
      pageAlerts={[]}
      pushDeliveryAlerts={[deliveryAlert]}
      showEnablePushPrompt={result.current.showEnablePushPrompt}
      showDeniedPushHint={false}
      canReenableOnThisDevice={result.current.canReenableOnThisDevice}
      onOpenAlertAgent={() => undefined}
      onDismissPageAlert={() => undefined}
      onDismissPushDeliveryAlert={() => undefined}
      onRequestPushPermission={result.current.requestPushPermission}
    />,
  );

  expect(screen.getByRole("region", { name: "页面内提醒" })).toBeTruthy();
  const banner = screen.getByTestId("push-delivery-alert");
  expect(banner.textContent).toContain("交办人的 iPhone");
  expect(within(banner).queryByRole("button", { name: "重新开启提醒" })).toBeNull();
});

it("clears sending state for a device test alert when 426 CONTRACT_VERSION_MISMATCH is handled globally", async () => {
  const onVersionMismatch = vi.fn();
  const fakeFetch: typeof globalThis.fetch = (input) => {
    const req = input instanceof Request ? input : new Request(input);
    const path = new URL(req.url).pathname;
    if (path === "/api/devices") {
      return Promise.resolve(
        new Response(JSON.stringify({ serverTime: SERVER_TIME, currentDeviceId: null, devices: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ defined: true, status: 426, code: "CONTRACT_VERSION_MISMATCH", message: "mismatch" }), {
        status: 426,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  const apiBundle = createBoardApiClient({ baseUrl: API_ORIGIN, getToken: () => "tok-test", fetch: fakeFetch });

  const { result } = renderHook(() =>
    useDevicesController({
      apiBundle,
      now: () => Date.parse(SERVER_TIME),
      onUnauthorized: () => undefined,
      onVersionMismatch,
    }),
  );

  result.current.sendTestPush(OTHER_DEVICE_ID);
  await waitFor(() => { expect(onVersionMismatch).toHaveBeenCalledTimes(1); });
  await waitFor(() => { expect(result.current.testPushStates[OTHER_DEVICE_ID]).toBeUndefined(); });
});
