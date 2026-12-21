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
import { buildTerminalTree } from "../../agents/tree/terminal-tree.ts";
import { flattenProjectTreeRows, resolveTreeKeyAction } from "../../agents/tree/terminal-tree-rows.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { resolveAgentDotKind } from "../../terminals/tree/TerminalTreeParts.tsx";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  type FakeSeg3State,
} from "../conversation/board-conversation-test-fixture.ts";

const PROJECT_ID = "local:m1:aaaaaaaaaaaaaaaa";

function makeAgent(id: string, name: string, status: "idle" | "new_reply" | "working") {
  return {
    id, terminalId: id, machineCode: "m1", machineLabel: null,
    projectId: PROJECT_ID, name, provider: "claude_code" as const,
    status, waitingKind: null,
    statusSince: "2026-12-09T10:00:00.000Z", activity: "Ready", turnSeq: 2, conversationSeq: 2,
    parentTerminalId: null, roleLabel: null, groupLabel: null,
  };
}

function setupDotsBoard(fakeState: FakeSeg3State) {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: createFakeSeg3Fetch(fakeState, convStream),
  });
  const eventAdapter: EventStreamAdapter = {
    subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)),
  };
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={eventAdapter}
      conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      now={() => Date.parse("2026-12-09T10:10:00.000Z")}
      locationHistory={{
        location: { pathname: "/", search: "", hash: "" },
        history: { replaceState: () => undefined },
      }}
    />,
  );
  boardStream.push(
    BoardEventSchema.parse({
      kind: "snapshot", reason: "initial", seq: 1, serverTime: "2026-12-09T10:10:00.000Z",
      projects: [{
        kind: "local", id: PROJECT_ID, machineCode: "m1", name: "demo-dots",
        agents: [
          makeAgent("m1:t1", "reply-a", "new_reply"),
          makeAgent("m1:t2", "quiet-b", "idle"),
          makeAgent("m1:t3", "busy-c", "working"),
        ],
        terminals: [],
      }],
    }),
  );
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

it("resolves Space to mark_read only on new_reply rows and maps agent statuses to six dot kinds", () => {
  const reply = makeAgent("m1:t1", "reply-a", "new_reply");
  const idle = makeAgent("m1:t2", "idle-b", "idle");
  const [section] = buildTerminalTree([
    { kind: "local", id: PROJECT_ID, machineCode: "m1", name: "demo-dots", agents: [reply, idle], terminals: [] },
  ]);
  expect(section).toBeDefined();
  if (section === undefined) return;
  const rows = flattenProjectTreeRows(section, new Set());
  expect(resolveTreeKeyAction(rows, 0, " ")).toBeNull();
  expect(resolveTreeKeyAction(rows, 1, " ")).toBeNull();
  expect(resolveTreeKeyAction(rows, 0, " ", { allowMarkRead: true })).toEqual({
    type: "mark_read",
    agent: reply,
  });
  expect(resolveTreeKeyAction(rows, 1, " ", { allowMarkRead: true })).toBeNull();

  expect(resolveAgentDotKind("waiting")).toBe("waiting");
  expect(resolveAgentDotKind("error")).toBe("error");
  expect(resolveAgentDotKind("working")).toBe("working");
  expect(resolveAgentDotKind("new_reply")).toBe("unseen");
  expect(resolveAgentDotKind("idle")).toBe("seen");
  expect(resolveAgentDotKind("unreported")).toBe("unreported");
});

it("marks a new_reply sidebar row as seen via dot click without opening it and keeps focus on the row", async () => {
  const user = userEvent.setup();
  const fakeState: FakeSeg3State = { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 };
  setupDotsBoard(fakeState);

  const list = await screen.findByTestId("sidebar-project-list");
  const toggle = (await within(list).findByTestId(`project-row-${PROJECT_ID}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await waitFor(() => {
    expect(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t2")).toBeTruthy();
  });
  await user.click(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t2"));
  await waitFor(() => {
    expect(screen.getByTestId("board-workspace")).toBeTruthy();
    expect(screen.getByTestId("conversation-view")).toBeTruthy();
  });
  expect(fakeState.markReadCalls).toBe(0);

  const busyRow = screen.getByTestId("agent-row-m1:t3");
  busyRow.focus();
  await user.keyboard(" ");
  expect(fakeState.markReadCalls).toBe(0);

  const replyRow = screen.getByTestId("agent-row-m1:t1");
  expect(replyRow.getAttribute("aria-keyshortcuts")).toBe("Space");
  const dotButton = replyRow.querySelector('button[data-status-dot="unseen"]');
  expect(dotButton).toBeTruthy();
  if (dotButton instanceof HTMLElement) await user.click(dotButton);

  expect(fakeState.markReadCalls).toBe(1);
  expect(document.activeElement).toBe(replyRow);
  expect(screen.getByTestId("agent-row-m1:t2").getAttribute("aria-selected")).toBe("true");
  expect(replyRow.getAttribute("aria-selected")).toBe("false");
});
