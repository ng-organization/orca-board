// @vitest-environment happy-dom

import { AgentIdSchema } from "@orca-board/contract";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBoardRuntimeAlerts } from "../../alerts/BoardRuntimeAlerts.tsx";
import { observeServiceWorkerVersion } from "../../alerts/service-worker-bridge.ts";
import { useAlertNavigationEffects } from "../../alerts/use-alert-navigation.ts";
import { createBoardStore } from "../../agents/state/board-store.ts";
import { ComposerDraftStore } from "../../conversation/delivery/composer-draft-store.ts";
import { OutboundSendStore } from "../../conversation/delivery/outbound-send-store.ts";
import { notifyUnsentDraftChange, type UnsentDrafts } from "../../conversation/delivery/unsent-drafts.ts";
import { useQuoteDraftsWithReloadHandoff } from "../../conversation/delivery/use-draft-reload-handoff.ts";
import type { PairingDeviceEnvironment } from "../../pairing/exchange/device-environment.ts";
import { createBrowserCredentialStore, type CredentialStore } from "../../pairing/shell/auth.ts";
import { useForegroundVersionUpdate } from "../../pairing/shell/foreground-version-update.ts";
import type { IndexedDbFactoryLike } from "../../pairing/shell/indexed-db-credentials.ts";
import {
  clearFallbackServiceWorkerTarget,
  postToFallbackOrControllerTarget,
  warmFallbackServiceWorkerTarget,
} from "../../pairing/shell/service-worker-fallback-target.ts";
import { SHELL_CACHE_PREFIX } from "../../pairing/shell/shell-assets.ts";
import { AskDraftStore } from "../../questions/ask-user-draft.ts";
import { createQuestionStore } from "../../questions/question-store.ts";
import { createBoardApiClient, type BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { createFakeIndexedDb } from "../board-alerts/board-alerts-data-test-fixture.ts";
import { BOARD_ORIGIN } from "../board-alerts/board-alerts-service-worker-test-fixture.ts";
import { createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";

const FAKE_CREDENTIAL = "orca-secret-token-xyz-789";
const FAKE_DRAFT = "unsent-draft-body-alpha-456";
const FAKE_CONVERSATION = "private-conversation-msg-123";
const TEST_AGENT_ID = AgentIdSchema.parse("m1:t1");

interface ConsoleSpyBundle {
  readonly warn: ReturnType<typeof vi.spyOn>;
  readonly error: ReturnType<typeof vi.spyOn>;
  allText(): string;
  totalCalls(): number;
  clear(): void;
}

function formatErrorForSpy(err: Error): string {
  return `${err.name}: ${err.message} ${err.stack ?? ""}`;
}

function stringifyConsoleArg(item: unknown): string {
  if (typeof item === "string") return item;
  if (item instanceof Error) return formatErrorForSpy(item);
  const attempt = (():
    | { readonly ok: true; readonly text: string }
    | { readonly ok: false; readonly reason: "unserializable" } => {
    try {
      return {
        ok: true,
        text: JSON.stringify(item, (...[, val]: [string, unknown]) =>
          val instanceof Error ? formatErrorForSpy(val) : val,
        ),
      };
    } catch {
      return { ok: false, reason: "unserializable" };
    }
  })();
  return attempt.ok ? attempt.text : String(item);
}

function installConsoleSpies(): ConsoleSpyBundle {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const serialize = (calls: ReadonlyArray<readonly unknown[]>): string =>
    calls.flat().map(stringifyConsoleArg).join(" ");
  return {
    warn,
    error,
    allText: () => `${serialize(warn.mock.calls)} ${serialize(error.mock.calls)}`.trim(),
    totalCalls: () => warn.mock.calls.length + error.mock.calls.length,
    clear: () => {
      warn.mockClear();
      error.mockClear();
    },
  };
}

function secretError(prefix: string): Error {
  return new Error(`${prefix} token=${FAKE_CREDENTIAL} draft=${FAKE_DRAFT} conv=${FAKE_CONVERSATION}`);
}

function expectLoggedOpWithoutSecrets(spies: ConsoleSpyBundle, opCode: string): void {
  expect(spies.totalCalls()).toBeGreaterThanOrEqual(1);
  const text = spies.allText();
  expect(text).toContain(opCode);
  expect(text).not.toContain(FAKE_CREDENTIAL);
  expect(text).not.toContain(FAKE_DRAFT);
  expect(text).not.toContain(FAKE_CONVERSATION);
}

function makeFakeDeviceEnv(): PairingDeviceEnvironment {
  return {
    deviceKind: "mac",
    browserName: "Chrome",
    isAppleTouchDevice: false,
    isStandalone: false,
    requiresHomeScreenGuide: false,
  };
}

function makeApiBundleWithReportOpened(
  reportOpened: BoardApiClientBundle["client"]["alerts"]["reportOpened"],
): BoardApiClientBundle {
  const base = createBoardApiClient({
    baseUrl: BOARD_ORIGIN,
    getToken: () => "stub-token",
    fetch: () => Promise.resolve(new Response(JSON.stringify({ ok: true, buildId: "b1" }), { status: 200 })),
  });
  const fakeAlerts = { ...base.client.alerts, reportOpened };
  return {
    ...base,
    client: { ...base.client, alerts: fakeAlerts },
  };
}

function makeUnsentDrafts(): UnsentDrafts {
  const composer = new ComposerDraftStore();
  const ask = new AskDraftStore();
  const outbound = new OutboundSendStore(() => null);
  return {
    composer,
    ask,
    outbound,
    hasUnsent: () => composer.hasUnsent(() => true) || ask.hasUnsent() || outbound.hasUnsent(),
    clearAll: () => {
      composer.clearAll();
      ask.clearAll();
      outbound.clearAll();
    },
  };
}

function makeSwContainer(overrides: Record<string, unknown> = {}): EventTarget & Record<string, unknown> {
  const target = new EventTarget();
  return Object.assign(target, overrides);
}

function makeErrorIndexedDb(err: Error): IndexedDbFactoryLike {
  const fallbackDb = createFakeIndexedDb().open("stub").result;
  return {
    open: () => {
      const errorListeners: Array<() => void> = [];
      queueMicrotask(() => {
        for (const fn of errorListeners) fn();
      });
      return {
        result: fallbackDb,
        error: err,
        addEventListener: (type, listener) => {
          if (type === "error") errorListeners.push(listener);
        },
      };
    },
  };
}

function mountHandoffWithCredentialStore(credentialStore: CredentialStore): void {
  const unsent = makeUnsentDrafts();
  const questionStore = createQuestionStore();
  renderHook(() =>
    useQuoteDraftsWithReloadHandoff(
      unsent,
      { questionStore, initialToken: credentialStore.read(), credentialStore },
      () => undefined,
    ),
  );
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setGlobalProperty(key: string, value: unknown): void {
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
  });
}

function removeGlobalProperty(key: string): void {
  Reflect.deleteProperty(globalThis, key);
}

function setNavigatorServiceWorker(value: unknown): void {
  Object.defineProperty(navigator, "serviceWorker", {
    value,
    configurable: true,
  });
}

let spies: ConsoleSpyBundle;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  spies = installConsoleSpies();
  setNavigatorServiceWorker(undefined);
  removeGlobalProperty("caches");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setNavigatorServiceWorker(undefined);
  removeGlobalProperty("caches");
});

