// @vitest-environment happy-dom
// #960 验收：看板已挂载后，推送和后台请求都在网络层失败（连不上电脑）时，断线提示要带
// 「先看手机上的 Tailscale 是否已连接」；后台回错（5xx、版本不对）或电脑连得上时不提 Tailscale。
// 断言的核心短语与 #958 启动保护已有文案一致；是否真的共用同一判定和同一条文案，交审查静态核对。
import {
  Segment5BoardEventSchema,
  type ConversationEvent,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { ORPCError } from "@orpc/client";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  makeSeg3BoardSnapshot,
} from "../conversation/board-conversation-test-fixture.ts";
import { switchBoardLocale } from "../sidebar-tabs/open-board-page-test-fixture.ts";

const ZH_HINT = "先看手机上的 Tailscale 是否已连接";
const EN_HINT = "Check whether Tailscale is connected on your phone";
const TAILSCALE_RE = /tailscale/iu;
const HAN_RE = /\p{Script=Han}/u;
const BASE_URL = "http://127.0.0.1:47130";
const SETTLE_MS = 15_000;

interface NetworkState { health: "unreachable" | number; apiReachable: boolean; online: boolean }
const net: NetworkState = { health: 200, apiReachable: true, online: true };

const networkError = (): TypeError => new TypeError("Failed to fetch");
const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function requestPath(input: RequestInfo | URL): string {
  const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
  return new URL(raw, BASE_URL).pathname;
}

function createNetworkFetch(baseFetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return (input, init) => {
    const path = requestPath(input);
    const reachable = net.online && (path === "/health" ? net.health !== "unreachable" : net.apiReachable);
    if (!reachable) return Promise.reject(networkError());
    if (path === "/health") return Promise.resolve(jsonResponse({ status: "ok", buildId: "build-960" }, Number(net.health)));
    if (path === "/api/questions") {
      return Promise.resolve(jsonResponse({ serverTime: "2026-12-07T10:10:00.000Z", totalCount: 0, questions: [], groups: [] }));
    }
    return baseFetch(input, init);
  };
}

type FeedOutcome = "event" | "closed" | { readonly error: Error };

class BoardEventFeed {
  private mode: "live" | "hold" | "reject" = "live";
  private error: Error = networkError();
  private readonly queue: Segment5BoardEvent[];
  private wake: ((outcome: FeedOutcome) => void) | null = null;
  private held: (() => void)[] = [];

  constructor(initial: Segment5BoardEvent) { this.queue = [initial]; }

  failWith(error: Error): void { this.mode = "reject"; this.error = error; this.releaseHeld(); this.notify({ error }); }
  closeAndHold(): void { this.mode = "hold"; this.notify("closed"); }
  restoreWith(events: readonly Segment5BoardEvent[]): void {
    this.mode = "live"; this.queue.push(...events); this.releaseHeld(); this.notify("event");
  }

  toAdapter(): EventStreamAdapter {
    return {
      subscribeEvents: async (...args) => {
        const signal = args[1].signal;
        if (this.mode === "hold") {
          await new Promise<void>((resolve) => { this.held.push(resolve); signal.addEventListener("abort", () => { resolve(); }, { once: true }); });
        }
        if (this.mode === "reject") throw this.error;
        return this.iterate(signal);
      },
    };
  }

  private releaseHeld(): void { for (const resolve of this.held.splice(0)) resolve(); }
  private notify(outcome: FeedOutcome): void { const wake = this.wake; this.wake = null; wake?.(outcome); }

  private async *iterate(signal: AbortSignal): AsyncGenerator<Segment5BoardEvent> {
    while (!signal.aborted) {
      const next = this.queue.shift();
      if (next !== undefined) { yield next; continue; }
      const outcome = await new Promise<FeedOutcome>((resolve) => {
        this.wake = resolve;
        signal.addEventListener("abort", () => { resolve("closed"); }, { once: true });
      });
      if (outcome === "closed") return;
      if (outcome !== "event") throw outcome.error;
    }
  }
}

function makeAgentEvent(seq: number, name: string): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "agent_upserted", seq, serverTime: "2026-12-07T10:20:00.000Z",
    project: { kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "orca-board" },
    agent: {
      id: "m1:t4", terminalId: "m1:t4", machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111", name,
      parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status: "idle", waitingKind: null,
      statusSince: "2026-12-07T10:19:00.000Z", activity: null, turnSeq: 1,
    },
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); await Promise.resolve(); await Promise.resolve(); });
}

