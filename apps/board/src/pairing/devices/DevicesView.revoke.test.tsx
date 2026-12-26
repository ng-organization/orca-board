// @vitest-environment happy-dom
import { t } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { DevicesView } from "./DevicesView.tsx";

const SAMPLE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const SERVER_TIME = "2026-12-15T12:00:00.000Z";
const SERVER_MS = Date.parse(SERVER_TIME);

afterEach(() => {
  cleanup();
});

function makeJsonError(status: 401 | 426): Response {
  const code = status === 401 ? "UNAUTHORIZED" : "CONTRACT_VERSION_MISMATCH";
  return new Response(JSON.stringify({ defined: true, code, status, message: code }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createMutableDevicesBackend(options?: { readonly holdDelete?: boolean }) {
  const selfId = "dev:0194b8c2a1f00001";
  const spareId = "dev:0194b8c2a1f00002";
  const peerId = "dev:0194b8c2a1f00003";
  let devices = [
    { id: selfId, name: "Host Desktop", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
    { id: spareId, name: "Spare Android", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
    { id: peerId, name: "Peer Tablet", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
  ];
  const deleteCalls: string[] = [];
  let finishDelete: (res?: Response) => void = () => undefined;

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
      const okResponse = (): Response => {
        devices = devices.filter((d) => d.id !== targetId);
        return new Response(JSON.stringify({ deviceId: targetId, revokedAt: SERVER_TIME }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      };
      if (options?.holdDelete !== true) return Promise.resolve(okResponse());
      return new Promise((resolve) => {
        finishDelete = (override) => { resolve(override ?? okResponse()); };
      });
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };

  return { selfId, spareId, peerId, deleteCalls, fetchFn, releaseDelete: (res?: Response) => { finishDelete(res); } };
}

function renderWithBackend(
  fetchFn: typeof globalThis.fetch,
  callbacks?: {
    readonly onUnauthorized?: () => void;
    readonly onVersionMismatch?: () => void;
  },
) {
  const apiBundle = createBoardApiClient({
    baseUrl: SAMPLE_ORIGIN, getToken: () => "tok-owner", fetch: fetchFn,
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false, networkMode: "always" } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <DevicesView
        locale="zh-CN" apiBundle={apiBundle}
        now={() => SERVER_MS} nowMs={SERVER_MS}
        onUnauthorized={callbacks?.onUnauthorized ?? (() => undefined)}
        onVersionMismatch={callbacks?.onVersionMismatch ?? (() => undefined)}
      />
    </QueryClientProvider>,
  );
}

describe("DevicesView current-device omission & AlertDialog revoke (#573 / #652)", () => {
  it("omits revoke button on currentDeviceId row while showing current-device badge", async () => {
    const backend = createMutableDevicesBackend();
    renderWithBackend(backend.fetchFn);

    const selfRow = await screen.findByTestId(`device-row-${backend.selfId}`);
    expect(selfRow.textContent).toContain("本机");
    expect(within(selfRow).queryByRole("button", { name: /撤|revoke/iu })).toBeNull();
  });

  it("opens Base UI AlertDialog for another device, restores focus on Esc/cancel without DELETE, and removes row on confirm", async () => {
    const user = userEvent.setup();
    const backend = createMutableDevicesBackend();
    renderWithBackend(backend.fetchFn);

    const spareRow = await screen.findByTestId(`device-row-${backend.spareId}`);
    const revokeBtn = within(spareRow).getByRole("button", { name: /撤掉/u });
    await user.click(revokeBtn);

    const firstDialog = await screen.findByRole("alertdialog");
    expect(firstDialog.textContent).toContain("Spare Android");
    expect(backend.deleteCalls).toEqual([]);

    await user.keyboard("{Escape}");
    await waitFor(() => { expect(screen.queryByRole("alertdialog")).toBeNull(); });
    expect(backend.deleteCalls).toEqual([]);
    await waitFor(() => { expect(document.activeElement).toBe(revokeBtn); });

    await user.click(revokeBtn);
    const secondDialog = await screen.findByRole("alertdialog");
    await user.click(within(secondDialog).getByRole("button", { name: /取消/u }));
    await waitFor(() => { expect(screen.queryByRole("alertdialog")).toBeNull(); });
    expect(backend.deleteCalls).toEqual([]);
    await waitFor(() => { expect(document.activeElement).toBe(revokeBtn); });

    await user.click(revokeBtn);
    const thirdDialog = await screen.findByRole("alertdialog");
    await user.click(within(thirdDialog).getByRole("button", { name: /确认撤掉/u }));

    await waitFor(() => {
      expect(backend.deleteCalls).toEqual([backend.spareId]);
      expect(screen.queryByText("Spare Android")).toBeNull();
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
    expect(screen.getByText("Host Desktop")).toBeTruthy();
  });
});

describe("DevicesView in-flight guards & unmount error dispatch (#573 / #652)", () => {
  it("后台没给步骤的撤掉失败：写「撤掉设备失败」，不写成读取设备列表失败", async () => {
    const user = userEvent.setup();
    const backend = createMutableDevicesBackend({ holdDelete: true });
    renderWithBackend(backend.fetchFn);
    const row = await screen.findByTestId(`device-row-${backend.spareId}`);
    await user.click(within(row).getByRole("button", { name: /撤掉/u }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /确认撤掉/u }));
    await waitFor(() => { expect(backend.deleteCalls).toEqual([backend.spareId]); });
    backend.releaseDelete(new Response(
      JSON.stringify({ defined: false, status: 500, code: "INTERNAL_SERVER_ERROR", message: "Internal server error" }),
      { status: 500, headers: { "content-type": "application/json" } },
    ));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(t("zh-CN", "errors.step.devices_revoke"));
    expect(alert.textContent).not.toContain(t("zh-CN", "errors.step.devices_list"));
    expect(screen.getByTestId("devices-list")).toBeTruthy();
  });

  it("disables other device rows revoke buttons and dialog controls while a revocation is in flight", async () => {
    const user = userEvent.setup();
    const backend = createMutableDevicesBackend({ holdDelete: true });
    renderWithBackend(backend.fetchFn);

    const spareRow = await screen.findByTestId(`device-row-${backend.spareId}`);
    const peerRow = screen.getByTestId(`device-row-${backend.peerId}`);
    await user.click(within(spareRow).getByRole("button", { name: /撤掉/u }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: /确认撤掉/u }));

    expect(within(dialog).getByRole("button", { name: /撤掉中…/u }).hasAttribute("disabled")).toBe(true);
    expect(within(dialog).getByRole("button", { name: /取消/u }).hasAttribute("disabled")).toBe(true);
    expect(within(peerRow).getByRole("button", { name: /撤掉/u, hidden: true }).hasAttribute("disabled")).toBe(true);

    backend.releaseDelete();
    await waitFor(() => {
      expect(screen.queryByTestId(`device-row-${backend.spareId}`)).toBeNull();
      expect(within(peerRow).getByRole("button", { name: /撤掉/u }).hasAttribute("disabled")).toBe(false);
    });
  });

  it("dispatches global 401 and 426 errors even if DevicesView unmounted while list or revoke was in flight", async () => {
    let listStarted = false;
    let settleList: (res: Response) => void = () => undefined;
    let unauthorizedCount = 0;
    let mismatchCount = 0;
    const listView = renderWithBackend(
      () => new Promise((resolve) => { listStarted = true; settleList = resolve; }),
      {
        onUnauthorized: () => { unauthorizedCount += 1; },
        onVersionMismatch: () => { mismatchCount += 1; },
      },
    );
    await waitFor(() => { expect(listStarted).toBe(true); });
    listView.unmount();
    settleList(makeJsonError(401));
    await waitFor(() => { expect(unauthorizedCount).toBe(1); });

    const user = userEvent.setup();
    const backend = createMutableDevicesBackend({ holdDelete: true });
    const revokeView = renderWithBackend(backend.fetchFn, {
      onUnauthorized: () => { unauthorizedCount += 1; },
      onVersionMismatch: () => { mismatchCount += 1; },
    });
    const spareRow = await screen.findByTestId(`device-row-${backend.spareId}`);
    await user.click(within(spareRow).getByRole("button", { name: /撤掉/u }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: /确认撤掉/u }));
    await waitFor(() => { expect(backend.deleteCalls).toHaveLength(1); });
    revokeView.unmount();
    backend.releaseDelete(makeJsonError(426));
    await waitFor(() => { expect(mismatchCount).toBe(1); });
  });
});