describe("BoardRuntimeAlerts: alert_opened_report", () => {
  it("logs alert_opened_report without secrets when reportOpened rejects, and stays silent on success", async () => {
    const boardStore = createBoardStore();
    boardStore.applyEvent({
      kind: "snapshot",
      seq: 1,
      serverTime: "2026-12-25T12:00:00.000Z",
      reason: "initial",
      projects: [],
    });

    const okApi = makeApiBundleWithReportOpened(() =>
      Promise.resolve({ ok: true, recorded: true, serverTime: "2026-12-25T12:00:00.000Z" }),
    );
    const okHook = renderHook(() =>
      useBoardRuntimeAlerts({
        locale: "zh-CN",
        token: "token",
        snapshot: boardStore.getSnapshot(),
        isWideViewport: true,
        activeMainPage: null,
        selection: null,
        apiBaseUrl: BOARD_ORIGIN,
        apiBundle: okApi,
        boardStore,
        deviceEnvironment: makeFakeDeviceEnv(),
        locationTarget: {
          location: {
            pathname: "/",
            search: `?agent=${encodeURIComponent(TEST_AGENT_ID)}&focus=error`,
            hash: "",
          },
          history: { replaceState: () => undefined },
        },
        onClearMainPage: () => undefined,
        onSelectAgent: () => undefined,
        onSelectAgentById: () => undefined,
      }),
    );
    await flushMicrotasks();
    expect(spies.totalCalls()).toBe(0);
    okHook.unmount();

    const failApi = makeApiBundleWithReportOpened(() => Promise.reject(secretError("report_failed")));
    renderHook(() =>
      useBoardRuntimeAlerts({
        locale: "zh-CN",
        token: "token",
        snapshot: boardStore.getSnapshot(),
        isWideViewport: true,
        activeMainPage: null,
        selection: null,
        apiBaseUrl: BOARD_ORIGIN,
        apiBundle: failApi,
        boardStore,
        deviceEnvironment: makeFakeDeviceEnv(),
        locationTarget: {
          location: {
            pathname: "/",
            search: `?agent=${encodeURIComponent(TEST_AGENT_ID)}&focus=error`,
            hash: "",
          },
          history: { replaceState: () => undefined },
        },
        onClearMainPage: () => undefined,
        onSelectAgent: () => undefined,
        onSelectAgentById: () => undefined,
      }),
    );
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "alert_opened_report");
    });
  });
});

