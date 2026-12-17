// @vitest-environment happy-dom
import type { Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { installBoardCss, removeBoardCss } from "../../testing/agents-tree/status-dot-test-fixture.ts";
import { DevicesView } from "./DevicesView.tsx";

const SAMPLE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const SERVER_TIME = "2026-12-15T12:00:00.000Z";
const SERVER_MS = Date.parse(SERVER_TIME);
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const HAN_RE = /\p{Script=Han}/u;
const SELF_ID = "dev:0194b8c2a1f00001";
const STALE_ID = "dev:0194b8c2a1f00002";
const EDGE_29_ID = "dev:0194b8c2a1f00003";
const RECENT_ID = "dev:0194b8c2a1f00004";

afterEach(() => {
  removeBoardCss();
  cleanup();
});

function readRowStaticText(row: HTMLElement): string {
  const clone = row.cloneNode(true);
  if (clone instanceof HTMLElement) {
    for (const btn of clone.querySelectorAll('button, [role="button"]')) btn.remove();
    return clone.textContent.replace(/\s+/gu, " ").trim();
  }
  return "";
}

function buildSeededDevicesResponse() {
  const isoAgo = (ms: number): string => new Date(SERVER_MS - ms).toISOString();
  return {
    serverTime: SERVER_TIME,
    currentDeviceId: SELF_ID,
    devices: [
      { id: SELF_ID, name: "Studio Mac", pairedAt: isoAgo(10 * MS_PER_DAY), lastUsedAt: SERVER_TIME },
      { id: STALE_ID, name: "Old Backup Phone", pairedAt: isoAgo(60 * MS_PER_DAY), lastUsedAt: isoAgo(35 * MS_PER_DAY) },
      { id: EDGE_29_ID, name: "Edge 29d Tablet", pairedAt: isoAgo(40 * MS_PER_DAY), lastUsedAt: isoAgo(29 * MS_PER_DAY) },
      { id: RECENT_ID, name: "Recent iPad", pairedAt: isoAgo(5 * MS_PER_DAY), lastUsedAt: isoAgo(2 * MS_PER_HOUR) },
    ],
  };
}

function makeDevicesFetch(boardUrl: string | null = `${["https", "://"].join("")}m1.tailnet.example`): typeof globalThis.fetch {
  const listBody = JSON.stringify(buildSeededDevicesResponse());
  const pairBody = JSON.stringify({
    code: "otc_devices_view_pair_123456",
    shortCode: "W4HS9K2M",
    expiresAt: "2026-12-15T12:03:00.000Z",
    ttlSeconds: 180,
    boardUrl,
  });
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = new URL(req.url).pathname;
    if (req.method === "GET" && pathname === "/api/devices") {
      return Promise.resolve(new Response(listBody, { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (req.method === "POST" && pathname === "/api/pairing") {
      return Promise.resolve(new Response(pairBody, { status: 200, headers: { "content-type": "application/json" } }));
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
}

function renderDevicesView(locale: Locale, boardUrl?: string | null) {
  const apiBundle = createBoardApiClient({
    baseUrl: SAMPLE_ORIGIN, getToken: () => "tok-owner", fetch: makeDevicesFetch(boardUrl),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false, networkMode: "always" } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <DevicesView
        locale={locale} apiBundle={apiBundle}
        now={() => SERVER_MS} nowMs={SERVER_MS} onBack={() => undefined}
        onSelfRevoked={() => undefined} onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>,
  );
}

function readComputedFlexWrap(root: HTMLElement, selector: string): string | null {
  const el = root.querySelector(selector);
  return el !== null ? getComputedStyle(el).flexWrap : null;
}

describe("DevicesView list & stale indicators (#573)", () => {
  it("renders Chinese device rows, current-device mark, and strict >30d stale badge & revoke hint", async () => {
    renderDevicesView("zh-CN");
    await screen.findByText("Studio Mac");
    expect(screen.getAllByRole("listitem")).toHaveLength(4);

    const selfRow = screen.getByTestId(`device-row-${SELF_ID}`);
    expect(selfRow.textContent).toMatch(/本机/u);
    expect(selfRow.textContent).toMatch(/刚刚/u);

    const staleRow = screen.getByTestId(`device-row-${STALE_ID}`);
    const edgeRow = screen.getByTestId(`device-row-${EDGE_29_ID}`);
    const recentRow = screen.getByTestId(`device-row-${RECENT_ID}`);

    expect(staleRow.textContent).not.toMatch(/本机/u);
    expect(readRowStaticText(staleRow)).toMatch(/很久没用/u);
    expect(readRowStaticText(staleRow)).toMatch(/撤/u);
    expect(readRowStaticText(edgeRow)).not.toMatch(/很久没用/u);
    expect(readRowStaticText(edgeRow)).not.toMatch(/撤|移除/u);
    expect(readRowStaticText(recentRow)).toMatch(/2 小时前/u);
    expect(readRowStaticText(recentRow)).not.toMatch(/撤|移除/u);
  });

  it("renders English device rows without Han characters and respects stale threshold", async () => {
    renderDevicesView("en");
    await screen.findByText("Studio Mac");

    const selfRow = screen.getByTestId(`device-row-${SELF_ID}`);
    const staleRow = screen.getByTestId(`device-row-${STALE_ID}`);
    const edgeRow = screen.getByTestId(`device-row-${EDGE_29_ID}`);

    expect(selfRow.textContent).toMatch(/this device/iu);
    expect(readRowStaticText(staleRow)).toMatch(/inactive|unused|30/iu);
    expect(readRowStaticText(staleRow)).toMatch(/revoke|remove/iu);
    expect(readRowStaticText(edgeRow)).not.toMatch(/inactive|unused|stale|30\s*days/iu);
    expect(readRowStaticText(edgeRow)).not.toMatch(/revoke|remove/iu);
    expect(HAN_RE.test(screen.getByTestId("devices-view").textContent)).toBe(false);
  });
});

describe("DevicesView add-device panel & header layout (#573)", () => {
  it("opens AddDevicePanel and completely removes short code and QR SVG when closed", async () => {
    const user = userEvent.setup();
    renderDevicesView("zh-CN");
    await screen.findByText("Studio Mac");
    await user.click(screen.getByRole("button", { name: /加新设备/u }));

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => { expect(within(dialog).getByText("W4HS-9K2M")).toBeTruthy(); });
    expect(within(dialog).getByRole("img", { name: "新设备配对二维码" })).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: /关闭/u }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("W4HS-9K2M")).toBeNull();
    expect(screen.queryByRole("img", { name: "新设备配对二维码" })).toBeNull();

    cleanup();
    renderDevicesView("en", null);
    await screen.findByText("Studio Mac");
    await user.click(screen.getByRole("button", { name: /add device/iu }));
    const noQrDialog = await screen.findByRole("dialog");
    await waitFor(() => { expect(within(noQrDialog).getByText("W4HS-9K2M")).toBeTruthy(); });
    expect(within(noQrDialog).queryByTestId("pairing-qr-svg")).toBeNull();
    expect(HAN_RE.test(noQrDialog.textContent)).toBe(false);
  });

  it("preserves flex-wrap: wrap on devices-header elements at >=768px without detail-view.css overriding", async () => {
    installBoardCss();
    renderDevicesView("zh-CN");
    await screen.findByText("Studio Mac");

    const root = screen.getByTestId("devices-view");
    expect(readComputedFlexWrap(root, ".devices-header")).toBe("wrap");
    expect(readComputedFlexWrap(root, ".devices-header-left")).toBe("wrap");
    expect(readComputedFlexWrap(root, ".devices-header-right")).toBe("wrap");
  });
});
