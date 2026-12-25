// @vitest-environment happy-dom
import {
  ConversationEventSchema,
  type ConversationEvent,
  type Segment3BoardEvent,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  encodeUtf8Base64,
  makeSeg3BoardSnapshot,
  type FakeSeg3State,
} from "./board-conversation-test-fixture.ts";

function setupBoard(fakeState: FakeSeg3State) {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const fakeFetch = createFakeSeg3Fetch(fakeState, convStream);
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: fakeFetch,
  });
  const eventAdapter: EventStreamAdapter = {
    subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)),
  };
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const screenAdapter: TerminalScreenStreamAdapter = {
    watchScreen: (...args) => Promise.resolve(screenStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={eventAdapter}
      conversationStreamAdapter={convAdapter}
      terminalScreenStreamAdapter={screenAdapter}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      now={() => Date.parse("2026-12-07T10:10:00.000Z")}
      locationHistory={{
        location: { pathname: "/", search: "", hash: "" },
        history: { replaceState: () => undefined },
      }}
    />,
  );
  boardStream.push(makeSeg3BoardSnapshot());
  return { boardStream, convStream, screenStream };
}

afterEach(() => {
  cleanup();
});

it("keeps plain terminals collapsed by default and opens live read-only terminal screen", async () => {
  const user = userEvent.setup();
  const fakeState: FakeSeg3State = { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 };
  const { screenStream } = setupBoard(fakeState);

  await waitFor(() => {
    expect(screen.getByTestId("sidebar-project-list")).toBeTruthy();
  });

  const sidebar = screen.getByTestId("sidebar-project-list");
  const sidebarProjectToggle = within(sidebar)
    .getByTestId("project-row-repo:1111111111111111")
    .querySelector("[aria-expanded]");
  if (sidebarProjectToggle instanceof HTMLElement && sidebarProjectToggle.getAttribute("aria-expanded") === "false") {
    await user.click(sidebarProjectToggle);
  }
  const sidebarToggle = within(sidebar).getByTestId("plain-terminals-toggle-repo:1111111111111111");
  expect(sidebarToggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByTestId("plain-terminal-row-m1:t9")).toBeNull();

  await user.click(sidebarToggle);
  expect(sidebarToggle.getAttribute("aria-expanded")).toBe("true");
  await user.click(within(sidebar).getByRole("button", { name: "查看终端 dev-shell 的画面" }));

  screenStream.push({ kind: "init", cols: 120, rows: 40 });
  screenStream.push({
    kind: "output",
    data: encodeUtf8Base64("PID USER COMMAND\r\n101 dev htop\r\n"),
  });

  await waitFor(() => {
    expect(screen.getByTestId("terminal-live-screen").textContent).toContain("101 dev htop");
  });
  expect(screen.queryByTestId("terminal-refresh-button")).toBeNull();
});