describe("service-worker-bridge: sw_version_observe", () => {
  it("stays silent when navigator.serviceWorker is absent or callback succeeds", async () => {
    setNavigatorServiceWorker(undefined);
    const unsubAbsent = observeServiceWorkerVersion(() => undefined);
    await flushMicrotasks();
    expect(spies.totalCalls()).toBe(0);
    unsubAbsent();

    const sw = makeSwContainer();
    setNavigatorServiceWorker(sw);
    const unsubOk = observeServiceWorkerVersion(() => undefined);
    act(() => {
      sw.dispatchEvent(new MessageEvent("message", { data: { type: "orca:sw-version", swVersion: "sw-1" } }));
    });
    await flushMicrotasks();
    expect(spies.totalCalls()).toBe(0);
    unsubOk();
  });

  it("logs sw_version_observe without secrets when version observer throws", async () => {
    const sw = makeSwContainer();
    setNavigatorServiceWorker(sw);
    const unsub = observeServiceWorkerVersion(() => {
      throw secretError("observer_boom");
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "sw_version_observe");
    });
    expect(spies.totalCalls()).toBeGreaterThanOrEqual(1);
    unsub();
  });
});

describe("use-alert-navigation: alert_click_pickup & alert_click_clear", () => {
  it("stays silent when browser has no Cache API", async () => {
    removeGlobalProperty("caches");
    const onNavigate = vi.fn();
    renderHook(() => {
      useAlertNavigationEffects({
        isAuthenticated: true,
        hasSnapshot: true,
        initialTarget: { agentId: TEST_AGENT_ID, focus: "error", questionId: null },
        locationTarget: undefined,
        apiBaseUrl: BOARD_ORIGIN,
        onNavigateTarget: onNavigate,
      });
    });
    await flushMicrotasks();
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(spies.totalCalls()).toBe(0);
  });

  it("logs alert_click_clear without secrets when clearPendingAlertClick hits failing caches (initial, message, auth loss)", async () => {
    const failingCaches = {
      has: () => Promise.resolve(true),
      open: () => Promise.reject(secretError("cache_open_clear_failed")),
    };
    setGlobalProperty("caches", failingCaches);
    const sw = makeSwContainer();
    setNavigatorServiceWorker(sw);
    const onNavigate = vi.fn();

    const hook = renderHook(
      ({ isAuthenticated }: { readonly isAuthenticated: boolean }) => {
        useAlertNavigationEffects({
          isAuthenticated,
          hasSnapshot: true,
          initialTarget: { agentId: TEST_AGENT_ID, focus: "error", questionId: null },
          locationTarget: undefined,
          apiBaseUrl: BOARD_ORIGIN,
          onNavigateTarget: onNavigate,
        });
      },
      { initialProps: { isAuthenticated: true } },
    );
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "alert_click_clear");
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);

    spies.clear();
    act(() => {
      sw.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "orca:navigate-alert",
            agentId: TEST_AGENT_ID,
            focus: "waiting",
            clickId: "click-1",
          },
        }),
      );
    });
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "alert_click_clear");
    });

    spies.clear();
    hook.rerender({ isAuthenticated: false });
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "alert_click_clear");
    });
  });

  it("logs alert_click_pickup without secrets when consumePendingAlertClick hits failing caches (initial & foreground retry)", async () => {
    const failingCaches = {
      has: () => Promise.resolve(true),
      open: () => Promise.reject(secretError("cache_open_pickup_failed")),
    };
    setGlobalProperty("caches", failingCaches);

    renderHook(() => {
      useAlertNavigationEffects({
        isAuthenticated: true,
        hasSnapshot: true,
        initialTarget: null,
        locationTarget: undefined,
        apiBaseUrl: BOARD_ORIGIN,
        onNavigateTarget: () => undefined,
      });
    });
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "alert_click_pickup");
    });

    spies.clear();
    act(() => {
      window.dispatchEvent(new Event("pageshow"));
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "alert_click_pickup");
    });
    expect(spies.totalCalls()).toBeGreaterThanOrEqual(1);
  });
});

