// @vitest-environment happy-dom
import {
  Segment5BoardEventSchema,
  type ConversationEvent,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  makeSeg3BoardSnapshot,
} from "../conversation/board-conversation-test-fixture.ts";

class ControllableBoardStream {
  private readonly items: Segment5BoardEvent[] = [];
  private waiterResolve: ((res: IteratorResult<Segment5BoardEvent>) => void) | null = null;
  private waiterReject: ((err: Error) => void) | null = null;
  private pendingError: Error | null = null;
  private closed = false;

  push(event: Segment5BoardEvent): void {
    if (this.closed) return;
    if (this.waiterResolve !== null) {
      const resolve = this.waiterResolve;
      this.waiterResolve = null;
      this.waiterReject = null;
      resolve({ done: false, value: event });
      return;
    }
    this.items.push(event);
  }

  fail(err: Error): void {
    this.closed = true;
    if (this.waiterReject !== null) {
      const reject = this.waiterReject;
      this.waiterResolve = null;
      this.waiterReject = null;
      reject(err);
      return;
    }
    this.pendingError = err;
  }

  close(): void {
    this.closed = true;
    if (this.waiterResolve !== null) {
      const resolve = this.waiterResolve;
      this.waiterResolve = null;
      this.waiterReject = null;
      resolve({ done: true, value: undefined });
    }
  }

  toIterable(signal: AbortSignal): AsyncIterable<Segment5BoardEvent> {
    signal.addEventListener("abort", () => {
      this.close();
    });
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const item = this.items.shift();
          if (item !== undefined) return Promise.resolve({ done: false, value: item });
          if (this.pendingError !== null) {
            const err = this.pendingError;
            this.pendingError = null;
            return Promise.reject(err);
          }
          if (this.closed || signal.aborted) return Promise.resolve({ done: true, value: undefined });
          return new Promise<IteratorResult<Segment5BoardEvent>>((resolve, reject) => {
            this.waiterResolve = resolve;
            this.waiterReject = reject;
          });
        },
      }),
    };
  }
}

type StreamMode = "live" | "rejecting" | "holding";

class ForegroundReconnectEventStream {
  private mode: StreamMode = "live";
  private current: ControllableBoardStream | null = null;
  private heldResolvers: ((stream: ControllableBoardStream) => void)[] = [];

  pushInitial(event: Segment5BoardEvent): void {
    const stream = new ControllableBoardStream();
    stream.push(event);
    this.current = stream;
    this.mode = "live";
  }

  failWithNetworkError(): void {
    this.mode = "rejecting";
    this.current?.fail(new TypeError("Failed to fetch"));
    this.current = null;
  }

  holdNextReconnect(): void {
    this.mode = "holding";
  }

  restoreWith(events: readonly Segment5BoardEvent[]): void {
    this.mode = "live";
    const next = new ControllableBoardStream();
    for (const ev of events) next.push(ev);
    this.current = next;
    const waiting = [...this.heldResolvers];
    this.heldResolvers = [];
    for (const resolve of waiting) resolve(next);
  }

  toAdapter(): EventStreamAdapter {
    return {
      subscribeEvents: (...args) => {
        const signal = args[1].signal;
        if (this.mode === "rejecting") return Promise.reject(new TypeError("Failed to fetch"));
        if (this.mode === "holding") {
          return new Promise<AsyncIterable<Segment5BoardEvent>>((resolve) => {
            const onAbort = (): void => {
              this.heldResolvers = this.heldResolvers.filter((fn) => fn !== onRestore);
              resolve(new ControllableBoardStream().toIterable(signal));
            };
            const onRestore = (stream: ControllableBoardStream): void => {
              signal.removeEventListener("abort", onAbort);
              resolve(stream.toIterable(signal));
            };
            signal.addEventListener("abort", onAbort, { once: true });
            this.heldResolvers.push(onRestore);
          });
        }
        const active = this.current ?? new ControllableBoardStream();
        this.current = active;
        return Promise.resolve(active.toIterable(signal));
      },
    };
  }
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}

function resetDocumentVisibility(): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
}

