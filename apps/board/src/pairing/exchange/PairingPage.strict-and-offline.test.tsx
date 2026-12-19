// @vitest-environment happy-dom
import {
  Segment5BoardEventSchema,
  parseJson,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { onlineManager } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import {
  QueueStream,
  createMemoryStorage,
} from "../../testing/conversation/board-conversation-test-fixture.ts";
import {
  createBrowserCredentialStore,
  type LocationHistoryLike,
} from "../shell/auth.ts";
import type { ServiceWorkerContainerLike } from "../shell/register-service-worker.ts";

const SHORT_CODE_INPUT_NAME = /短码|配对码|short code|pairing code/iu;
const SUBMIT_BUTTON_NAME = /配对|连接|提交|pair|connect|submit/iu;
const NOW_ISO = "2026-12-15T08:00:00.000Z";
const VALID_TOKEN = `orca_${"b".repeat(43)}`;

const ExchangeBodySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("one_time_code"),
    code: z.string(),
    deviceName: z.string().optional(),
  }),
  z.object({
    kind: z.literal("short_code"),
    shortCode: z.string(),
    deviceName: z.string().optional(),
  }),
]);
type ExchangeBody = z.infer<typeof ExchangeBodySchema>;

afterEach(() => {
  onlineManager.setOnline(true);
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

function createFakeLocation(initialHash: string): {
  readonly target: LocationHistoryLike;
  readonly currentHash: () => string;
} {
  const loc = { pathname: "/", search: "", hash: initialHash };
  return {
    target: {
      location: loc,
      history: {
        replaceState: (...args) => {
          const url = typeof args[2] === "string" ? args[2] : "";
          const hashIdx = url.indexOf("#");
          loc.hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
        },
      },
    },
    currentHash: () => loc.hash,
  };
}

function makeSnapshotAdapter(): EventStreamAdapter {
  const snapshot = Segment5BoardEventSchema.parse({
    kind: "snapshot",
    seq: 1,
    serverTime: NOW_ISO,
    reason: "initial",
    projects: [
      {
        kind: "remote_repo",
        id: "repo:1111111111111111",
        machineCode: null,
        name: "demo-repo",
        agents: [
          {
            id: "m1:t1",
            terminalId: "m1:t1",
            machineCode: "m1",
            machineLabel: null,
            projectId: "repo:1111111111111111",
            name: "claude-live",
            parentTerminalId: null,
            roleLabel: null,
            groupLabel: null,
            provider: "claude_code",
            status: "idle",
            waitingKind: null,
            statusSince: NOW_ISO,
            activity: "Ready",
            turnSeq: 1,
          },
        ],
      },
    ],
  });
  return {
    subscribeEvents: (...args) => {
      const stream = new QueueStream<Segment5BoardEvent>();
      stream.push(snapshot);
      return Promise.resolve(stream.toIterable(args[1].signal));
    },
  };
}

function createControllableSwContainer(): {
  readonly container: ServiceWorkerContainerLike;
  readonly claim: () => void;
} {
  let controller: object | null = null;
  const listeners = new Set<() => void>();
  let resolveReg = (): void => undefined;
  const regPromise = new Promise<object>((resolve) => {
    resolveReg = () => {
      resolve({});
    };
  });
  return {
    container: {
      get controller() {
        return controller;
      },
      register: () => regPromise,
      addEventListener: (...args) => {
        listeners.add(args[1]);
      },
      removeEventListener: (...args) => {
        listeners.delete(args[1]);
      },
    },
    claim: () => {
      controller = {};
      resolveReg();
      for (const fn of listeners) fn();
    },
  };
}

function createDeferredExchangeFetch(exchanges: ExchangeBody[]): {
  readonly fetchFn: typeof globalThis.fetch;
  readonly resolveExchange: () => void;
} {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchFn: typeof globalThis.fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    if (new URL(req.url).pathname === "/api/pairing/exchange") {
      const parsed = parseJson(await req.text(), ExchangeBodySchema);
      exchanges.push(parsed);
      await gate;
      return new Response(
        JSON.stringify({
          token: VALID_TOKEN,
          tokenType: "Bearer",
          identity: { kind: "owner" },
          device: {
            id: "dev:0194b8c2a1f04e7b",
            name: parsed.deviceName ?? "Desktop",
            pairedAt: NOW_ISO,
            lastUsedAt: NOW_ISO,
          },
          expiresAt: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ serverTime: NOW_ISO, totalCount: 0, questions: [], groups: [] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { fetchFn, resolveExchange: release };
}

it("completes #code= auto-exchange once under React StrictMode and enters board after SW takeover", async () => {
  const user = userEvent.setup();
  const exchanges: ExchangeBody[] = [];
  const sw = createControllableSwContainer();
  const deferred = createDeferredExchangeFetch(exchanges);
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  const loc = createFakeLocation("#code=otc_strict_mode_auto_577");
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: deferred.fetchFn,
  });

  render(
    <StrictMode>
      <BoardApp
        apiBundle={apiBundle}
        eventStreamAdapter={makeSnapshotAdapter()}
        credentialStore={credentialStore}
        initialLocale="zh-CN"
        locationHistory={loc.target}
        serviceWorkerContainer={sw.container}
        pairingSuccessDelayMs={0}
        deviceEnvironment={{
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36",
          platform: "MacIntel",
          maxTouchPoints: 0,
        }}
      />
    </StrictMode>,
  );

  expect(loc.currentHash()).toBe("");
  await waitFor(() => {
    expect(exchanges).toEqual([
      { kind: "one_time_code", code: "otc_strict_mode_auto_577", deviceName: "macOS 上的 Chrome" },
    ]);
  });

  deferred.resolveExchange();
  await waitFor(() => {
    expect(credentialStore.read()).toBe(VALID_TOKEN);
  });
  expect(screen.queryByTestId("sidebar-project-list")).toBeNull();

  sw.claim();
  const list = await screen.findByTestId("sidebar-project-list");
  const toggle = list.querySelector('[data-testid^="project-row-"] [aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await waitFor(() => {
    expect(screen.getByTestId("sidebar-project-list").textContent).toContain("claude-live");
  });
  expect(exchanges).toHaveLength(1);
});

it("immediately dispatches short-code exchange when offline, shows NETWORK_ERROR alert, and re-enables submit", async () => {
  const user = userEvent.setup();
  let fetchAttempts = 0;
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => null,
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (decodeURIComponent(new URL(req.url).pathname) === "/api/pairing/exchange") {
        fetchAttempts += 1;
      }
      return Promise.reject(new TypeError("Failed to fetch"));
    },
  });

  onlineManager.setOnline(false);
  try {
    render(
      <StrictMode>
        <BoardApp
          apiBundle={apiBundle}
          credentialStore={createBrowserCredentialStore(createMemoryStorage())}
          initialLocale="zh-CN"
          locationHistory={createFakeLocation("").target}
          deviceEnvironment={{
            userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/131.0.0.0 Mobile Safari/537.36",
            platform: "Linux armv81",
            maxTouchPoints: 5,
          }}
        />
      </StrictMode>,
    );

    await user.type(screen.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME }), "w4hs-9k2m");
    await user.click(screen.getByRole("button", { name: SUBMIT_BUTTON_NAME }));

    await waitFor(() => {
      expect(fetchAttempts).toBe(1);
      expect(screen.getByRole("alert").textContent).toMatch(/连不上|不可达|无法连接|断开|网络/u);
    });
    expect(screen.getByRole("button", { name: SUBMIT_BUTTON_NAME })).toHaveProperty("disabled", false);
  } finally {
    onlineManager.setOnline(true);
  }
});