describe("use-draft-reload-handoff: credential_hydrate", () => {
  it("stays silent when hydrate is absent, storage capability is unavailable, or hydration resolves cleanly", async () => {
    const noHydrateStore: CredentialStore = {
      read: () => null,
      write: () => undefined,
      clear: () => undefined,
    };
    mountHandoffWithCredentialStore(noHydrateStore);
    await flushMicrotasks();
    expect(spies.totalCalls()).toBe(0);

    const noCapabilityStore = createBrowserCredentialStore({
      storage: null,
      indexedDb: null,
      storageManager: null,
    });
    mountHandoffWithCredentialStore(noCapabilityStore);
    await flushMicrotasks();
    expect(spies.totalCalls()).toBe(0);

    const cleanEmptyStore = createBrowserCredentialStore({
      storage: createMemoryStorage(),
      indexedDb: createFakeIndexedDb(),
      storageManager: null,
    });
    mountHandoffWithCredentialStore(cleanEmptyStore);
    await flushMicrotasks();
    expect(spies.totalCalls()).toBe(0);

    const okStore: CredentialStore = {
      read: () => null,
      write: () => undefined,
      clear: () => undefined,
      hydrate: () => Promise.resolve("tok"),
    };
    mountHandoffWithCredentialStore(okStore);
    await flushMicrotasks();
    expect(spies.totalCalls()).toBe(0);
  });

  it("logs credential_hydrate without secrets when hydrate rejects", async () => {
    const failingStore: CredentialStore = {
      read: () => null,
      write: () => undefined,
      clear: () => undefined,
      hydrate: () => Promise.reject(secretError("hydrate_failed")),
    };
    mountHandoffWithCredentialStore(failingStore);
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "credential_hydrate");
    });
    expect(spies.totalCalls()).toBeGreaterThanOrEqual(1);
  });

  it("logs credential_hydrate without secrets when real browser credential store fails on IndexedDB or blocked storage", async () => {
    const idbThrowStore = createBrowserCredentialStore({
      storage: null,
      indexedDb: {
        open: () => {
          throw secretError("idb_open_throw");
        },
      },
      storageManager: null,
    });
    mountHandoffWithCredentialStore(idbThrowStore);
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "credential_hydrate");
    });

    spies.clear();
    const idbErrorEventStore = createBrowserCredentialStore({
      storage: null,
      indexedDb: makeErrorIndexedDb(secretError("idb_open_error_event")),
      storageManager: null,
    });
    mountHandoffWithCredentialStore(idbErrorEventStore);
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "credential_hydrate");
    });

    spies.clear();
    const blockedStorageStore = createBrowserCredentialStore({
      storage: {
        getItem: () => {
          throw secretError("storage_get_blocked");
        },
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      indexedDb: null,
      storageManager: null,
    });
    mountHandoffWithCredentialStore(blockedStorageStore);
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "credential_hydrate");
    });
    expect(spies.totalCalls()).toBeGreaterThanOrEqual(1);
  });
});

