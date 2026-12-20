// @vitest-environment happy-dom
// #968 整页级反例：走真实 BoardApp 渲染路径，验证「不误吞」Tailscale 提示。
import type { ConversationEvent, Segment5BoardEvent } from "@orca-board/contract";
import { enShellRecovery, zhCnShellRecovery } from "@orca-board/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EventStreamAdapter } from "../state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  makeSeg3BoardSnapshot,
} from "../../testing/conversation/board-conversation-test-fixture.ts";

const ZH_HINT = zhCnShellRecovery["shell_recovery.unreachable_tailscale_hint"];
const EN_HINT = enShellRecovery["shell_recovery.unreachable_tailscale_hint"];
const TAILSCALE_RE = /tailscale/iu;
const BASE_URL = "http://127.0.0.1:47130";

interface NetState { health: "unreachable" | number; apiReachable: boolean; online: boolean }
const net: NetState = { health: 200, apiReachable: true, online: true };

const netErr = (): TypeError => new TypeError("Failed to fetch");

function setVisibility(state: DocumentVisibilityState, dispatch = true): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  if (dispatch) document.dispatchEvent(new Event("visibilitychange"));
}

async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); await Promise.resolve(); await Promise.resolve(); });
}

function createFeed(initial: Segment5BoardEvent) {
  let mode: "live" | "hold" | "reject" = "live";
  let wake: ((outcome: "closed" | "error") => void) | null = null;
  const held: (() => void)[] = [];
  const adapter: EventStreamAdapter = {
    subscribeEvents: async (...args) => {
      const signal = args[1].signal;
      if (mode === "hold") {
        await new Promise<void>((r) => { held.push(r); signal.addEventListener("abort", () => { r(); }, { once: true }); });
      }
      if (mode === "reject") throw netErr();
      return (async function* () {
        yield initial;
        while (!signal.aborted) {
          const outcome = await new Promise<"closed" | "error">((r) => {
            wake = r;
            signal.addEventListener("abort", () => { r("closed"); }, { once: true });
          });
          if (outcome === "closed") return;
          throw netErr();
        }
      })();
    },
  };
  return {
    adapter,
    fail: () => { mode = "reject"; for (const r of held.splice(0)) r(); const w = wake; wake = null; w?.("error"); },
    closeAndHold: () => { mode = "hold"; const w = wake; wake = null; w?.("closed"); },
  };
}

async function mountBoard(locale: "zh-CN" | "en") {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-valid-968");
  const convStream = new QueueStream<ConversationEvent>();
  const baseFetch = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream);
  const fetchImpl: typeof globalThis.fetch = (input, init) => {
    const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    const path = new URL(raw, BASE_URL).pathname;
    if (!net.online || (path === "/health" ? net.health === "unreachable" : !net.apiReachable)) return Promise.reject(netErr());
    if (path === "/health") return Promise.resolve(new Response(JSON.stringify({ status: "ok", buildId: "build-968" }), { status: Number(net.health), headers: { "content-type": "application/json" } }));
    if (path === "/api/questions") return Promise.resolve(new Response(JSON.stringify({ serverTime: "2026-12-07T10:10:00.000Z", totalCount: 0, questions: [], groups: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    return baseFetch(input, init);
  };
  vi.stubGlobal("fetch", fetchImpl);
  const feed = createFeed(makeSeg3BoardSnapshot());
  render(
    <BoardApp
      apiBundle={createBoardApiClient({ baseUrl: BASE_URL, getToken: () => credentialStore.read(), fetch: fetchImpl })}
      eventStreamAdapter={feed.adapter}
      conversationStreamAdapter={{ subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) }}
      credentialStore={credentialStore} initialLocale={locale} now={() => Date.now()} onReload={vi.fn()}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  await advance(0);
  const toggle = screen.getByTestId("project-row-repo:1111111111111111").querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) fireEvent.click(toggle);
  await advance(0);
  fireEvent.click(screen.getByTestId("agent-open-m1:t1"));
  await advance(0);
  return { feed };
}

async function triggerPinError(): Promise<void> {
  fireEvent.click(screen.getByTestId("conversation-menu-trigger"));
  await advance(0);
  fireEvent.click(screen.getByTestId("conversation-menu-pin"));
  await advance(0);
}

function visibleAlertsText(): string {
  return Array.from(
    document.querySelectorAll('[data-testid="offline-notice"], [data-testid="error-banner"], [role="alert"], [role="status"]'),
    (node) => node.textContent,
  ).join("\n");
}

beforeEach(() => {
  Object.assign(net, { health: 200, apiReachable: true, online: true });
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => net.online);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setVisibility("visible", false);
  globalThis.localStorage.clear();
  globalThis.sessionStorage.clear();
});

it.each([
  { locale: "zh-CN" as const, hint: ZH_HINT },
  { locale: "en" as const, hint: EN_HINT },
])("#968 反例（整页 $locale）：切回页面静默窗口黄条隐藏时，用户点置顶触发网络错红条仍带 Tailscale 提示", async ({ locale, hint }) => {
  const { feed } = await mountBoard(locale);
  act(() => { setVisibility("hidden"); });
  act(() => { net.health = "unreachable"; net.apiReachable = false; feed.fail(); });
  await advance(90_000);

  act(() => { setVisibility("visible"); });
  await advance(0);
  expect(screen.queryByTestId("offline-notice")).toBeNull();

  await triggerPinError();
  expect(screen.queryByTestId("offline-notice")).toBeNull();
  const banner = screen.getByTestId("error-banner").textContent;
  expect(banner).toContain(hint);
  expect(banner.split("Tailscale").length - 1).toBe(1);
});

it.each([
  { locale: "zh-CN" as const, hint: ZH_HINT },
  { locale: "en" as const, hint: EN_HINT },
])("#968 反例（整页 $locale）：黄条显示但不带提示（hostUnreachable=false）且浏览器离线时，网络错红条仍带 Tailscale 提示", async ({ locale, hint }) => {
  const { feed } = await mountBoard(locale);
  act(() => { feed.closeAndHold(); });
  await advance(15_000);
  expect(TAILSCALE_RE.test(screen.getByTestId("offline-notice").textContent)).toBe(false);

  net.online = false;
  await triggerPinError();
  expect(TAILSCALE_RE.test(screen.getByTestId("offline-notice").textContent)).toBe(false);
  const banner = screen.getByTestId("error-banner").textContent;
  expect(banner).toContain(hint);
  expect(visibleAlertsText().split("Tailscale").length - 1).toBe(1);
});
