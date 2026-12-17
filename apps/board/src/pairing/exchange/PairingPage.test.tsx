// @vitest-environment happy-dom
import {
  Segment5BoardEventSchema,
  parseJson,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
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

const HAN_RE = /\p{Script=Han}/u;
const SHORT_CODE_INPUT_NAME = /短码|配对码|short code|pairing code/iu;
const DEVICE_NAME_INPUT_NAME = /设备名|device name/iu;
const SUBMIT_BUTTON_NAME = /配对|连接|提交|pair|connect|submit/iu;
const NOW_ISO = "2026-12-15T08:00:00.000Z";
const VALID_TOKEN = `orca_${"a".repeat(43)}`;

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
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

function createFakeLocation(initialHash: string): {
  readonly target: LocationHistoryLike;
  readonly currentHash: () => string;
  readonly pushHash: (hash: string) => void;
} {
  const loc = { pathname: "/", search: "", hash: initialHash };
  const listeners = new Set<() => void>();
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
      addEventListener: (...args) => {
        listeners.add(args[1]);
      },
      removeEventListener: (...args) => {
        listeners.delete(args[1]);
      },
    },
    currentHash: () => loc.hash,
    pushHash: (hash) => {
      loc.hash = hash;
      for (const fn of listeners) fn();
    },
  };
}

function makeSnapshotAdapter(): EventStreamAdapter {
  const snapshot = Segment5BoardEventSchema.parse({
    kind: "snapshot", seq: 1, serverTime: NOW_ISO, reason: "initial",
    projects: [{
      kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "demo-repo",
      agents: [{
        id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
        projectId: "repo:1111111111111111", name: "claude-live", parentTerminalId: null,
        roleLabel: null, groupLabel: null, provider: "claude_code", status: "idle",
        waitingKind: null, statusSince: NOW_ISO, activity: "Ready", turnSeq: 1,
      }],
    }],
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

function makeExchangeFetch(
  exchanges: ExchangeBody[],
  fallbackName: string,
): typeof globalThis.fetch {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    if (new URL(req.url).pathname === "/api/pairing/exchange") {
      const parsed = parseJson(await req.text(), ExchangeBodySchema);
      exchanges.push(parsed);
      return new Response(
        JSON.stringify({
          token: VALID_TOKEN,
          tokenType: "Bearer",
          identity: { kind: "owner" },
          device: {
            id: "dev:0194b8c2a1f04e7b",
            name: parsed.deviceName ?? fallbackName,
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
}

it("shows Add to Home Screen guide on iPhone and iPad Safari without consuming #code=", async () => {
  const user = userEvent.setup();
  const exchanges: ExchangeBody[] = [];
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => null,
    fetch: makeExchangeFetch(exchanges, "iPad"),
  });
  const loc = createFakeLocation("#code=otc_should_not_be_consumed_12345");

  render(
    <BoardApp
      apiBundle={apiBundle}
      credentialStore={createBrowserCredentialStore(createMemoryStorage())}
      initialLocale="zh-CN"
      locationHistory={loc.target}
      deviceEnvironment={{
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 5,
        navigatorStandalone: false,
        displayModeStandalone: false,
      }}
    />,
  );

  const mainTextZh = screen.getByRole("main").textContent;
  expect(mainTextZh).toMatch(/主屏幕/u);
  expect(mainTextZh).toMatch(/分享|添加/u);
  expect(screen.queryByRole("textbox", { name: SHORT_CODE_INPUT_NAME })).toBeNull();
  loc.pushHash("#code=otc_second_attempt_12345");
  expect(exchanges).toEqual([]);

  await user.click(screen.getByTestId("locale-toggle"));
  const mainTextEn = screen.getByRole("main").textContent;
  expect(mainTextEn).toMatch(/Home Screen/iu);
  expect(HAN_RE.test(mainTextEn)).toBe(false);
});

it("pairs standalone iPhone via lowercase hyphenated short code and custom device name after SW takeover", async () => {
  const user = userEvent.setup();
  const exchanges: ExchangeBody[] = [];
  const sw = createControllableSwContainer();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: makeExchangeFetch(exchanges, "iPhone"),
  });

  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={makeSnapshotAdapter()}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      locationHistory={createFakeLocation("").target}
      serviceWorkerContainer={sw.container}
      deviceEnvironment={{
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) Mobile/15E148 Safari/604.1",
        platform: "iPhone",
        maxTouchPoints: 5,
        navigatorStandalone: true,
        displayModeStandalone: true,
      }}
    />,
  );

  const nameInput = screen.getByRole("textbox", { name: DEVICE_NAME_INPUT_NAME });
  expect(nameInput).toHaveProperty("value", "iPhone");
  await user.clear(nameInput);
  await user.type(nameInput, "Pocket Backup 577");
  await user.type(screen.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME }), "w4hs-9k2m");
  await user.click(screen.getByRole("button", { name: SUBMIT_BUTTON_NAME }));

  await waitFor(() => {
    expect(exchanges).toEqual([
      { kind: "short_code", shortCode: "W4HS9K2M", deviceName: "Pocket Backup 577" },
    ]);
  });
  expect(screen.queryByTestId("sidebar-project-list")).toBeNull();

  sw.claim();
  const list = await screen.findByTestId("sidebar-project-list");
  const toggle = list.querySelector('[data-testid^="project-row-"] [aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await waitFor(() => {
    expect(screen.getByTestId("sidebar-project-list").textContent).toContain("claude-live");
  });
});

it("auto-exchanges #code= with default deviceName, strips hash, and gates board entry on SW takeover", async () => {
  const user = userEvent.setup();
  const exchanges: ExchangeBody[] = [];
  const sw = createControllableSwContainer();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  const loc = createFakeLocation("#code=otc_desktop_auto_123456");
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: makeExchangeFetch(exchanges, "Desktop"),
  });

  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={makeSnapshotAdapter()}
      credentialStore={credentialStore}
      initialLocale="en"
      locationHistory={loc.target}
      serviceWorkerContainer={sw.container}
      deviceEnvironment={{
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }}
    />,
  );

  expect(loc.currentHash()).toBe("");
  await waitFor(() => {
    expect(exchanges).toEqual([
      { kind: "one_time_code", code: "otc_desktop_auto_123456", deviceName: "Chrome on macOS" },
    ]);
  });
  expect(screen.queryByTestId("sidebar-project-list")).toBeNull();

  sw.claim();
  const list = await screen.findByTestId("sidebar-project-list");
  const toggle = list.querySelector('[data-testid^="project-row-"] [aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await waitFor(() => {
    expect(screen.getByTestId("sidebar-project-list").textContent).toContain("claude-live");
  });
});