async function mountConnectedBoard(locale: Locale) {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-valid-960");
  const convStream = new QueueStream<ConversationEvent>();
  const fetchImpl = createNetworkFetch(
    createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream),
  );
  vi.stubGlobal("fetch", fetchImpl);
  const feed = new BoardEventFeed(makeSeg3BoardSnapshot());
  const onReload = vi.fn();
  render(
    <BoardApp
      apiBundle={createBoardApiClient({ baseUrl: BASE_URL, getToken: () => credentialStore.read(), fetch: fetchImpl })}
      eventStreamAdapter={feed.toAdapter()}
      conversationStreamAdapter={{ subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) }}
      credentialStore={credentialStore} initialLocale={locale} now={() => Date.now()} onReload={onReload}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  await advance(0);
  const toggle = screen.getByTestId("project-row-repo:1111111111111111").querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) fireEvent.click(toggle);
  await advance(0);
  fireEvent.click(screen.getByTestId("agent-open-m1:t1"));
  await advance(0);
  expect(screen.queryByTestId("offline-notice")).toBeNull();
  expect(screen.getByTestId<HTMLTextAreaElement>("composer-textarea").disabled).toBe(false);
  return { feed, credentialStore, onReload };
}

function cutComputerOff(feed: BoardEventFeed, online = true): void {
  act(() => {
    net.health = "unreachable"; net.apiReachable = false; net.online = online;
    if (!online) window.dispatchEvent(new Event("offline"));
    feed.failWith(networkError());
  });
}

function setDocumentVisibility(state: DocumentVisibilityState, dispatch = true): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  if (dispatch) document.dispatchEvent(new Event("visibilitychange"));
}

function offlineNoticeText(): string {
  const notices = screen.getAllByTestId("offline-notice");
  expect(notices).toHaveLength(1);
  expect(notices[0]?.getAttribute("role")).toBe("status");
  return notices[0]?.textContent ?? "";
}

function visibleAlertsText(): string {
  const nodes = document.querySelectorAll('[data-testid="offline-notice"], [data-testid="error-banner"], [role="alert"], [role="status"]');
  return Array.from(nodes, (node) => node.textContent).join("\n");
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
  setDocumentVisibility("visible", false);
  globalThis.localStorage.clear();
  globalThis.sessionStorage.clear();
});

it.each([
  { label: "浏览器仍显示在线", online: true },
  { label: "navigator.onLine 为 false", online: false },
])("标准1前半：已挂载后推送和后台请求都在网络层失败（$label）→ 断线提示带 Tailscale 提示，不出红条（中文）", async ({ online }) => {
  const { feed } = await mountConnectedBoard("zh-CN");
  cutComputerOff(feed, online);
  await advance(SETTLE_MS);
  expect(offlineNoticeText()).toContain(ZH_HINT);
  expect(screen.queryByTestId("error-banner")).toBeNull();
});

it("标准1前半/标准3：英文断线提示带 Tailscale 句且不含汉字，断线期间切换语言文案立即跟着切换", async () => {
  const { feed } = await mountConnectedBoard("en");
  cutComputerOff(feed);
  await advance(SETTLE_MS);
  const enText = offlineNoticeText();
  expect(enText).toContain(EN_HINT);
  expect(HAN_RE.test(enText)).toBe(false);
  expect(screen.queryByTestId("error-banner")).toBeNull();

  await switchBoardLocale((el) => fireEvent.click(el));
  expect(offlineNoticeText()).toContain(ZH_HINT);
  await switchBoardLocale((el) => fireEvent.click(el));
  const backToEn = offlineNoticeText();
  expect(backToEn).toContain(EN_HINT);
  expect(HAN_RE.test(backToEn)).toBe(false);
});

it("标准1前半：连不上电脑时提示 Tailscale，推送恢复后断线提示消失、输入区恢复可用", async () => {
  const { feed } = await mountConnectedBoard("zh-CN");
  const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  cutComputerOff(feed);
  await advance(SETTLE_MS);
  expect(offlineNoticeText()).toContain(ZH_HINT);
  expect(textarea.disabled).toBe(true);

  act(() => {
    Object.assign(net, { health: 200, apiReachable: true, online: true });
    feed.restoreWith([makeAgentEvent(2, "west-ai-joined")]);
  });
  await advance(SETTLE_MS);
  expect(screen.queryByTestId("offline-notice")).toBeNull();
  expect(screen.queryByTestId("error-banner")).toBeNull();
  expect(TAILSCALE_RE.test(visibleAlertsText())).toBe(false);
  expect(textarea.disabled).toBe(false);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "加附件" }).disabled).toBe(false);
  expect(screen.getByTestId("sidebar-project-list").textContent).toContain("west-ai-joined");
});

