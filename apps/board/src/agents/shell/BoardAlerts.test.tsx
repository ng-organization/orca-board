// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BoardAlerts } from "./BoardAlerts.tsx";

const HAN_RE = /\p{Script=Han}/u;

afterEach(cleanup);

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
