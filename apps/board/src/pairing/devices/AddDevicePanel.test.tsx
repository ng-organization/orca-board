// @vitest-environment happy-dom
import type { OneTimeCode } from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { AddDevicePanel } from "./AddDevicePanel.tsx";
import { buildPairingQrUrl, buildQrSvgModel } from "./QrCodeSvg.tsx";

const SAMPLE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const HTTPS_PREFIX = ["https", "://"].join("");
const TS_BOARD_URL_443 = `${HTTPS_PREFIX}m1.tailnet.example`;
const TS_BOARD_URL_8443 = `${HTTPS_PREFIX}m1.tailnet.example:8443`;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface PairingPayload {
  readonly code: OneTimeCode;
  readonly shortCode: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
  readonly boardUrl: string | null;
}

const FIRST_PAIRING: PairingPayload = {
  code: "otc_first_device_code_11111",
  shortCode: "W4HS9K2M",
  expiresAt: "2026-12-15T10:03:00.000Z",
  ttlSeconds: 180,
  boardUrl: TS_BOARD_URL_443,
};

const SECOND_PAIRING: PairingPayload = {
  code: "otc_second_device_code_22222",
  shortCode: "8P3Q7R5T",
  expiresAt: "2026-12-15T10:06:00.000Z",
  ttlSeconds: 180,
  boardUrl: TS_BOARD_URL_8443,
};

const UNAVAILABLE_PAIRING: PairingPayload = {
  code: "otc_no_tailscale_code_33333",
  shortCode: "4K9M2N7P",
  expiresAt: "2026-12-15T10:03:00.000Z",
  ttlSeconds: 180,
  boardUrl: null,
};

function createPairingTestBundle(payloads: readonly PairingPayload[]) {
  let createCalls = 0;
  const apiBundle = createBoardApiClient({
    baseUrl: SAMPLE_ORIGIN,
    getToken: () => "tok-owner",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method === "POST" && new URL(req.url).pathname === "/api/pairing") {
        const next = payloads[Math.min(createCalls, payloads.length - 1)] ?? FIRST_PAIRING;
        createCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify(next), { status: 200, headers: { "content-type": "application/json" } }),
        );
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    },
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false, networkMode: "always" } },
  });
  return { apiBundle, queryClient, getCreateCalls: () => createCalls };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

it("calls pairing.create once under StrictMode, encodes verified boardUrl (443 and 8443) in QR SVG, tracks countdown, regenerates, and cleans timers", async () => {
  vi.useFakeTimers();
  let clockMs = Date.parse("2026-12-15T10:00:00.000Z");
  vi.setSystemTime(clockMs);
  const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
  const harness = createPairingTestBundle([FIRST_PAIRING, SECOND_PAIRING]);
  let closedCount = 0;

  const view = render(
    <StrictMode>
      <QueryClientProvider client={harness.queryClient}>
        <AddDevicePanel
          locale="zh-CN" apiBundle={harness.apiBundle}
          now={() => clockMs} onClose={() => { closedCount += 1; }}
          onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
        />
      </QueryClientProvider>
    </StrictMode>,
  );
  await flushMicrotasks();

  expect(harness.getCreateCalls()).toBe(1);
  expect(screen.getByText("W4HS-9K2M")).toBeTruthy();
  const firstSvg = screen.getByTestId("pairing-qr-svg");
  expect(firstSvg.querySelector("path")?.getAttribute("d")).toBe(
    buildQrSvgModel(buildPairingQrUrl(TS_BOARD_URL_443, FIRST_PAIRING.code)).pathData,
  );
  expect(screen.getByRole("dialog").textContent).toContain("03:00");

  act(() => { clockMs += 65_000; vi.advanceTimersByTime(65_000); });
  expect(screen.getByRole("dialog").textContent).toContain("01:55");

  act(() => { clockMs += 115_000; vi.advanceTimersByTime(115_000); });
  expect(screen.getByRole("dialog").textContent).toMatch(/已过期|过期/u);
  expect(screen.queryByText("W4HS-9K2M")).toBeNull();
  expect(screen.queryByTestId("pairing-qr-svg")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: /重新生成配对码/u }));
  await flushMicrotasks();

  expect(harness.getCreateCalls()).toBe(2);
  expect(screen.getByText("8P3Q-7R5T")).toBeTruthy();
  const secondSvg = screen.getByTestId("pairing-qr-svg");
  expect(secondSvg.querySelector("path")?.getAttribute("d")).toBe(
    buildQrSvgModel(buildPairingQrUrl(TS_BOARD_URL_8443, SECOND_PAIRING.code)).pathData,
  );
  expect(screen.getByRole("dialog").textContent).toContain("03:00");

  fireEvent.click(screen.getByRole("button", { name: /关闭/u }));
  expect(closedCount).toBe(1);
  view.unmount();
  expect(clearIntervalSpy).toHaveBeenCalled();
});