describe("foreground-version-update: version_check, shell_cache_clear, draft_flag_sync", () => {
  it("stays silent when caches are absent and health check succeeds", async () => {
    removeGlobalProperty("caches");
    const onReload = vi.fn();
    const { result } = renderHook(() =>
      useForegroundVersionUpdate({
        disabled: false,
        hasUnsentDraft: () => false,
        fetchHealth: () =>
          Promise.resolve(new Response(JSON.stringify({ buildId: "b1" }), { status: 200 })),
        onReload,
      }),
    );
    await flushMicrotasks();
    act(() => {
      result.current.reloadNow();
    });
    await waitFor(() => {
      expect(onReload).toHaveBeenCalledTimes(1);
    });
    expect(spies.totalCalls()).toBe(0);
  });

  it("logs version_check without secrets when initial and foreground health checks reject", async () => {
    renderHook(() =>
      useForegroundVersionUpdate({
        disabled: false,
        hasUnsentDraft: () => false,
        fetchHealth: () => Promise.reject(secretError("health_failed")),
        onReload: () => undefined,
      }),
    );
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "version_check");
    });

    spies.clear();
    act(() => {
      window.dispatchEvent(new Event("pageshow"));
    });
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "version_check");
    });
    expect(spies.totalCalls()).toBeGreaterThanOrEqual(1);
  });

  it("logs shell_cache_clear without secrets when reloadNow cache clear fails, and still triggers reload", async () => {
    const onReload = vi.fn();
    setGlobalProperty("caches", {
      keys: () => Promise.reject(secretError("caches_keys_failed")),
      delete: () => Promise.reject(secretError("caches_delete_failed")),
    });
    const { result } = renderHook(() =>
      useForegroundVersionUpdate({
        disabled: false,
        hasUnsentDraft: () => false,
        fetchHealth: () =>
          Promise.resolve(new Response(JSON.stringify({ buildId: "b1" }), { status: 200 })),
        onReload,
      }),
    );
    await flushMicrotasks();
    spies.clear();
    act(() => {
      result.current.reloadNow();
    });
    await waitFor(() => {
      expect(onReload).toHaveBeenCalledTimes(1);
      expectLoggedOpWithoutSecrets(spies, "shell_cache_clear");
    });

    spies.clear();
    setGlobalProperty("caches", {
      keys: () => Promise.resolve([`${SHELL_CACHE_PREFIX}v1`]),
      delete: () => Promise.reject(secretError("single_cache_delete_failed")),
    });
    act(() => {
      result.current.reloadNow();
    });
    await waitFor(() => {
      expect(onReload).toHaveBeenCalledTimes(2);
      expectLoggedOpWithoutSecrets(spies, "shell_cache_clear");
    });
  });

  it("logs shell_cache_clear without secrets when automatic foreground update reload hits cache clear failure", async () => {
    let currentBuild = "b1";
    const onReload = vi.fn();
    setGlobalProperty("caches", {
      keys: () => Promise.reject(secretError("auto_reload_caches_failed")),
      delete: () => Promise.resolve(true),
    });
    renderHook(() =>
      useForegroundVersionUpdate({
        disabled: false,
        hasUnsentDraft: () => false,
        fetchHealth: () =>
          Promise.resolve(new Response(JSON.stringify({ buildId: currentBuild }), { status: 200 })),
        onReload,
      }),
    );
    await flushMicrotasks();
    spies.clear();
    currentBuild = "b2";
    act(() => {
      window.dispatchEvent(new Event("pageshow"));
    });
    await waitFor(() => {
      expect(onReload).toHaveBeenCalledTimes(1);
      expectLoggedOpWithoutSecrets(spies, "shell_cache_clear");
    });
    expect(spies.totalCalls()).toBeGreaterThanOrEqual(1);
  });

  it("logs draft_flag_sync without secrets when post-effect draft flag sync throws", async () => {
    let shouldThrow = false;
    renderHook(() =>
      useForegroundVersionUpdate({
        disabled: false,
        hasUnsentDraft: () => {
          if (shouldThrow) throw secretError("draft_flag_boom");
          return false;
        },
        fetchHealth: () =>
          Promise.resolve(new Response(JSON.stringify({ buildId: "b1" }), { status: 200 })),
        onReload: () => undefined,
      }),
    );
    await flushMicrotasks();
    act(() => {
      notifyUnsentDraftChange();
      shouldThrow = true;
    });
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "draft_flag_sync");
    });
    expect(spies.totalCalls()).toBeGreaterThanOrEqual(1);
  });
});

