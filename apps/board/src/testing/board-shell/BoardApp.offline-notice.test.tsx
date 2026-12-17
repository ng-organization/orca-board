// @vitest-environment happy-dom
import {
  Segment5BoardEventSchema,
  type ConversationEvent,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  makeSeg3BoardSnapshot,
} from "../conversation/board-conversation-test-fixture.ts";

const HAN_RE = /\p{Script=Han}/u;

class SwitchableEventStream {
  private current: QueueStream<Segment5BoardEvent> | null = null;
  private holdNext = false;
  private rejectUnauthorized = false;
  private heldResolvers: ((stream: AsyncIterable<Segment5BoardEvent>) => void)[] = [];

  cut(): void {
    this.holdNext = true;
    this.current?.close();
    this.current = null;
  }

  dropAndRejectUnauthorized(): void {
    this.rejectUnauthorized = true;
    this.holdNext = false;
    this.current?.close();
    this.current = null;
  }

  restoreWith(events: readonly Segment5BoardEvent[]): QueueStream<Segment5BoardEvent> {
    this.holdNext = false;
    const next = new QueueStream<Segment5BoardEvent>();
    for (const ev of events) next.push(ev);
    this.current = next;
    const waiting = [...this.heldResolvers];
    this.heldResolvers = [];
    for (const resolve of waiting) {
      const controller = new AbortController();
      resolve(next.toIterable(controller.signal));
    }
    return next;
  }

  pushInitial(event: Segment5BoardEvent): QueueStream<Segment5BoardEvent> {
    const stream = new QueueStream<Segment5BoardEvent>();
    stream.push(event);
    this.current = stream;
    return stream;
  }

  toAdapter(): EventStreamAdapter {
    return {
      subscribeEvents: (...args) => {
        const signal = args[1].signal;
        if (this.rejectUnauthorized) {
          return Promise.reject(
            new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }),
          );
        }
        if (this.holdNext) {
          return new Promise<AsyncIterable<Segment5BoardEvent>>((resolve, reject) => {
            if (this.rejectUnauthorized) {
              reject(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }));
              return;
            }
            const onAbort = (): void => {
              this.heldResolvers = this.heldResolvers.filter((item) => item !== wrappedResolve);
              resolve(new QueueStream<Segment5BoardEvent>().toIterable(signal));
            };
            const wrappedResolve = (iterable: AsyncIterable<Segment5BoardEvent>): void => {
              signal.removeEventListener("abort", onAbort);
              if (this.rejectUnauthorized) {
                reject(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }));
                return;
              }
              resolve(iterable);
            };
            signal.addEventListener("abort", onAbort, { once: true });
            this.heldResolvers.push(wrappedResolve);
          });
        }
        const active = this.current ?? new QueueStream<Segment5BoardEvent>();
        this.current = active;
        return Promise.resolve(active.toIterable(signal));
      },
    };
  }
}

function makeNewAgentEvent(seq: number, name: string): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "agent_upserted",
    seq,
    serverTime: "2026-12-07T10:20:00.000Z",
    project: {
      kind: "remote_repo",
      id: "repo:1111111111111111",
      machineCode: null,
      name: "orca-board",
    },
    agent: {
      id: "m1:t4",
      terminalId: "m1:t4",
      machineCode: "m1",
      machineLabel: null,
      projectId: "repo:1111111111111111",
      name,
      parentTerminalId: null,
      roleLabel: null,
      groupLabel: null,
      provider: "claude_code",
      status: "idle",
      waitingKind: null,
      statusSince: "2026-12-07T10:19:00.000Z",
      activity: null,
      turnSeq: 1,
    },
  });
}

function setupOfflineHarness(locale: "zh-CN" | "en" = "zh-CN") {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-valid-574");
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
  const events = new SwitchableEventStream();
  events.pushInitial(makeSeg3BoardSnapshot());
  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={events.toAdapter()}
      conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore}
      initialLocale={locale}
      locationHistory={{
        location: { pathname: "/", search: "", hash: "" },
        history: { replaceState: () => undefined },
      }}
    />,
  );
  return { events, credentialStore };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  vi.useRealTimers();
});

it("retains list & open conversation when offline, updates elapsed minutes on clock advance, and catches up on reconnect", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  const { events } = setupOfflineHarness("zh-CN");
  await flushMicrotasks();

  expect(screen.queryByRole("status")).toBeNull();
  const toggle = screen.getByTestId("project-row-repo:1111111111111111").querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) fireEvent.click(toggle);
  await flushMicrotasks();
  fireEvent.click(screen.getByTestId("agent-open-m1:t1"));
  await flushMicrotasks();
  expect(screen.getByTestId("conversation-view").textContent).toContain("All done!");
  expect(screen.getByTestId("composer-textarea")).toBeTruthy();

  act(() => {
    events.cut();
  });
  await flushMicrotasks();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(7 * 60_000 + 2_000);
  });

  const noticeAt7 = screen.getByRole("status");
  expect(noticeAt7.textContent).toContain("离线");
  expect(noticeAt7.textContent).toContain("7");
  expect(noticeAt7.textContent).toContain("Tailscale");
  expect(document.querySelector(".board-shell--offline")).not.toBeNull();
  expect(screen.getByTestId("conversation-view").textContent).toContain("All done!");
  expect(screen.queryByTestId("error-banner")).toBeNull();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(35 * 60_000);
  });
  expect(screen.getByRole("status").textContent).toContain("42");

  fireEvent.click(screen.getByTestId("locale-toggle"));
  const enText = screen.getByRole("status").textContent;
  expect(enText).toContain("Tailscale");
  expect(enText).toContain("42");
  expect(HAN_RE.test(enText)).toBe(false);

  act(() => {
    events.restoreWith([makeNewAgentEvent(2, "west-ai-joined")]);
  });
  await flushMicrotasks();

  expect(screen.queryByRole("status")).toBeNull();
  expect(document.querySelector(".board-shell--offline")).toBeNull();
  expect(screen.getByTestId("sidebar-project-list").textContent).toContain("west-ai-joined");
});

it("clears board state and suppresses offline notice on 401 unauthorized", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  const { events, credentialStore } = setupOfflineHarness("zh-CN");
  await flushMicrotasks();
  expect(screen.getByTestId("sidebar-project-list")).toBeTruthy();

  act(() => {
    events.cut();
  });
  await flushMicrotasks();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3 * 60_000 + 2_000);
  });
  expect(screen.getByRole("status").textContent).toContain("Tailscale");

  act(() => {
    events.dropAndRejectUnauthorized();
    events.restoreWith([]);
  });
  await flushMicrotasks();

  expect(credentialStore.read()).toBeNull();
  expect(screen.getByTestId("auth-required")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(10 * 60_000);
  });
  expect(screen.queryByRole("status")).toBeNull();
});
