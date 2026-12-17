// @vitest-environment happy-dom
import { BoardEventSchema, type BoardEvent, type ConversationEvent } from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createMemoryStorage, QueueStream } from "../conversation/board-conversation-test-fixture.ts";

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 844 }]);
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  setViewportWidth(1024);
});

function makeNarrowDrawerSnapshot(pinnedAt: string | null): BoardEvent {
  return BoardEventSchema.parse({
    kind: "snapshot",
    seq: 1,
    serverTime: "2026-12-07T10:10:00.000Z",
    reason: "initial",
    projects: [
      {
        kind: "remote_repo",
        id: "repo:1111111111111111",
        machineCode: null,
        name: "alpha-repo",
        agents: [
          {
            id: "m1:t1",
            terminalId: "m1:t1",
            machineCode: "m1",
            machineLabel: null,
            projectId: "repo:1111111111111111",
            name: "alpha-working",
            parentTerminalId: null,
            roleLabel: null,
            groupLabel: null,
            provider: "claude_code",
            status: "working",
            waitingKind: null,
            statusSince: "2026-12-07T10:00:00.000Z",
            activity: "Working",
            turnSeq: 1,
            ...(pinnedAt !== null ? { pinnedAt } : {}),
          },
        ],
      },
    ],
  });
}

function createReauthLocationHistory() {
  const listeners = new Set<() => void>();
  const locationState = { pathname: "/", search: "", hash: "" };
  const target = {
    location: locationState,
    history: {
      replaceState: () => {
        locationState.hash = "";
      },
    },
    addEventListener: (type: string, fn: () => void) => {
      if (type === "hashchange") listeners.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      if (type === "hashchange") listeners.delete(fn);
    },
  };
  const pushHash = (nextHash: string): void => {
    locationState.hash = nextHash;
    for (const fn of listeners) fn();
  };
  return { target, pushHash };
}

function createReauthFetch(): typeof globalThis.fetch {
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = decodeURIComponent(new URL(req.url).pathname);
    const headers = { "content-type": "application/json" };
    if (pathname === "/api/pairing/exchange") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            token: "tok-reauthenticated",
            tokenType: "Bearer",
            identity: { kind: "owner" },
            device: {
              id: "dev:0194b8c2a1f04e7b",
              name: "Mobile Safari",
              pairedAt: "2026-12-07T10:10:00.000Z",
              lastUsedAt: "2026-12-07T10:10:00.000Z",
            },
            expiresAt: null,
          }),
          { status: 200, headers },
        ),
      );
    }
    if (pathname === "/api/questions") {
      return Promise.resolve(
        new Response(
          JSON.stringify({ serverTime: "2026-12-07T10:10:00.000Z", totalCount: 0, questions: [], groups: [] }),
          { status: 200, headers },
        ),
      );
    }
    if (pathname.startsWith("/api/agents/") && pathname.endsWith("/conversation")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            agentId: "m1:t1",
            serverTime: "2026-12-07T10:10:00.000Z",
            conversationSeq: 0,
            hasPreviousSessions: false,
            mode: "empty",
            sessionId: null,
            isCurrentSession: true,
            blocks: [],
            olderCursor: null,
            hasMoreOlder: false,
          }),
          { status: 200, headers },
        ),
      );
    }
    return Promise.resolve(new Response("Not found", { status: 404 }));
  };
}

class ControllableEventFeed implements EventStreamAdapter {
  private activeQueue: QueueStream<BoardEvent> | null = null;
  private failCurrent: ((reason: unknown) => void) | null = null;

  public push(event: BoardEvent): void {
    this.activeQueue?.push(event);
  }

  public rejectActiveWith401(): void {
    this.failCurrent?.(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }));
  }

  public subscribeEvents(...args: Parameters<EventStreamAdapter["subscribeEvents"]>): ReturnType<EventStreamAdapter["subscribeEvents"]> {
    const signal = args[1].signal;
    const queue = new QueueStream<BoardEvent>();
    this.activeQueue = queue;
    const rawIterator = queue.toIterable(signal)[Symbol.asyncIterator]();
    let rejectPending: ((reason: unknown) => void) | null = null;
    this.failCurrent = (reason: unknown): void => {
      const rejectFn = rejectPending;
      rejectPending = null;
      rejectFn?.(reason);
    };
    return Promise.resolve({
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise((resolve, reject) => {
            rejectPending = reject;
            void rawIterator.next().then(
              (res) => {
                if (rejectPending === reject) rejectPending = null;
                resolve(res);
              },
              (err: unknown) => {
                if (rejectPending === reject) rejectPending = null;
                reject(err instanceof Error ? err : new Error(String(err)));
              },
            );
          }),
      }),
    });
  }
}

function mountNarrowDrawerHarness() {
  setViewportWidth(390);
  const user = userEvent.setup();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-initial");
  const { target, pushHash } = createReauthLocationHistory();
  const eventFeed = new ControllableEventFeed();
  const convStream = new QueueStream<ConversationEvent>();
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: createReauthFetch(),
  });
  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={eventFeed} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale="zh-CN" pairingSuccessDelayMs={0}
      now={() => Date.parse("2026-12-07T10:10:00.000Z")} locationHistory={target}
    />,
  );
  eventFeed.push(makeNarrowDrawerSnapshot(null));
  return { user, credentialStore, pushHash, eventFeed };
}

it("resets open mobile drawer on 401 logout so re-authenticating and opening a conversation does not pop the drawer open", async () => {
  const { user, credentialStore, pushHash, eventFeed } = mountNarrowDrawerHarness();
  const projectList = await screen.findByTestId("project-list");
  const firstToggle = (await within(projectList).findByTestId("project-row-repo:1111111111111111")).querySelector('[aria-expanded="false"]');
  if (firstToggle instanceof HTMLElement) await user.click(firstToggle);
  await user.click(await within(projectList).findByTestId("agent-open-m1:t1"));
  await screen.findByTestId("conversation-view");
  expect(screen.queryAllByRole("dialog")).toHaveLength(0);

  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  await waitFor(() => { expect(screen.getAllByRole("dialog")).toHaveLength(1); });

  eventFeed.rejectActiveWith401();
  await screen.findByTestId("auth-required");
  expect(screen.queryAllByRole("dialog")).toHaveLength(0);

  pushHash("#code=otc_reauth_after_401");
  await waitFor(() => { expect(credentialStore.read()).toBe("tok-reauthenticated"); });
  eventFeed.push(makeNarrowDrawerSnapshot(null));

  const reloginList = await screen.findByTestId("project-list");
  const reloginToggle = (await within(reloginList).findByTestId("project-row-repo:1111111111111111")).querySelector('[aria-expanded="false"]');
  if (reloginToggle instanceof HTMLElement) await user.click(reloginToggle);
  await user.click(await within(reloginList).findByTestId("agent-open-m1:t1"));
  await screen.findByTestId("conversation-view");
  expect(screen.getByTestId("mobile-drawer-trigger")).toBeTruthy();
  expect(screen.queryAllByRole("dialog")).toHaveLength(0);

  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  await waitFor(() => { expect(screen.getAllByRole("dialog")).toHaveLength(1); });

  eventFeed.rejectActiveWith401();
  await screen.findByTestId("auth-required");
  pushHash("#code=otc_reauth_pinned_after_401");
  await waitFor(() => { expect(credentialStore.read()).toBe("tok-reauthenticated"); });
  eventFeed.push(makeNarrowDrawerSnapshot("2026-12-07T10:05:00.000Z"));

  await screen.findByTestId("conversation-view");
  expect(screen.queryAllByRole("dialog")).toHaveLength(0);
});