function makeReconnectedAgentEvent(seq: number, name: string): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "agent_upserted",
    seq,
    serverTime: "2026-12-07T10:12:00.000Z",
    project: { kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "orca-board" },
    agent: {
      id: "m1:t4", terminalId: "m1:t4", machineCode: "m1", machineLabel: null,
      projectId: "repo:1111111111111111", name, parentTerminalId: null, roleLabel: null, groupLabel: null,
      provider: "claude_code", status: "idle", waitingKind: null,
      statusSince: "2026-12-07T10:11:30.000Z", activity: null, turnSeq: 1,
    },
  });
}

function setupForegroundHarness(): { readonly events: ForegroundReconnectEventStream } {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-valid-720");
  const convStream = new QueueStream<ConversationEvent>();
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const seg3State = { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 };
  const baseFetch = createFakeSeg3Fetch(seg3State, convStream);
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (new URL(req.url).pathname === "/api/questions") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ serverTime: "2026-12-07T10:10:00.000Z", totalCount: 0, questions: [], groups: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return baseFetch(input, init);
    },
  });
  const events = new ForegroundReconnectEventStream();
  events.pushInitial(makeSeg3BoardSnapshot());
  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={events.toAdapter()}
      conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      now={() => Date.now()}
      locationHistory={{
        location: { pathname: "/", search: "", hash: "" },
        history: { replaceState: () => undefined },
      }}
    />,
  );
  return { events };
}

async function advanceAndFlush(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function openInitialAgent(): Promise<void> {
  await advanceAndFlush(0);
  const toggle = screen.getByTestId("project-row-repo:1111111111111111").querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) fireEvent.click(toggle);
  await advanceAndFlush(0);
  fireEvent.click(screen.getByTestId("agent-open-m1:t1"));
  await advanceAndFlush(0);
}

function assertOriginalContentWithoutBanners(): void {
  expect(screen.getByTestId("sidebar-project-list").textContent).toContain("claude-coder");
  expect(screen.getByTestId("conversation-view").textContent).toContain("All done!");
  expect(screen.queryByTestId("offline-notice")).toBeNull();
  expect(screen.queryByTestId("error-banner")).toBeNull();
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  resetDocumentVisibility();
  vi.useRealTimers();
});

it("keeps original content without banners for 2s on foreground return and never shows banners if reconnected within 2s", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  const { events } = setupForegroundHarness();
  await openInitialAgent();
  assertOriginalContentWithoutBanners();

  act(() => {
    setDocumentVisibility("hidden");
    events.failWithNetworkError();
  });
  await advanceAndFlush(90_000);

  act(() => {
    events.holdNextReconnect();
    setDocumentVisibility("visible");
  });
  await advanceAndFlush(0);
  assertOriginalContentWithoutBanners();

  await advanceAndFlush(1_000);
  assertOriginalContentWithoutBanners();

  await advanceAndFlush(500);
  assertOriginalContentWithoutBanners();

  act(() => {
    events.restoreWith([makeReconnectedAgentEvent(2, "reconnected-agent")]);
  });
  await advanceAndFlush(0);
  assertOriginalContentWithoutBanners();
  expect(screen.getByTestId("sidebar-project-list").textContent).toContain("reconnected-agent");

  await advanceAndFlush(3_000);
  assertOriginalContentWithoutBanners();
});

it("suppresses banners during the first 2s after foreground return and shows offline notice once 2s elapse without reconnecting", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  const { events } = setupForegroundHarness();
  await openInitialAgent();
  assertOriginalContentWithoutBanners();

  act(() => {
    setDocumentVisibility("hidden");
    events.failWithNetworkError();
  });
  await advanceAndFlush(90_000);

  act(() => {
    setDocumentVisibility("visible");
  });
  await advanceAndFlush(0);
  assertOriginalContentWithoutBanners();

  await advanceAndFlush(1_500);
  assertOriginalContentWithoutBanners();

  await advanceAndFlush(700);
  expect(screen.getByTestId("sidebar-project-list").textContent).toContain("claude-coder");
  expect(screen.getByTestId("conversation-view").textContent).toContain("All done!");
  expect(screen.getByTestId("offline-notice")).toBeTruthy();
});
