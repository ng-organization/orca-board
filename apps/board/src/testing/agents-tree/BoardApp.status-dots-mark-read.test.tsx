// @vitest-environment happy-dom
import {
  BoardEventSchema,
  type ConversationEvent,
  type Segment3BoardEvent,
} from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  type FakeSeg3State,
} from "../conversation/board-conversation-test-fixture.ts";

const PROJECT_ID = "local:m1:aaaaaaaaaaaaaaaa";

interface DeferredResponse {
  readonly agentId: string;
  readonly resolve: (res: Response) => void;
}

function makeAgent(id: string, name: string, status: "idle" | "new_reply" | "working") {
  return {
    id, terminalId: id, machineCode: "m1", machineLabel: null,
    projectId: PROJECT_ID, name, provider: "claude_code" as const,
    status, waitingKind: null,
    statusSince: "2026-12-09T10:00:00.000Z", activity: "Ready", turnSeq: 2, conversationSeq: 2,
    parentTerminalId: null, roleLabel: null, groupLabel: null,
  };
}

function makeSnapshot(withPlain = false): Segment3BoardEvent {
  return BoardEventSchema.parse({
    kind: "snapshot", reason: "initial", seq: 1, serverTime: "2026-12-09T10:10:00.000Z",
    projects: [{
      kind: "local", id: PROJECT_ID, machineCode: "m1", name: "demo-dots",
      agents: [
        makeAgent("m1:t1", "reply-a", "new_reply"),
        makeAgent("m1:t2", "reply-b", "new_reply"),
        makeAgent("m1:t3", "quiet-c", "idle"),
        makeAgent("m1:t4", "busy-d", "working"),
      ],
      terminals: withPlain
        ? [{
            id: "m1:t9", machineCode: "m1", machineLabel: null, projectId: PROJECT_ID,
            name: "host-shell", command: "bash", title: null, startedAt: "2026-12-09T09:50:00.000Z",
            parentTerminalId: null, roleLabel: null, groupLabel: null,
          }]
        : [],
    }],
  });
}

function setupDeferredReadBoard(pendingReads: DeferredResponse[], readCalls: string[]) {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const baseFetch = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream);
  const customFetch: typeof globalThis.fetch = (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    if (req.method === "POST" && /^\/api\/agents\/([^/]+)\/read$/u.test(path)) {
      const agentId = /^\/api\/agents\/([^/]+)\/read$/u.exec(path)?.[1] ?? "";
      readCalls.push(agentId);
      return new Promise<Response>((resolve) => { pendingReads.push({ agentId, resolve }); });
    }
    return baseFetch(input, init);
  };
  const apiBundle = createBoardApiClient({ baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: customFetch });
  const eventAdapter: EventStreamAdapter = { subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) };
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={eventAdapter} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale="zh-CN"
      now={() => Date.parse("2026-12-09T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSnapshot(true));
}

function jsonOk(agentId: string): Response {
  return new Response(JSON.stringify({ agentId, readUpToTurn: 2, status: "idle", changed: true }), {
    status: 200, headers: { "content-type": "application/json" },
  });
}

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 800 }]);
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  setViewportWidth(1024);
});

