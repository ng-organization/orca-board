// @vitest-environment happy-dom
import {
  BoardEventSchema,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  type BoardEvent,
  type ConversationEvent,
} from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import { createMemoryStorage, QueueStream } from "../conversation/board-conversation-test-fixture.ts";
import { switchBoardLocale } from "../sidebar-tabs/open-board-page-test-fixture.ts";

const IDLE_CONV_ADAPTER: ConversationStreamAdapter = {
  subscribeConversation: (...args) => Promise.resolve(new QueueStream<ConversationEvent>().toIterable(args[1].signal)),
};

class ControllableStream {
  private readonly queue: BoardEvent[] = [];
  private waiter: ((result: IteratorResult<BoardEvent>) => void) | null = null;
  private closed = false;

  push(event: BoardEvent): void {
    if (this.closed) return;
    if (this.waiter !== null) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve({ done: false, value: event });
    } else {
      this.queue.push(event);
    }
  }

  close(): void {
    this.closed = true;
    if (this.waiter !== null) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve({ done: true, value: undefined });
    }
  }

  toAdapter(): EventStreamAdapter {
    return {
      subscribeEvents: (...args) => {
        const options = args[1];
        options.signal.addEventListener("abort", () => {
          this.close();
        });
        const iterable: AsyncIterable<BoardEvent> = {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              const queued = this.queue.shift();
              if (queued !== undefined) {
                return Promise.resolve({ done: false, value: queued });
              }
              if (this.closed) {
                return Promise.resolve({ done: true, value: undefined });
              }
              return new Promise((resolve) => {
                this.waiter = resolve;
              });
            },
          }),
        };
        return Promise.resolve(iterable);
      },
    };
  }
}

function createInitialSnapshotEvent(): BoardEvent {
  return BoardEventSchema.parse({
    kind: "snapshot", seq: 1, serverTime: "2026-12-06T12:15:00.000Z", reason: "initial",
    projects: [
      {
        kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "beta-app",
        agents: [{
          id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
          projectId: "repo:1111111111111111", name: "claude-reply", parentTerminalId: null,
          roleLabel: null, groupLabel: null, provider: "claude_code", status: "new_reply",
          waitingKind: null, statusSince: "2026-12-06T12:10:00.000Z", activity: "Summary ready", turnSeq: 2,
        }],
      },
      {
        kind: "remote_repo", id: "repo:2222222222222222", machineCode: null, name: "zebra-core",
        agents: [{
          id: "m1:t2", terminalId: "m1:t2", machineCode: "m1", machineLabel: null,
          projectId: "repo:2222222222222222", name: "agy-wait", parentTerminalId: null,
          roleLabel: null, groupLabel: null, provider: "agy", status: "waiting",
          waitingKind: "approval", statusSince: "2026-12-06T12:00:00.000Z", activity: "Approve command", turnSeq: 1,
        }],
      },
    ],
  });
}

function createIdleEventAfterMarkRead(): BoardEvent {
  return BoardEventSchema.parse({
    kind: "agent_upserted", seq: 2, serverTime: "2026-12-06T12:15:05.000Z",
    project: { kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "beta-app" },
    agent: {
      id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
      projectId: "repo:1111111111111111", name: "claude-reply", parentTerminalId: null,
      roleLabel: null, groupLabel: null, provider: "claude_code", status: "idle",
      waitingKind: null, statusSince: "2026-12-06T12:15:05.000Z", activity: "Summary ready", turnSeq: 2,
    },
  });
}

