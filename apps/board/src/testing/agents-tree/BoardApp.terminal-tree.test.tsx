// @vitest-environment happy-dom
import {
  BoardEventSchema,
  type ConversationEvent,
  type Segment3BoardEvent,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import { createOwnerSendClient } from "../../conversation/composer/owner-send-client.ts";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  encodeUtf8Base64,
  type FakeSeg3State,
} from "../conversation/board-conversation-test-fixture.ts";

const PROJECT_ID = "local:m1:aaaaaaaaaaaaaaaa";

function makePlainEntry(
  id: string,
  name: string,
  command: string,
  title: string | null,
  roleLabel: string | null,
) {
  return {
    id, machineCode: "m1", machineLabel: null, projectId: PROJECT_ID, name,
    command, title, startedAt: "2026-12-09T09:50:00.000Z",
    parentTerminalId: null, roleLabel, groupLabel: null,
  };
}

function makeTreeSnapshot(): Segment3BoardEvent {
  return BoardEventSchema.parse({
    kind: "snapshot",
    reason: "initial",
    seq: 1,
    serverTime: "2026-12-09T10:10:00.000Z",
    projects: [
      {
        kind: "local",
        id: PROJECT_ID,
        machineCode: "m1",
        name: "demo-tree",
        agents: [
          {
            id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
            projectId: PROJECT_ID, name: "child-claude", provider: "claude_code",
            status: "new_reply", waitingKind: null, statusSince: "2026-12-09T10:00:00.000Z",
            activity: "Ready", turnSeq: 2, conversationSeq: 2,
            parentTerminalId: "m1:t9", roleLabel: "worker", groupLabel: "squad-1",
          },
        ],
        terminals: [
          makePlainEntry("m1:t9", "dev-shell", "htop", "dev-shell", "runner"),
          makePlainEntry("m1:t10", "idle-shell", "bash", null, null),
        ],
      },
    ],
  });
}

