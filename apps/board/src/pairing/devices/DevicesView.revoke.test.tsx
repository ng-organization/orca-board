// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api-client.ts";
import { DevicesView } from "./DevicesView.tsx";

const SAMPLE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const SERVER_TIME = "2026-12-15T12:00:00.000Z";
const SERVER_MS = Date.parse(SERVER_TIME);

afterEach(() => {
  cleanup();
});

function createMutableDevicesBackend() {
  const selfId = "dev:0194b8c2a1f00001";
  const spareId = "dev:0194b8c2a1f00002";
  let devices = [
    { id: selfId, name: "Host Desktop", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
    { id: spareId, name: "Spare Android", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
  ];
  const deleteCalls: string[] = [];

  const fetchFn: typeof globalThis.fetch = (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = decodeURIComponent(new URL(req.url).pathname);
    if (req.method === "GET" && pathname === "/api/devices") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            serverTime: SERVER_TIME,
            currentDeviceId: devices.some((d) => d.id === selfId) ? selfId : null,
            devices,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (req.method === "DELETE" && pathname.startsWith("/api/devices/")) {
      const targetId = pathname.slice("/api/devices/".length);
      deleteCalls.push(targetId);
      devices = devices.filter((d) => d.id !== targetId);
      return Promise.resolve(
        new Response(JSON.stringify({ deviceId: targetId, revokedAt: SERVER_TIME }), {
          status: 200, headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };

  return { selfId, spareId, deleteCalls, fetchFn };
}

function renderWithBackend(
  backend: ReturnType<typeof createMutableDevicesBackend>,
  callbacks?: { readonly onSelfRevokeStart?: () => void; readonly onSelfRevoked?: () => void },
) {
  const apiBundle = createBoardApiClient({
    baseUrl: SAMPLE_ORIGIN, getToken: () => "tok-owner", fetch: backend.fetchFn,
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false, networkMode: "always" } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <DevicesView
        locale="zh-CN" apiBundle={apiBundle} boardOrigin={SAMPLE_ORIGIN}
        now={() => SERVER_MS} nowMs={SERVER_MS} onBack={() => undefined}
        {...(callbacks?.onSelfRevokeStart !== undefined ? { onSelfRevokeStart: callbacks.onSelfRevokeStart } : {})}
        onSelfRevoked={callbacks?.onSelfRevoked ?? (() => undefined)}
        onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>,
  );
}

describe("DevicesView revoke (#573)", () => {
  it("requires secondary confirmation before revoking another device and removes row on confirm", async () => {
    const user = userEvent.setup();
    const backend = createMutableDevicesBackend();
    renderWithBackend(backend);

    const spareRow = await screen.findByTestId(`device-row-${backend.spareId}`);
    await user.click(within(spareRow).getByRole("button", { name: /撤/u }));
    expect(backend.deleteCalls).toEqual([]);

    await user.click(within(spareRow).getByRole("button", { name: /取消/u }));
    expect(backend.deleteCalls).toEqual([]);
    expect(screen.getByText("Spare Android")).toBeTruthy();

    await user.click(within(spareRow).getByRole("button", { name: /撤/u }));
    await user.click(within(spareRow).getByRole("button", { name: /确认/u }));

    await waitFor(() => {
      expect(backend.deleteCalls).toEqual([backend.spareId]);
      expect(screen.queryByText("Spare Android")).toBeNull();
    });
    expect(screen.getByText("Host Desktop")).toBeTruthy();
  });

  it("triggers onSelfRevoked when confirming revocation of currentDeviceId", async () => {
    const user = userEvent.setup();
    const backend = createMutableDevicesBackend();
    let selfRevokeStarted = 0;
    let selfRevokedDone = 0;
    renderWithBackend(backend, {
      onSelfRevokeStart: () => { selfRevokeStarted += 1; },
      onSelfRevoked: () => { selfRevokedDone += 1; },
    });

    const selfRow = await screen.findByTestId(`device-row-${backend.selfId}`);
    await user.click(within(selfRow).getByRole("button", { name: /撤/u }));
    expect(backend.deleteCalls).toEqual([]);

    await user.click(within(selfRow).getByRole("button", { name: /确认/u }));
    await waitFor(() => {
      expect(backend.deleteCalls).toEqual([backend.selfId]);
      expect(selfRevokeStarted).toBe(1);
      expect(selfRevokedDone).toBe(1);
    });
  });
});
