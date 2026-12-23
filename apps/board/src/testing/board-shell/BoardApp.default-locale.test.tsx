// @vitest-environment happy-dom
import {
  BoardEventSchema,
  type BoardEvent,
  type BoardLocale,
  type ConversationEvent,
} from "@orca-board/contract";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { classifyApiError, createBoardApiClient, type BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { createMemoryStorage, QueueStream } from "../conversation/board-conversation-test-fixture.ts";
import { openMoreMenu, switchBoardLocale } from "../sidebar-tabs/open-board-page-test-fixture.ts";

const LOCALE_STORAGE_KEY = "orca-board.locale";
const BASE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 800 }]);
}

function setNavigatorLanguage(lang: string): void {
  Object.defineProperty(window.navigator, "language", {
    configurable: true,
    value: lang,
  });
}

function makeEmptySnapshot(): BoardEvent {
  return BoardEventSchema.parse({
    kind: "snapshot",
    seq: 1,
    serverTime: "2026-12-17T10:00:00.000Z",
    reason: "initial",
    projects: [],
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function orpcErrorResponse(code: string, status: number): Response {
  return jsonResponse({ defined: true, code, status, message: code }, status);
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem(LOCALE_STORAGE_KEY);
  setNavigatorLanguage("en-US");
  setViewportWidth(1024);
});

interface MountOptions {
  readonly settingsHandler: () => Promise<Response>;
  readonly initialLocale?: BoardLocale;
}

function mountAuthenticatedBoard(options: MountOptions) {
  setViewportWidth(1280);
  const user = userEvent.setup();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const onReload = vi.fn();
  let settingsSettled: Promise<unknown> | null = null;
  const rawBundle = createBoardApiClient({
    baseUrl: BASE_ORIGIN,
    getToken: () => credentialStore.read(),
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const pathname = decodeURIComponent(new URL(req.url).pathname);
      if (req.method === "GET" && pathname === "/api/board/settings") {
        return options.settingsHandler();
      }
      return Promise.resolve(new Response("Not found", { status: 404 }));
    },
  });
  const apiBundle: BoardApiClientBundle = {
    ...rawBundle,
    getBoardSettings: () => {
      const pending = rawBundle.getBoardSettings();
      settingsSettled = pending.then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, code: classifyApiError(err) }),
      );
      return pending;
    },
  };
  const eventAdapter: EventStreamAdapter = {
    subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)),
  };
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const localeProp = options.initialLocale !== undefined ? { initialLocale: options.initialLocale } : {};
  const view = render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={eventAdapter}
      conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore}
      onReload={onReload}
      now={() => Date.parse("2026-12-17T10:00:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
      {...localeProp}
    />,
  );
  boardStream.push(makeEmptySnapshot());
  const flushSettings = async (): Promise<void> => {
    await act(async () => {
      await settingsSettled;
      await Promise.resolve();
    });
  };
  return { user, view, credentialStore, onReload, flushSettings };
}

