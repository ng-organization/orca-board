// @vitest-environment happy-dom
import {
  Segment5BoardEventSchema,
  type ConversationEvent,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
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
} from "./board-conversation-test-fixture.ts";

class SwitchableConversationStream {
  private current: QueueStream<ConversationEvent> | null = new QueueStream<ConversationEvent>();
  private nextError: Error | null = null;
  private rejectPending: ((err: Error) => void) | null = null;

  get liveQueue(): QueueStream<ConversationEvent> {
    this.current ??= new QueueStream<ConversationEvent>();
    return this.current;
  }

  failWith(err: Error): void {
    this.nextError = err;
    const reject = this.rejectPending;
    this.rejectPending = null;
    this.current = null;
    reject?.(err);
  }

  recover(): void {
    this.nextError = null;
    this.current = new QueueStream<ConversationEvent>();
  }

  toAdapter(): ConversationStreamAdapter {
    return {
      subscribeConversation: (...args) => {
        if (this.nextError !== null) {
          return Promise.reject(this.nextError);
        }
        const signal = args[1].signal;
        const base = this.liveQueue.toIterable(signal);
        return Promise.resolve({
          [Symbol.asyncIterator]: () => {
            const iter = base[Symbol.asyncIterator]();
            return {
              next: () =>
                new Promise<IteratorResult<ConversationEvent>>((resolve, reject) => {
                  this.rejectPending = reject;
                  iter.next().then(resolve, reject);
                }),
            };
          },
        });
      },
    };
  }
}

interface QuietHarnessControls {
  readonly pushBoardEvent: (ev: Segment5BoardEvent) => void;
  readonly conv: SwitchableConversationStream;
  questionsMode: "ok" | "network_error" | "server_error";
  markReadNetworkError: boolean;
}

function makeQuestionsChangedEvent(seq: number): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "questions_changed",
    seq,
    serverTime: "2026-12-07T10:12:00.000Z",
    pendingCount: 0,
    changeKind: "registered",
    questionId: "q:alpha111111",
  });
}

function makeNewReplySnapshot(): Segment5BoardEvent {
  const snap = makeSeg3BoardSnapshot();
  if (snap.kind !== "snapshot") return snap;
  return Segment5BoardEventSchema.parse({
    ...snap,
    projects: snap.projects.map((p) => ({
      ...p,
      agents: p.agents.map((a) => (a.id === "m1:t1" ? { ...a, status: "new_reply" } : a)),
    })),
  });
}

function createQuietHarnessFetch(
  controls: QuietHarnessControls,
  baseFetch: typeof globalThis.fetch,
): typeof globalThis.fetch {
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = decodeURIComponent(new URL(req.url).pathname);
    if (pathname === "/api/questions") {
      if (controls.questionsMode === "network_error") return Promise.reject(new TypeError("Failed to fetch"));
      if (controls.questionsMode === "server_error") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ defined: true, code: "INTERNAL_ERROR", status: 500, message: "ERR" }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ serverTime: "2026-12-07T10:10:00.000Z", totalCount: 0, questions: [], groups: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (controls.markReadNetworkError && req.method === "POST" && /\/agents\/[^/]+\/read$/u.test(pathname)) {
      return Promise.reject(new TypeError("Failed to fetch"));
    }
    return baseFetch(input, init);
  };
}

function setupConversationQuietHarness(options?: { readonly newReply?: boolean }): QuietHarnessControls {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-quiet-720");
  const conv = new SwitchableConversationStream();
  const boardQueue = new QueueStream<Segment5BoardEvent>();
  boardQueue.push(options?.newReply === true ? makeNewReplySnapshot() : makeSeg3BoardSnapshot());
  const controls: QuietHarnessControls = {
    pushBoardEvent: (ev) => { boardQueue.push(ev); },
    conv,
    questionsMode: "ok",
    markReadNetworkError: false,
  };
  const baseFetch = createFakeSeg3Fetch(
    { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
    conv.liveQueue,
  );
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: createQuietHarnessFetch(controls, baseFetch),
  });
  const boardAdapter: EventStreamAdapter = {
    subscribeEvents: (...args) => Promise.resolve(boardQueue.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={boardAdapter} conversationStreamAdapter={conv.toAdapter()}
      credentialStore={credentialStore} initialLocale="zh-CN" now={() => Date.now()}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  return controls;
}

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function advanceClock(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function openConversation(): Promise<void> {
  await advanceClock(0);
  const toggle = screen.getByTestId("project-row-repo:1111111111111111").querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) fireEvent.click(toggle);
  await advanceClock(0);
  fireEvent.click(screen.getByTestId("agent-open-m1:t1"));
  await advanceClock(0);
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  vi.useRealTimers();
});

