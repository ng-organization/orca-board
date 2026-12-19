// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardStore, type BoardStore } from "../state/board-store.ts";
import {
  BoardAlerts,
  resolveVisibleBoardAlerts,
  useForegroundQuietWindow,
} from "./BoardAlerts.tsx";

const HAN_RE = /\p{Script=Han}/u;

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}

function QuietProbe(props: { readonly sessionKey: string | null; readonly boardStore: BoardStore }): ReactElement {
  const quiet = useForegroundQuietWindow(props);
  return <div data-testid="quiet-state" data-quiet={quiet ? "true" : "false"} />;
}

afterEach(() => {
  cleanup();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  vi.useRealTimers();
});

it("returns null when healthy and renders localized offline slim banner with spinning ring when disconnected", () => {
  const { container, rerender } = render(
    <BoardAlerts
      locale="zh-CN"
      versionMismatch={false}
      isOffline={false}
      activeError={null}
      onDismissError={() => undefined}
    />,
  );
  expect(container.firstChild).toBeNull();

  rerender(
    <BoardAlerts
      locale="zh-CN"
      versionMismatch={false}
      isOffline={true}
      activeError={null}
      onDismissError={() => undefined}
    />,
  );
  const zhNotice = screen.getByTestId("offline-notice");
  expect(zhNotice.getAttribute("role")).toBe("status");
  expect(zhNotice.getAttribute("aria-atomic")).toBe("true");
  expect(zhNotice.textContent).toBe("连接已断开，正在重连…");
  expect(zhNotice.querySelector("svg.animate-spin")).not.toBeNull();

  rerender(
    <BoardAlerts
      locale="en"
      versionMismatch={false}
      isOffline={true}
      activeError={null}
      onDismissError={() => undefined}
    />,
  );
  const enNotice = screen.getByTestId("offline-notice");
  expect(enNotice.textContent).toBe("Connection lost, reconnecting…");
  expect(HAN_RE.test(enNotice.textContent)).toBe(false);
});

it("renders coral error slim banner with dismiss button and version mismatch slim banner without dismiss button", () => {
  const onDismiss = vi.fn();
  const { rerender } = render(
    <BoardAlerts
      locale="zh-CN"
      versionMismatch={false}
      isOffline={false}
      activeError="RATE_LIMITED"
      rateLimitRetrySeconds={15}
      onDismissError={onDismiss}
    />,
  );
  const errBanner = screen.getByTestId("error-banner");
  expect(errBanner.getAttribute("role")).toBe("alert");
  expect(errBanner.textContent).toContain("15");
  expect(errBanner.querySelector("svg")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "知道了" }));
  expect(onDismiss).toHaveBeenCalledTimes(1);

  rerender(
    <BoardAlerts
      locale="en"
      versionMismatch={true}
      isOffline={true}
      activeError="INTERNAL_ERROR"
      onDismissError={onDismiss}
    />,
  );
  const mismatch = screen.getByRole("alert");
  expect(mismatch.textContent).toBe("The server was updated. Reloading the board to match versions.");
  expect(screen.queryByTestId("offline-notice")).toBeNull();
  expect(screen.queryByTestId("error-banner")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

it("renders update available banner with reload action and prioritizes version mismatch", () => {
  const onReloadForUpdate = vi.fn();
  const { rerender } = render(
    <BoardAlerts
      locale="zh-CN"
      versionMismatch={false}
      isOffline={false}
      activeError={null}
      updateAvailable
      onReloadForUpdate={onReloadForUpdate}
      onDismissError={() => undefined}
    />,
  );
  const banner = screen.getByTestId("update-available-banner");
  expect(banner.getAttribute("role")).toBe("status");
  expect(banner.textContent).toContain("后台有新版本");
  fireEvent.click(screen.getByRole("button", { name: "刷新看板" }));
  expect(onReloadForUpdate).toHaveBeenCalledTimes(1);

  rerender(
    <BoardAlerts
      locale="en"
      versionMismatch
      isOffline={false}
      activeError={null}
      updateAvailable
      onReloadForUpdate={onReloadForUpdate}
      onDismissError={() => undefined}
    />,
  );
  expect(screen.queryByTestId("update-available-banner")).toBeNull();
  expect(screen.getByRole("alert").textContent).toBe("The server was updated. Reloading the board to match versions.");
});

it("suppresses only offline notice and stream storeError during quiet window without swallowing user-action bannerError", () => {
  const streamOnlyQuiet = resolveVisibleBoardAlerts({
    isAuthenticated: true,
    disconnectedSinceMs: 130_000,
    isForegroundQuiet: true,
    bannerError: null,
    storeError: "NETWORK_ERROR",
  });
  expect(streamOnlyQuiet.showOfflineNotice).toBe(false);
  expect(streamOnlyQuiet.authenticatedError).toBeNull();

  const userActionNetworkError = resolveVisibleBoardAlerts({
    isAuthenticated: true,
    disconnectedSinceMs: 130_000,
    isForegroundQuiet: true,
    bannerError: "NETWORK_ERROR",
    storeError: "NETWORK_ERROR",
  });
  expect(userActionNetworkError.showOfflineNotice).toBe(false);
  expect(userActionNetworkError.authenticatedError).toBe("NETWORK_ERROR");

  const userActionRateLimit = resolveVisibleBoardAlerts({
    isAuthenticated: true,
    disconnectedSinceMs: 130_000,
    isForegroundQuiet: true,
    bannerError: "RATE_LIMITED",
    storeError: "NETWORK_ERROR",
  });
  expect(userActionRateLimit.authenticatedError).toBe("RATE_LIMITED");
});

it("closes quiet window on fast reconnect and does not reopen it on adjacent pageshow", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  const store = createBoardStore();
  store.setConnectionState("connected", Date.now());
  render(<QuietProbe sessionKey="tok-1" boardStore={store} />);
  expect(screen.getByTestId("quiet-state").getAttribute("data-quiet")).toBe("false");

  act(() => {
    setDocumentVisibility("hidden");
    store.setConnectionState("reconnecting", Date.now());
  });
  act(() => {
    setDocumentVisibility("visible");
  });
  expect(screen.getByTestId("quiet-state").getAttribute("data-quiet")).toBe("true");

  act(() => {
    store.setConnectionState("connected", Date.now());
  });
  expect(screen.getByTestId("quiet-state").getAttribute("data-quiet")).toBe("false");

  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
    window.dispatchEvent(new Event("pageshow"));
  });
  expect(screen.getByTestId("quiet-state").getAttribute("data-quiet")).toBe("false");

  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
    window.dispatchEvent(new Event("pageshow"));
  });
  expect(screen.getByTestId("quiet-state").getAttribute("data-quiet")).toBe("false");
});