function setupTreeBoard(
  fakeState: FakeSeg3State,
  initialSnapshot: Segment3BoardEvent = makeTreeSnapshot(),
): {
  readonly boardStream: QueueStream<Segment3BoardEvent>;
  readonly screenStream: QueueStream<TerminalScreenStreamEvent>;
} {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const fakeFetch = createFakeSeg3Fetch(fakeState, convStream);
  const apiOpts = { baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: fakeFetch };
  const apiBundle = createBoardApiClient(apiOpts);
  const ownerSendClient = createOwnerSendClient(apiOpts);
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
      apiBundle={apiBundle} ownerSendClient={ownerSendClient} eventStreamAdapter={eventAdapter}
      conversationStreamAdapter={convAdapter} terminalScreenStreamAdapter={screenAdapter}
      credentialStore={credentialStore} initialLocale="zh-CN"
      now={() => Date.parse("2026-12-09T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(initialSnapshot);
  return { boardStream, screenStream };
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

async function expandTreeProject(
  user: ReturnType<typeof userEvent.setup>,
  listTestId: "sidebar-project-list" | "project-list",
): Promise<void> {
  const list = await screen.findByTestId(listTestId);
  const toggle = (await within(list).findByTestId(`project-row-${PROJECT_ID}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
}

it("clicks nested AI row and hosting plain terminal row, sets aria-selected, and exposes labels to screen readers", async () => {
  const user = userEvent.setup();
  const { screenStream } = setupTreeBoard({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 });

  await expandTreeProject(user, "sidebar-project-list");
  await waitFor(() => {
    const sidebar = screen.getByTestId("sidebar-project-list");
    expect(within(sidebar).getByTestId(`plain-terminals-toggle-${PROJECT_ID}`)).toBeTruthy();
    expect(within(sidebar).getByTestId("agent-row-m1:t1")).toBeTruthy();
  });

  await user.click(
    within(screen.getByTestId("sidebar-project-list")).getByRole("button", { name: "打开 child-claude 的对话（角色：工人）" }),
  );
  await waitFor(() => {
    expect(screen.getByText("All done!")).toBeTruthy();
  });
  expect(screen.getByTestId("agent-row-m1:t1").getAttribute("aria-selected")).toBe("true");

  await user.click(screen.getByTestId(`plain-terminals-toggle-${PROJECT_ID}`));
  expect(screen.getByTestId("plain-terminal-row-m1:t9").getAttribute("aria-selected")).toBe("false");

  await user.click(
    screen.getByRole("button", { name: "查看终端 dev-shell 的画面（角色：runner）" }),
  );
  screenStream.push({ kind: "init", cols: 120, rows: 40 });
  screenStream.push({ kind: "output", data: encodeUtf8Base64("101 dev htop\r\n") });
  await waitFor(() => {
    expect(screen.getByTestId("terminal-live-screen").textContent).toContain("101 dev htop");
  });
  expect(screen.getByTestId("plain-terminal-row-m1:t9").getAttribute("aria-selected")).toBe("true");
  expect(screen.getByTestId("agent-row-m1:t1").getAttribute("aria-selected")).toBe("false");
});

it("supports WAI-ARIA Tree View roving tabindex and arrow/enter keyboard navigation within a single project tree", async () => {
  const user = userEvent.setup();
  setupTreeBoard({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 });

  const sidebar = await screen.findByTestId("sidebar-project-list");
  const projectToggle = within(sidebar)
    .getByTestId(`project-row-${PROJECT_ID}`)
    .querySelector('[aria-expanded="false"]');
  if (projectToggle instanceof HTMLElement) await user.click(projectToggle);
  await waitFor(() => {
    expect(within(sidebar).getByRole("tree")).toBeTruthy();
  });

  const tree = within(sidebar).getByRole("tree");
  const initialItems = within(sidebar).getAllByRole("treeitem");
  expect(tree.children.length).toBe(initialItems.length);
  expect(initialItems.filter((el) => el.getAttribute("tabindex") === "0")).toHaveLength(1);

  const groupRow = within(sidebar).getByRole("treeitem", { name: "工作组：squad-1" });
  groupRow.focus();
  await user.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(within(sidebar).getByTestId("agent-row-m1:t1"));

  await user.keyboard("{Enter}");
  await waitFor(() => {
    expect(screen.getByText("All done!")).toBeTruthy();
  });
  expect(screen.getByTestId("agent-row-m1:t1").getAttribute("aria-selected")).toBe("true");

  screen.getByTestId("agent-row-m1:t1").focus();
  await user.keyboard("{ArrowLeft}");
  expect(document.activeElement).toBe(groupRow);

  await user.keyboard("{ArrowDown}{ArrowDown}");
  const toggleBtn = screen.getByTestId(`plain-terminals-toggle-${PROJECT_ID}`);
  expect(document.activeElement).toBe(toggleBtn.closest('[role="treeitem"]'));
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

  await user.keyboard("{ArrowRight}");
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByTestId("plain-terminal-row-m1:t9")).toBeTruthy();
  expect(screen.getByTestId("plain-terminal-row-m1:t10")).toBeTruthy();

  await user.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(screen.getByTestId("plain-terminal-row-m1:t9"));

  await user.keyboard("{ArrowLeft}");
  expect(document.activeElement).toBe(toggleBtn.closest('[role="treeitem"]'));
  await user.keyboard("{ArrowLeft}");
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByTestId("plain-terminal-row-m1:t9")).toBeNull();
  expect(screen.queryByTestId("plain-terminal-row-m1:t10")).toBeNull();
});

it("keeps arrow, home, and end keyboard navigation working immediately after mouse clicking a row or toggle", async () => {
  const user = userEvent.setup();
  setupTreeBoard({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 });

  await expandTreeProject(user, "sidebar-project-list");
  await waitFor(() => {
    expect(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1")).toBeTruthy();
  });

  await user.click(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1"));
  await waitFor(() => {
    expect(screen.getByTestId("conversation-view")).toBeTruthy();
  });

  await user.keyboard("{ArrowDown}");
  const toggleBtn = screen.getByTestId(`plain-terminals-toggle-${PROJECT_ID}`);
  const toggleRow = toggleBtn.closest('[role="treeitem"]');
  expect(document.activeElement).toBe(toggleRow);
  expect(toggleRow?.getAttribute("tabindex")).toBe("0");

  await user.click(toggleBtn);
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByTestId("plain-terminal-row-m1:t10")).toBeTruthy();

  await user.keyboard("{ArrowUp}");
  expect(document.activeElement).toBe(screen.getByTestId("agent-row-m1:t1"));

  await user.click(
    screen.getByRole("button", { name: "查看终端 dev-shell 的画面（角色：runner）" }),
  );
  await user.keyboard("{End}");
  expect(document.activeElement).toBe(screen.getByTestId("plain-terminal-row-m1:t10"));
  await user.keyboard("{Home}");
  expect(document.activeElement).toBe(screen.getByRole("treeitem", { name: "工作组：squad-1" }));
});

it("keeps a collapsed plain group expanded and keyboard usable after clicking its terminal from overview", async () => {
  setViewportWidth(390);
  const user = userEvent.setup();
  const { screenStream } = setupTreeBoard({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 });

  await expandTreeProject(user, "project-list");
  await waitFor(() => {
    expect(within(screen.getByTestId("project-list")).getByTestId(`plain-terminals-toggle-${PROJECT_ID}`)).toBeTruthy();
  });
  expect(screen.queryByTestId("terminal-screen-view")).toBeNull();

  const overview = screen.getByTestId("project-list");
  await user.click(within(overview).getByTestId(`plain-terminals-toggle-${PROJECT_ID}`));
  expect(within(overview).getByTestId("plain-terminal-row-m1:t10")).toBeTruthy();

  await user.click(within(overview).getByRole("button", { name: "查看终端 idle-shell 的画面" }));
  setViewportWidth(1024);
  screenStream.push({ kind: "init", cols: 120, rows: 40 });
  screenStream.push({ kind: "output", data: encodeUtf8Base64("idle-shell prompt\r\n") });
  await waitFor(() => {
    expect(screen.getByTestId("board-workspace")).toBeTruthy();
    expect(screen.getByTestId("terminal-live-screen").textContent).toContain("idle-shell prompt");
  });

  const sidebarToggle = screen.getByTestId(`plain-terminals-toggle-${PROJECT_ID}`);
  expect(sidebarToggle.getAttribute("aria-expanded")).toBe("true");
  const selectedRow = screen.getByTestId("plain-terminal-row-m1:t10");
  expect(selectedRow.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(selectedRow);

  await user.keyboard("{Home}");
  expect(document.activeElement).toBe(screen.getByRole("treeitem", { name: "工作组：squad-1" }));
  await user.keyboard("{End}");
  expect(document.activeElement).toBe(selectedRow);
});

it("does not steal focus back to sidebar when a snapshot reorders rows while focus is outside sidebar", async () => {
  const user = userEvent.setup();
  const makeAgent = (id: string, name: string, status: "working" | "waiting", since: string) => ({
    id, terminalId: id, machineCode: "m1", machineLabel: null,
    projectId: PROJECT_ID, name, provider: "claude_code",
    status, waitingKind: status === "waiting" ? "approval" : null,
    statusSince: since, activity: "Ready", turnSeq: 2, conversationSeq: 2,
    parentTerminalId: null, roleLabel: null, groupLabel: null,
  });
  const makeOrderSnapshot = (seq: number, secondStatus: "working" | "waiting") =>
    BoardEventSchema.parse({
      kind: "snapshot", reason: seq === 1 ? "initial" : "resync", seq,
      serverTime: "2026-12-09T10:10:00.000Z",
      projects: [{
        kind: "local", id: PROJECT_ID, machineCode: "m1", name: "demo-tree",
        agents: [
          makeAgent("m1:t1", "agent-a", "working", "2026-12-09T10:00:00.000Z"),
          makeAgent("m1:t2", "agent-b", secondStatus, "2026-12-09T10:01:00.000Z"),
        ],
        terminals: [],
      }],
    });

  const { boardStream } = setupTreeBoard(
    { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
    makeOrderSnapshot(1, "working"),
  );
  await expandTreeProject(user, "sidebar-project-list");
  await waitFor(() => {
    expect(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1")).toBeTruthy();
  });

  await user.click(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1"));
  await waitFor(() => {
    expect(screen.getByTestId("board-workspace")).toBeTruthy();
    expect(screen.getByText("All done!")).toBeTruthy();
  });
  expect(document.activeElement).toBe(screen.getByTestId("agent-row-m1:t1"));

  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  expect(document.activeElement).toBe(document.body);

  boardStream.push(makeOrderSnapshot(2, "waiting"));
  await waitFor(() => {
    const items = screen.getAllByRole("treeitem");
    expect(items[0]?.getAttribute("data-terminal-id")).toBe("m1:t2");
    expect(items[1]?.getAttribute("data-terminal-id")).toBe("m1:t1");
  });

  expect(document.activeElement).toBe(document.body);
});