it("applies server defaultLocale when localStorage has no user preference without writing localStorage", async () => {
  setNavigatorLanguage("en-US");
  globalThis.localStorage.removeItem(LOCALE_STORAGE_KEY);

  const { user } = mountAuthenticatedBoard({
    settingsHandler: () => Promise.resolve(jsonResponse({ defaultLocale: "zh-CN" })),
  });

  await waitFor(() => {
    expect(screen.getByTestId("sidebar-header").textContent).toBe("对话");
  });
  expect(screen.getByTestId("issues-open-button").textContent).toBe("工单");
  expect(screen.getByTestId("more-open-button").textContent).toBe("更多");
  await openMoreMenu((el) => user.click(el));
  expect(screen.getByTestId("devices-open-button").textContent).toBe("设备");
  expect(screen.getByTestId("ci-open-button").textContent).toBe("CI");
  expect(globalThis.localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull();
});

it("falls back to browser navigator.language when defaultLocale is null or settings fetch fails", async () => {
  setNavigatorLanguage("en-US");
  globalThis.localStorage.removeItem(LOCALE_STORAGE_KEY);

  mountAuthenticatedBoard({
    settingsHandler: () => Promise.resolve(jsonResponse({ defaultLocale: null })),
  });

  await waitFor(() => {
    expect(screen.getByTestId("sidebar-header").textContent).toBe("Conversations");
  });
  expect(screen.getByTestId("issues-open-button").textContent).toBe("Issues");
  cleanup();

  const { user, flushSettings } = mountAuthenticatedBoard({
    settingsHandler: () => Promise.reject(new TypeError("network down")),
  });
  await flushSettings();

  await waitFor(() => {
    expect(screen.getByTestId("sidebar-header").textContent).toBe("Conversations");
  });
  await openMoreMenu((el) => user.click(el));
  expect(screen.getByTestId("devices-open-button").textContent).toBe("Devices");
  expect(screen.queryByTestId("error-banner")).toBeNull();
});

it("preserves user-saved localStorage locale over server defaultLocale", async () => {
  setNavigatorLanguage("en-US");
  globalThis.localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  let settingsCalls = 0;

  mountAuthenticatedBoard({
    settingsHandler: () => {
      settingsCalls += 1;
      return Promise.resolve(jsonResponse({ defaultLocale: "zh-CN" }));
    },
  });

  await waitFor(() => {
    expect(screen.getByTestId("sidebar-header").textContent).toBe("Conversations");
  });
  expect(screen.getByTestId("issues-open-button").textContent).toBe("Issues");
  expect(globalThis.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
  expect(settingsCalls).toBe(0);
});

it("does not overwrite a manual locale-toggle click when in-flight getBoardSettings resolves afterwards", async () => {
  setNavigatorLanguage("zh-CN");
  globalThis.localStorage.removeItem(LOCALE_STORAGE_KEY);
  let resolveSettings: ((res: Response) => void) | undefined;

  const { user, flushSettings } = mountAuthenticatedBoard({
    settingsHandler: () => new Promise<Response>((resolve) => {
      resolveSettings = resolve;
    }),
  });

  await waitFor(() => {
    expect(screen.getByTestId("sidebar-header").textContent).toBe("对话");
  });
  await switchBoardLocale((el) => user.click(el));
  await waitFor(() => {
    expect(screen.getByTestId("sidebar-header").textContent).toBe("Conversations");
  });
  expect(globalThis.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");

  resolveSettings?.(jsonResponse({ defaultLocale: "zh-CN" }));
  await flushSettings();

  expect(screen.getByTestId("sidebar-header").textContent).toBe("Conversations");
  expect(globalThis.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
});

it("respects explicit initialLocale prop without fetching server defaultLocale", async () => {
  setNavigatorLanguage("zh-CN");
  globalThis.localStorage.removeItem(LOCALE_STORAGE_KEY);
  let settingsCalls = 0;

  mountAuthenticatedBoard({
    initialLocale: "en",
    settingsHandler: () => {
      settingsCalls += 1;
      return Promise.resolve(jsonResponse({ defaultLocale: "zh-CN" }));
    },
  });

  await waitFor(() => {
    expect(screen.getByTestId("sidebar-header").textContent).toBe("Conversations");
  });
  expect(settingsCalls).toBe(0);
});

it("clears credentials and returns to pairing page when GET /api/board/settings returns 401 UNAUTHORIZED", async () => {
  setNavigatorLanguage("zh-CN");
  globalThis.localStorage.removeItem(LOCALE_STORAGE_KEY);

  const { credentialStore } = mountAuthenticatedBoard({
    settingsHandler: () => Promise.resolve(orpcErrorResponse("UNAUTHORIZED", 401)),
  });

  await screen.findByTestId("auth-required");
  expect(credentialStore.read()).toBeNull();
  expect(screen.getByTestId("error-banner")).toBeTruthy();
});

it("triggers version mismatch banner and reload when GET /api/board/settings returns 426 CONTRACT_VERSION_MISMATCH", async () => {
  setNavigatorLanguage("zh-CN");
  globalThis.localStorage.removeItem(LOCALE_STORAGE_KEY);

  const { onReload } = mountAuthenticatedBoard({
    settingsHandler: () => Promise.resolve(orpcErrorResponse("CONTRACT_VERSION_MISMATCH", 426)),
  });

  await waitFor(() => {
    expect(onReload).toHaveBeenCalledTimes(1);
  });
  expect(screen.getByText("后台已更新，正在刷新看板以同步版本。")).toBeTruthy();
});

it("ignores late getBoardSettings settlement after unmount without mutating state or firing auth/version callbacks", async () => {
  setNavigatorLanguage("en-US");
  globalThis.localStorage.removeItem(LOCALE_STORAGE_KEY);
  let resolveFirst: ((res: Response) => void) | undefined;

  const first = mountAuthenticatedBoard({
    settingsHandler: () => new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    }),
  });
  await screen.findByTestId("sidebar-header");
  first.view.unmount();

  resolveFirst?.(jsonResponse({ defaultLocale: "zh-CN" }));
  await first.flushSettings();
  expect(document.documentElement.lang).toBe("en");
  expect(globalThis.localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull();

  let resolveSecond: ((res: Response) => void) | undefined;
  const second = mountAuthenticatedBoard({
    settingsHandler: () => new Promise<Response>((resolve) => {
      resolveSecond = resolve;
    }),
  });
  await screen.findByTestId("sidebar-header");
  second.view.unmount();

  resolveSecond?.(orpcErrorResponse("UNAUTHORIZED", 401));
  await second.flushSettings();
  expect(second.credentialStore.read()).toBe("tok-owner");
  expect(second.onReload).not.toHaveBeenCalled();
});