it("renders collapsed thinking/tools, shows line diff, loads truncated output, paginates older, and switches sessions", async () => {
  const user = userEvent.setup();
  const fakeState: FakeSeg3State = { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 };
  setupBoard(fakeState);

  await waitFor(() => {
    expect(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1")).toBeTruthy();
  });
  await user.click(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1"));
  await waitFor(() => {
    expect(screen.getByText("All done!")).toBeTruthy();
  });
  expect(fakeState.markReadCalls).toBe(1);
  expect(screen.queryByText("Hidden chain of thought")).toBeNull();
  expect(screen.queryByTestId("file-diff-view")).toBeNull();

  await user.click(screen.getByTestId("thinking-toggle-b-think"));
  expect(screen.getByText("Hidden chain of thought")).toBeTruthy();

  await user.click(screen.getByTestId("tool-toggle-b-tool"));
  expect(screen.getByTestId("file-diff-view").textContent).toContain("-const v = 1;");
  expect(screen.getByTestId("file-diff-view").textContent).toContain("+const v = 2;");

  await user.click(screen.getByTestId("load-full-output-button"));
  await waitFor(() => {
    expect(screen.getByTestId("loaded-full-output").textContent).toBe("FULL_TRUNCATED_TOOL_OUTPUT_TEXT");
  });

  await user.click(screen.getByTestId("load-older-button"));
  await waitFor(() => {
    expect(screen.getByText("Earlier message loaded on scroll up")).toBeTruthy();
  });

  await user.click(screen.getByTestId("conversation-menu-trigger"));
  await user.click(await screen.findByTestId("conversation-menu-sessions"));
  await waitFor(() => {
    expect(screen.getByTestId("session-item-sess-old")).toBeTruthy();
  });
  await user.click(screen.getByTestId("session-item-sess-old"));
  await waitFor(() => {
    expect(screen.getByText("Previous session answer")).toBeTruthy();
  });
  expect(screen.queryByTestId("composer-textarea")).toBeNull();
  expect(screen.getByTestId("composer-lock-banner")).toBeTruthy();

  await user.click(screen.getByTestId("back-to-current-session-button"));
  await waitFor(() => {
    expect(screen.getByText("All done!")).toBeTruthy();
  });
});

async function verifyTwoStepStopFlow(
  user: ReturnType<typeof userEvent.setup>,
  boardStream: QueueStream<Segment3BoardEvent>,
  fakeState: FakeSeg3State,
): Promise<void> {
  expect(screen.queryByTestId("stop-agent-button")).toBeNull();
  boardStream.push({
    kind: "agent_upserted",
    seq: 2,
    serverTime: "2026-12-07T10:11:06.000Z",
    project: {
      kind: "remote_repo",
      id: "repo:1111111111111111",
      machineCode: null,
      name: "orca-board",
    },
    agent: {
      id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
      projectId: "repo:1111111111111111", name: "claude-coder", parentTerminalId: null,
      roleLabel: null, groupLabel: null, provider: "claude_code", status: "working",
      waitingKind: null, statusSince: "2026-12-07T10:11:06.000Z", activity: "Running tests", turnSeq: 3,
    },
  });
  await waitFor(() => {
    expect(screen.getByTestId("stop-agent-button")).toBeTruthy();
  });

  await user.click(screen.getByTestId("stop-agent-button"));
  expect(fakeState.interruptCalls).toBe(0);
  await user.click(screen.getByTestId("stop-cancel-button"));
  expect(fakeState.interruptCalls).toBe(0);

  await user.click(screen.getByTestId("stop-agent-button"));
  await user.click(screen.getByTestId("stop-confirm-button"));
  await waitFor(() => {
    expect(fakeState.interruptCalls).toBe(1);
    expect(screen.getByTestId("stop-outcome").textContent).toContain("已发送叫停按键");
  });
}

it("uploads image, retries 503 send, updates delivery state to read, and enforces two-step stop", async () => {
  const user = userEvent.setup();
  const fakeState: FakeSeg3State = { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 };
  const { boardStream, convStream } = setupBoard(fakeState);

  await waitFor(() => {
    expect(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1")).toBeTruthy();
  });
  await user.click(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1"));
  await waitFor(() => {
    expect(screen.getByText("All done!")).toBeTruthy();
  });

  const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
  fireEvent.change(screen.getByTestId("composer-image-input"), { target: { files: [pngFile] } });
  await waitFor(() => {
    expect(fakeState.uploadedImages).toBe(1);
    expect(screen.getByText("shot.png")).toBeTruthy();
  });

  await user.type(screen.getByTestId("composer-textarea"), "Ship it");
  await user.click(screen.getByTestId("composer-send-button"));
  await waitFor(() => {
    expect(screen.getByText("未送出，重试中…")).toBeTruthy();
  });
  expect(fakeState.uploadedImages).toBe(1);

  await waitFor(
    () => {
      expect(screen.getByTestId("delivery-badge-msg:001122334455").textContent).toBe("已送达");
    },
    { timeout: 3_000 },
  );
  expect(fakeState.uploadedImages).toBe(1);

  convStream.push(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq: 2, serverTime: "2026-12-07T10:11:00.000Z",
    agentId: "m1:t1", sessionId: "sess-cur",
    blocks: [{ id: "b-sent", sessionId: "sess-cur", timestamp: "2026-12-07T10:11:00.000Z", kind: "owner_message", text: "Ship it", imageCount: 1, truncated: false, outputId: null }],
  }));
  convStream.push(ConversationEventSchema.parse({
    kind: "conversation_delivery_updated", seq: 3, serverTime: "2026-12-07T10:11:05.000Z",
    agentId: "m1:t1", messageId: "msg:001122334455", deliveryState: "read", matchedBlockId: "b-sent",
  }));
  await waitFor(() => {
    expect(screen.getByTestId("delivery-badge-b-sent").textContent).toBe("已读");
  });

  await verifyTwoStepStopFlow(user, boardStream, fakeState);
});

it("locks composer with guidance for waiting and unreported agents", async () => {
  const user = userEvent.setup();
  const fakeState: FakeSeg3State = { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 };
  setupBoard(fakeState);

  await waitFor(() => {
    expect(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t2")).toBeTruthy();
  });
  await user.click(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t2"));
  await waitFor(() => {
    expect(screen.getByTestId("conversation-empty")).toBeTruthy();
  });
  expect(screen.getByTestId("composer-lock-banner").textContent).toContain("等你 · 要批准");
  expect(screen.getByTestId("composer-lock-banner").textContent).toContain("Approve rm -rf tmp");
  expect(screen.queryByTestId("composer-textarea")).toBeNull();

  await user.click(screen.getByTestId("agent-open-m1:t3"));
  await waitFor(() => {
    expect(screen.getByTestId("composer-lock-banner").textContent).toContain("未知");
  });
  expect(screen.queryByTestId("composer-textarea")).toBeNull();
});