async function expandProjectInList(
  user: ReturnType<typeof userEvent.setup>,
  listTestId: "sidebar-project-list" | "project-list",
): Promise<void> {
  const list = await screen.findByTestId(listTestId);
  const toggle = (await within(list).findByTestId(`project-row-${PROJECT_ID}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
}

it("clears in-flight markingIds and reports errors for every concurrent markRead call", async () => {
  const user = userEvent.setup();
  const pendingReads: DeferredResponse[] = [];
  const readCalls: string[] = [];
  setupDeferredReadBoard(pendingReads, readCalls);

  await expandProjectInList(user, "sidebar-project-list");
  await waitFor(() => { expect(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t3")).toBeTruthy(); });
  await user.click(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t3"));
  await waitFor(() => { expect(screen.getByTestId("conversation-view")).toBeTruthy(); });

  const dot1 = screen.getByTestId("agent-row-m1:t1").querySelector('button[data-status-dot="unseen"]');
  const dot2 = screen.getByTestId("agent-row-m1:t2").querySelector('button[data-status-dot="unseen"]');
  if (dot1 instanceof HTMLElement) await user.click(dot1);
  if (dot2 instanceof HTMLElement) await user.click(dot2);
  expect(readCalls).toEqual(["m1:t1", "m1:t2"]);

  pendingReads[0]?.resolve(new Response(JSON.stringify({ code: "INTERNAL_ERROR", message: "boom" }), { status: 500, headers: { "content-type": "application/json" } }));
  pendingReads[1]?.resolve(jsonOk("m1:t2"));

  await waitFor(() => { expect(screen.getByTestId("error-banner")).toBeTruthy(); });
  if (dot1 instanceof HTMLElement) await user.click(dot1);
  if (dot2 instanceof HTMLElement) await user.click(dot2);
  expect(readCalls).toEqual(["m1:t1", "m1:t2", "m1:t1", "m1:t2"]);
});

it("opens sidebar row when clicking non-unseen dot or unseen row padding outside the dot button", async () => {
  const user = userEvent.setup();
  const pendingReads: DeferredResponse[] = [];
  const readCalls: string[] = [];
  setupDeferredReadBoard(pendingReads, readCalls);

  await expandProjectInList(user, "sidebar-project-list");
  await waitFor(() => { expect(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t3")).toBeTruthy(); });
  await user.click(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t3"));
  await waitFor(() => { expect(screen.getByTestId("conversation-view")).toBeTruthy(); });

  const workingDot = screen.getByTestId("agent-row-m1:t4").querySelector('[data-status-dot="working"]');
  expect(workingDot).toBeTruthy();
  if (workingDot instanceof HTMLElement) await user.click(workingDot);
  expect(screen.getByTestId("agent-row-m1:t4").getAttribute("aria-selected")).toBe("true");

  const unseenSpacer = screen.getByTestId("agent-row-m1:t1").querySelector(".agent-cell--status-spacer");
  expect(unseenSpacer).toBeTruthy();
  if (unseenSpacer instanceof HTMLElement) await user.click(unseenSpacer);
  expect(screen.getByTestId("agent-row-m1:t1").getAttribute("aria-selected")).toBe("true");
  expect(readCalls).toEqual(["m1:t1"]);

  await user.click(screen.getByTestId(`plain-terminals-toggle-${PROJECT_ID}`));
  const plainDot = screen.getByTestId("plain-terminal-row-m1:t9").querySelector('[data-status-dot="seen"]');
  expect(plainDot).toBeTruthy();
  if (plainDot instanceof HTMLElement) await user.click(plainDot);
  expect(screen.getByTestId("plain-terminal-row-m1:t9").getAttribute("aria-selected")).toBe("true");
});

it("does not mark read or set aria-keyshortcuts when pressing Space on a new_reply row in overview", async () => {
  setViewportWidth(390);
  const user = userEvent.setup();
  const fakeState: FakeSeg3State = { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 };
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: createFakeSeg3Fetch(fakeState, convStream),
  });
  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={{ subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) }}
      conversationStreamAdapter={{ subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) }}
      credentialStore={credentialStore} initialLocale="zh-CN"
      now={() => Date.parse("2026-12-09T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSnapshot());

  await expandProjectInList(user, "project-list");
  await waitFor(() => { expect(within(screen.getByTestId("project-list")).getByTestId("agent-row-m1:t1")).toBeTruthy(); });
  const overviewReplyRow = within(screen.getByTestId("project-list")).getByTestId("agent-row-m1:t1");
  expect(overviewReplyRow.getAttribute("aria-keyshortcuts")).toBeNull();
  overviewReplyRow.focus();
  await user.keyboard(" ");
  expect(fakeState.markReadCalls).toBe(0);
});