it("suppresses conversation and questions network banners during 2s foreground return and never shows them if recovered within 2s", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  const harness = setupConversationQuietHarness();
  await openConversation();
  expect(screen.queryByTestId("conversation-error")).toBeNull();
  expect(screen.queryByTestId("questions-error-banner")).toBeNull();

  act(() => {
    setVisibility("hidden");
    harness.questionsMode = "network_error";
    harness.conv.failWith(new TypeError("Failed to fetch"));
    harness.pushBoardEvent(makeQuestionsChangedEvent(1));
  });
  await advanceClock(30_000);

  act(() => {
    setVisibility("visible");
  });
  await advanceClock(0);
  expect(screen.queryByTestId("conversation-error")).toBeNull();
  expect(screen.queryByTestId("questions-error-banner")).toBeNull();

  await advanceClock(1_200);
  expect(screen.queryByTestId("conversation-error")).toBeNull();
  expect(screen.queryByTestId("questions-error-banner")).toBeNull();

  act(() => {
    harness.questionsMode = "ok";
    harness.conv.recover();
    harness.pushBoardEvent(makeQuestionsChangedEvent(1));
  });
  await advanceClock(600);
  expect(screen.queryByTestId("conversation-error")).toBeNull();
  expect(screen.queryByTestId("questions-error-banner")).toBeNull();

  await advanceClock(3_000);
  expect(screen.queryByTestId("conversation-error")).toBeNull();
  expect(screen.queryByTestId("questions-error-banner")).toBeNull();
});

it("surfaces conversation and questions network banners once 2s foreground quiet window expires while still disconnected", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  const harness = setupConversationQuietHarness();
  await openConversation();

  act(() => {
    setVisibility("hidden");
    harness.questionsMode = "network_error";
    harness.conv.failWith(new TypeError("Failed to fetch"));
    harness.pushBoardEvent(makeQuestionsChangedEvent(1));
  });
  await advanceClock(30_000);

  act(() => {
    setVisibility("visible");
  });
  await advanceClock(1_500);
  expect(screen.queryByTestId("conversation-error")).toBeNull();
  expect(screen.queryByTestId("questions-error-banner")).toBeNull();

  await advanceClock(600);
  expect(screen.getByTestId("conversation-error")).toBeTruthy();
  expect(screen.getByTestId("questions-error-banner")).toBeTruthy();
});

it("does not swallow non-network errors or user-initiated action network errors during the 2s foreground quiet window", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  const harness = setupConversationQuietHarness({ newReply: true });
  await advanceClock(0);
  const toggle = screen.getByTestId("project-row-repo:1111111111111111").querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) fireEvent.click(toggle);
  await advanceClock(0);

  act(() => {
    setVisibility("hidden");
  });
  await advanceClock(5_000);
  act(() => {
    setVisibility("visible");
    harness.markReadNetworkError = true;
    harness.questionsMode = "server_error";
    harness.conv.failWith(new ORPCError("FORBIDDEN", { status: 403, message: "FORBIDDEN" }));
  });
  await advanceClock(0);

  fireEvent.click(screen.getByTestId("agent-open-m1:t1"));
  act(() => {
    harness.pushBoardEvent(makeQuestionsChangedEvent(1));
  });
  await advanceClock(100);

  expect(screen.getByTestId("error-banner")).toBeTruthy();
  expect(screen.getByTestId("conversation-error")).toBeTruthy();
  expect(screen.getByTestId("questions-error-banner")).toBeTruthy();
});