it("标准1前半：连不上电脑提示 Tailscale 期间推送转成 401，清空登录态且不再出断线提示", async () => {
  const { feed, credentialStore } = await mountConnectedBoard("zh-CN");
  cutComputerOff(feed);
  await advance(SETTLE_MS);
  expect(offlineNoticeText()).toContain(ZH_HINT);

  act(() => {
    Object.assign(net, { health: 200, apiReachable: true, online: true });
    feed.failWith(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }));
  });
  await advance(SETTLE_MS);
  expect(credentialStore.read()).toBeNull();
  expect(screen.getByTestId("auth-required")).toBeTruthy();
  expect(screen.queryByTestId("offline-notice")).toBeNull();
  await advance(10 * 60_000);
  expect(screen.queryByTestId("offline-notice")).toBeNull();
});

it.each([
  { stream: 500, code: "INTERNAL_SERVER_ERROR", health: 200 },
  { stream: 502, code: "BAD_GATEWAY", health: 502 },
  { stream: 503, code: "SERVICE_UNAVAILABLE", health: 503 },
])("标准1后半：推送回 $stream（/health 回 $health）→ 所有可见提示都不提 Tailscale（中英）", async ({ stream, code, health }) => {
  const { feed } = await mountConnectedBoard("zh-CN");
  act(() => { net.health = health; feed.failWith(new ORPCError(code, { status: stream, message: code })); });
  await advance(SETTLE_MS);
  const zhAlerts = visibleAlertsText();
  expect(zhAlerts.trim().length).toBeGreaterThan(0);
  expect(TAILSCALE_RE.test(zhAlerts)).toBe(false);
  await switchBoardLocale((el) => fireEvent.click(el));
  expect(TAILSCALE_RE.test(visibleAlertsText())).toBe(false);
});

it("标准1后半：推送回版本不对 → 所有可见提示都不提 Tailscale", async () => {
  const { feed, onReload } = await mountConnectedBoard("zh-CN");
  act(() => {
    feed.failWith(new ORPCError("CONTRACT_VERSION_MISMATCH", { status: 426, message: "CONTRACT_VERSION_MISMATCH" }));
  });
  await advance(SETTLE_MS);
  expect(onReload).toHaveBeenCalled();
  const alerts = visibleAlertsText();
  expect(alerts.trim().length).toBeGreaterThan(0);
  expect(TAILSCALE_RE.test(alerts)).toBe(false);
});

it.each([200, 500, 503])("标准1后半：推送抛网络层错但 /health 有 HTTP 回应（%i，电脑连得上）→ 断线提示不提 Tailscale", async (health) => {
  const { feed } = await mountConnectedBoard("zh-CN");
  act(() => { net.health = health; feed.failWith(networkError()); });
  await advance(SETTLE_MS);
  expect(TAILSCALE_RE.test(offlineNoticeText())).toBe(false);
  await switchBoardLocale((el) => fireEvent.click(el));
  expect(TAILSCALE_RE.test(offlineNoticeText())).toBe(false);
});

it("标准1后半：推送正常关闭（无网络层错）→ 断线提示不提 Tailscale", async () => {
  const { feed } = await mountConnectedBoard("zh-CN");
  act(() => { feed.closeAndHold(); });
  await advance(SETTLE_MS);
  expect(TAILSCALE_RE.test(offlineNoticeText())).toBe(false);
});

it("标准1后半：连不上电脑后 Tailscale 先恢复、后台回 503 时，断线提示不残留 Tailscale", async () => {
  const { feed } = await mountConnectedBoard("zh-CN");
  cutComputerOff(feed);
  await advance(SETTLE_MS);
  act(() => {
    Object.assign(net, { health: 503, apiReachable: true, online: true });
    feed.failWith(new ORPCError("SERVICE_UNAVAILABLE", { status: 503, message: "SERVICE_UNAVAILABLE" }));
  });
  await advance(SETTLE_MS);
  expect(TAILSCALE_RE.test(offlineNoticeText())).toBe(false);
  expect(TAILSCALE_RE.test(visibleAlertsText())).toBe(false);
});

it("标准1/3 · iPhone 坑 #6：切后台期间连不上电脑，切回页面 2 秒内不出黄条红条，过 2 秒仍未重连才出带 Tailscale 的断线提示", async () => {
  const { feed } = await mountConnectedBoard("zh-CN");
  act(() => { setDocumentVisibility("hidden"); });
  cutComputerOff(feed);
  await advance(90_000);

  act(() => { setDocumentVisibility("visible"); });
  await advance(0);
  expect(screen.queryByTestId("offline-notice")).toBeNull();
  expect(screen.queryByTestId("error-banner")).toBeNull();
  await advance(1_500);
  expect(screen.queryByTestId("offline-notice")).toBeNull();
  expect(screen.queryByTestId("error-banner")).toBeNull();

  await advance(700);
  expect(offlineNoticeText()).toContain(ZH_HINT);
  expect(screen.queryByTestId("error-banner")).toBeNull();
  expect(screen.getByTestId("conversation-view").textContent).toContain("All done!");
});