describe("service-worker-fallback-target: sw_target_warm & sw_message_post", () => {
  it("stays silent when container has no getRegistration/ready or when operations succeed", async () => {
    const bareSw = {};
    warmFallbackServiceWorkerTarget(bareSw);
    postToFallbackOrControllerTarget(bareSw, { type: "ping" });
    await flushMicrotasks();
    expect(spies.totalCalls()).toBe(0);

    const okSw = {
      controller: { postMessage: vi.fn() },
    };
    postToFallbackOrControllerTarget(okSw, { type: "ping" });
    await flushMicrotasks();
    expect(spies.totalCalls()).toBe(0);
  });

  it("logs sw_target_warm without secrets when getRegistration rejects", async () => {
    const sw = {
      getRegistration: () => Promise.reject(secretError("warm_reg_failed")),
    };
    clearFallbackServiceWorkerTarget(sw);
    warmFallbackServiceWorkerTarget(sw);
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "sw_target_warm");
    });
    expect(spies.totalCalls()).toBeGreaterThanOrEqual(1);
  });

  it("logs sw_message_post without secrets when target resolution or postMessage fails", async () => {
    const rejectSw = {
      getRegistration: () => Promise.reject(secretError("post_reg_failed")),
    };
    postToFallbackOrControllerTarget(rejectSw, { type: "ping" });
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "sw_message_post");
    });

    spies.clear();
    const throwingControllerSw = {
      controller: {
        postMessage: () => {
          throw secretError("post_message_boom");
        },
      },
    };
    postToFallbackOrControllerTarget(throwingControllerSw, { type: "ping" });
    await waitFor(() => {
      expectLoggedOpWithoutSecrets(spies, "sw_message_post");
    });
    expect(spies.totalCalls()).toBeGreaterThanOrEqual(1);
  });
});