function createFakeApiFetch(
  stream: ControllableStream,
  seenHeaders: string[],
  onToken: (token: string) => void,
): typeof globalThis.fetch {
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    seenHeaders.push(req.headers.get(CONTRACT_VERSION_HEADER) ?? "");
    if (url.pathname === "/api/pairing/exchange" && req.method === "POST") {
      onToken("tok-exchanged-owner");
      const now = "2026-12-06T12:15:00.000Z";
      return Promise.resolve(
        new Response(
          JSON.stringify({
            token: "tok-exchanged-owner",
            tokenType: "Bearer",
            identity: { kind: "owner" },
            device: { id: "dev:0194b8c2a1f04e7b", name: "Board", pairedAt: now, lastUsedAt: now },
            expiresAt: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (
      decodeURIComponent(url.pathname) === "/api/agents/m1:t1/read" &&
      req.method === "POST"
    ) {
      stream.push(createIdleEventAfterMarkRead());
      return Promise.resolve(
        new Response(
          JSON.stringify({
            agentId: "m1:t1",
            readUpToTurn: 2,
            status: "idle",
            changed: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (decodeURIComponent(url.pathname) === "/api/agents/m1:t1/conversation") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            agentId: "m1:t1", serverTime: "2026-12-06T12:15:05.000Z", conversationSeq: 0,
            hasPreviousSessions: false, mode: "empty", sessionId: null,
            isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("Not found", { status: 404 }));
  };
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

function assertSidebarRowStatus(rowTestId: string, dotKind: string, statusText: string): void {
  const row = screen.getByTestId(rowTestId);
  expect(row.querySelector(`[data-status-dot="${dotKind}"]`)).toBeTruthy();
  expect(row.getAttribute("aria-label")).toContain(statusText);
}

async function expandProjectIn(
  user: ReturnType<typeof userEvent.setup>,
  listTestId: "project-list" | "sidebar-project-list",
  projectId: string,
): Promise<void> {
  const toggle = within(screen.getByTestId(listTestId))
    .getByTestId(`project-row-${projectId}`)
    .querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
}

it("exchanges hash one-time code, clears URL, renders grouped agents, marks read, and switches locale", async () => {
  setViewportWidth(390);
  const user = userEvent.setup();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  const stream = new ControllableStream();
  const replacedUrls: string[] = [];
  const seenHeaders: string[] = [];
  let currentToken: string | null = null;
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => currentToken,
    fetch: createFakeApiFetch(stream, seenHeaders, (tok) => { currentToken = tok; }),
  });

  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={stream.toAdapter()}
      conversationStreamAdapter={IDLE_CONV_ADAPTER} credentialStore={credentialStore}
      initialLocale="zh-CN" now={() => Date.parse("2026-12-06T12:15:00.000Z")}
      pairingSuccessDelayMs={0}
      locationHistory={{
        location: { pathname: "/", search: "", hash: "#code=otc_valid_123" },
        history: { replaceState: (...args) => { replacedUrls.push(String(args[2] ?? "")); } },
      }}
    />,
  );

  expect(replacedUrls).toEqual(["/"]);
  await waitFor(() => { expect(credentialStore.read()).toBe("tok-exchanged-owner"); });

  stream.push(createInitialSnapshotEvent());
  await waitFor(() => { expect(screen.getByTestId("project-list")).toBeTruthy(); });

  const overview = screen.getByTestId("project-list");
  const sections = within(overview).getAllByRole("heading", { level: 2 });
  expect(sections.map((el) => el.textContent)).toEqual(["zebra-core", "beta-app"]);
  expect(within(overview).getByText("1 个等你")).toBeTruthy();
  await expandProjectIn(user, "project-list", "repo:2222222222222222");
  await expandProjectIn(user, "project-list", "repo:1111111111111111");
  expect(screen.getByText("15 分钟前")).toBeTruthy();
  expect(screen.queryByText("Approve command")).toBeNull();
  assertSidebarRowStatus("agent-row-m1:t2", "waiting", "等你 · 要批准");
  assertSidebarRowStatus("agent-row-m1:t1", "unseen", "待查看");

  await user.click(within(overview).getByRole("button", { name: "打开 claude-reply 的对话" }));
  setViewportWidth(1280);
  await waitFor(() => { assertSidebarRowStatus("agent-row-m1:t1", "seen", "完成"); });

  await switchBoardLocale((el) => user.click(el));
  assertSidebarRowStatus("agent-row-m1:t2", "waiting", "Waiting · Approval");
  assertSidebarRowStatus("agent-row-m1:t1", "seen", "Done");
  expect(seenHeaders.every((v) => v === CONTRACT_VERSION)).toBe(true);
});

it("shows pairing page with short code and device name inputs when unauthenticated and no hash code is present", () => {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  render(
    <BoardApp
      apiBundle={apiBundle}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      locationHistory={{
        location: { pathname: "/", search: "", hash: "" },
        history: { replaceState: () => undefined },
      }}
    />,
  );
  expect(screen.getByTestId("auth-required")).toBeTruthy();
  expect(screen.getByRole("textbox", { name: /短码/u })).toBeTruthy();
  expect(screen.getByRole("textbox", { name: /设备名/u })).toBeTruthy();
  expect(screen.getByRole("button", { name: /配对/u })).toBeTruthy();
});
