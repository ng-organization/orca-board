// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../../shared/api-client.ts";
import { AddDevicePanel } from "./AddDevicePanel.tsx";

const SAMPLE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface PairingPayload {
  readonly code: string;
  readonly shortCode: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
}

const FIRST_PAIRING: PairingPayload = {
  code: "otc_first_device_code_11111",
  shortCode: "W4HS9K2M",
  expiresAt: "2026-12-15T10:03:00.000Z",
  ttlSeconds: 180,
};

const SECOND_PAIRING: PairingPayload = {
  code: "otc_second_device_code_22222",
  shortCode: "8P3Q7R5T",
  expiresAt: "2026-12-15T10:06:00.000Z",
  ttlSeconds: 180,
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

it("calls pairing.create once under StrictMode, tracks countdown to expiry, regenerates, and cleans timers", async () => {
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
          locale="zh-CN" apiBundle={harness.apiBundle} boardOrigin={SAMPLE_ORIGIN}
          now={() => clockMs} onClose={() => { closedCount += 1; }}
          onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
        />
      </QueryClientProvider>
    </StrictMode>,
  );
  await flushMicrotasks();

  expect(harness.getCreateCalls()).toBe(1);
  expect(screen.getByText("W4HS-9K2M")).toBeTruthy();
  expect(screen.getByRole("img", { name: "新设备配对二维码" })).toBeTruthy();
  expect(screen.getByRole("dialog").textContent).toContain("03:00");

  act(() => { clockMs += 65_000; vi.advanceTimersByTime(65_000); });
  expect(screen.getByRole("dialog").textContent).toContain("01:55");

  act(() => { clockMs += 115_000; vi.advanceTimersByTime(115_000); });
  expect(screen.getByRole("dialog").textContent).toMatch(/已过期|过期/u);
  expect(screen.queryByText("W4HS-9K2M")).toBeNull();
  expect(screen.queryByRole("img", { name: "新设备配对二维码" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: /再来一个/u }));
  await flushMicrotasks();

  expect(harness.getCreateCalls()).toBe(2);
  expect(screen.getByText("8P3Q-7R5T")).toBeTruthy();
  expect(screen.getByRole("dialog").textContent).toContain("03:00");

  fireEvent.click(screen.getByRole("button", { name: /关闭/u }));
  expect(closedCount).toBe(1);
  view.unmount();
  expect(clearIntervalSpy).toHaveBeenCalled();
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
        locale="en" apiBundle={apiBundle} boardOrigin={SAMPLE_ORIGIN}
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
          locale="en" apiBundle={apiBundle} boardOrigin={SAMPLE_ORIGIN}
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