it.each([
  { locale: "zh-CN" as const, reasonRe: /没有可用的 Tailscale 地址，请输入短码/u, expectHan: true },
  { locale: "en" as const, reasonRe: /no tailscale address available/iu, expectHan: false },
])("omits QR SVG and renders localized Tailscale guidance while keeping 8-char short code and countdown when boardUrl is null ($locale)", async ({ locale, reasonRe, expectHan }) => {
  const clockMs = Date.parse("2026-12-15T10:00:00.000Z");
  const harness = createPairingTestBundle([UNAVAILABLE_PAIRING]);

  render(
    <QueryClientProvider client={harness.queryClient}>
      <AddDevicePanel
        locale={locale} apiBundle={harness.apiBundle}
        now={() => clockMs} onClose={() => undefined}
        onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => { expect(screen.getByText("4K9M-2N7P")).toBeTruthy(); });

  expect(screen.queryByTestId("pairing-qr-svg")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  const dialogText = screen.getByRole("dialog").textContent;
  expect(dialogText).toContain("03:00");
  expect(dialogText).toMatch(/tailscale|orca\s+(?:tailscale|pair)/iu);
  expect(dialogText).toMatch(reasonRe);
  expect(/\p{Script=Han}/u.test(dialogText)).toBe(expectHan);
});

it("renders English strings without Han characters and routes 401 to onUnauthorized", async () => {
  let unauthorizedCount = 0;
  const apiBundle = createBoardApiClient({
    baseUrl: SAMPLE_ORIGIN,
    getToken: () => "tok-revoked",
    fetch: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ defined: true, code: "UNAUTHORIZED", status: 401, message: "UNAUTHORIZED" }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      ),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false, networkMode: "always" } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <AddDevicePanel
        locale="en" apiBundle={apiBundle}
        now={() => Date.parse("2026-12-15T10:00:00.000Z")}
        onClose={() => undefined}
        onUnauthorized={() => { unauthorizedCount += 1; }}
        onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>,
  );

  await waitFor(() => { expect(unauthorizedCount).toBe(1); });
  expect(/\p{Script=Han}/u.test(screen.getByRole("dialog").textContent)).toBe(false);
});

it("still dispatches global 401 and 426 callbacks if AddDevicePanel unmounts while pairing.create is in flight", async () => {
  const statuses: readonly (401 | 426)[] = [401, 426];
  let unauthorizedCount = 0;
  let versionMismatchCount = 0;

  for (const status of statuses) {
    let fetchStarted = false;
    let finishCreate: (res: Response) => void = () => undefined;
    const apiBundle = createBoardApiClient({
      baseUrl: SAMPLE_ORIGIN,
      getToken: () => "tok-owner",
      fetch: () =>
        new Promise((resolve) => {
          fetchStarted = true;
          finishCreate = resolve;
        }),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false, networkMode: "always" } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <AddDevicePanel
          locale="en" apiBundle={apiBundle}
          now={() => Date.parse("2026-12-15T10:00:00.000Z")}
          onClose={() => undefined}
          onUnauthorized={() => { unauthorizedCount += 1; }}
          onVersionMismatch={() => { versionMismatchCount += 1; }}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => { expect(fetchStarted).toBe(true); });
    view.unmount();
    const code = status === 401 ? "UNAUTHORIZED" : "CONTRACT_VERSION_MISMATCH";
    finishCreate(new Response(
      JSON.stringify({ defined: true, code, status, message: code }),
      { status, headers: { "content-type": "application/json" } },
    ));
  }

  await waitFor(() => {
    expect(unauthorizedCount).toBe(1);
    expect(versionMismatchCount).toBe(1);
  });
});

function createFailingThenSucceedingPairingBundle() {
  let attempt = 0;
  const apiBundle = createBoardApiClient({
    baseUrl: SAMPLE_ORIGIN,
    getToken: () => "tok-owner",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method !== "POST" || new URL(req.url).pathname !== "/api/pairing") {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              defined: true,
              code: "INTERNAL_ERROR",
              status: 500,
              message: "INTERNAL_ERROR",
              data: {
                params: { errorId: "E-8A9B0C", step: "pairing.create", summary: "tailscale status probe timed out" },
                retryable: true,
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify(FIRST_PAIRING), { status: 200, headers: { "content-type": "application/json" } }));
    },
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false, networkMode: "always" } },
  });
  return { apiBundle, queryClient, getAttempts: () => attempt };
}

it("shows detailed internal error with step, errorId, expandable summary, and lets user regenerate pairing code", async () => {
  const harness = createFailingThenSucceedingPairingBundle();
  render(
    <QueryClientProvider client={harness.queryClient}>
      <AddDevicePanel
        locale="zh-CN" apiBundle={harness.apiBundle}
        now={() => Date.parse("2026-12-15T10:00:00.000Z")}
        onClose={() => undefined}
        onUnauthorized={() => undefined}
        onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>,
  );

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("生成配对码失败");
  expect(alert.textContent).toContain("E-8A9B0C");
  expect(alert.textContent).not.toContain("tailscale status probe timed out");

  const toggle = screen.getByRole("button", { name: /查看原因/u });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(alert.textContent).toContain("tailscale status probe timed out");

  fireEvent.click(screen.getByRole("button", { name: /重新生成配对码/u }));
  await waitFor(() => { expect(screen.getByText("W4HS-9K2M")).toBeTruthy(); });
  expect(harness.getAttempts()).toBe(2);
});
