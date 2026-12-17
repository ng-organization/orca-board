// @vitest-environment happy-dom
import {
  OTHER_PROJECT_ID,
  Segment3BoardEventSchema,
  type ConversationEvent,
  type Segment3BoardEvent,
} from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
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
} from "../conversation/board-conversation-test-fixture.ts";
import {
  ALPHA,
  ALPHA_ID,
  BETA,
  BETA_ID,
  GAMMA,
  GAMMA_ID,
  OPEN_AGENT,
  OTHER_NAME,
  chooseFilter,
  openIssuesPage,
  selectedTreeItem,
  setViewportWidth,
} from "./sidebar-issues-test-fixture.tsx";
import { ALPHA_GROUPS, BETA_GROUPS, FakeIssuesApi, titleElement, waitForIssue } from "./sidebar-issues-list-test-fixture.tsx";

const ALPHA_TITLE = ALPHA_GROUPS.waiting_on_owner[0]?.title ?? "";
const BETA_TITLE = BETA_GROUPS.in_progress[0]?.title ?? "";

function makeAgent(id: string, projectId: string, name: string) {
  return {
    id, terminalId: id, machineCode: "m1", machineLabel: null, projectId, name,
    parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
    status: "idle", waitingKind: null, statusSince: "2026-12-07T10:05:00.000Z", activity: "Ready", turnSeq: 1,
  };
}

function makeSnapshot(seq: number, includeBeta: boolean): Segment3BoardEvent {
  const projects = [
    {
      kind: "remote_repo", id: ALPHA_ID, machineCode: null, name: ALPHA,
      agents: [makeAgent(OPEN_AGENT, ALPHA_ID, "alpha-two")], terminals: [],
    },
    ...(includeBeta
      ? [{ kind: "remote_repo", id: BETA_ID, machineCode: null, name: BETA, agents: [makeAgent("m1:t4", BETA_ID, "beta-one")], terminals: [] }]
      : []),
    { kind: "local", id: GAMMA_ID, machineCode: "m1", name: GAMMA, agents: [makeAgent("m1:t5", GAMMA_ID, "gamma-one")], terminals: [] },
    { kind: "other", id: OTHER_PROJECT_ID, machineCode: null, name: OTHER_NAME, agents: [makeAgent("m1:t6", OTHER_PROJECT_ID, "other-one")], terminals: [] },
  ];
  return Segment3BoardEventSchema.parse({
    kind: "snapshot", seq, serverTime: "2026-12-07T10:10:00.000Z", reason: "initial", projects,
  });
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  setViewportWidth(1024);
});

// #554 第 8 条：页面上不再有只给测试用的 data-selected-project-id；工单页收到的项目从列表内容看（#532 原来读这个属性）。
it("#554 第 8 条：选中的 remote_repo 从快照里消失后，工单页回到「全部项目」——从列表内容看筛选结果，页面上没有 data-selected-project-id", async () => {
  setViewportWidth(1280);
  const user = userEvent.setup();
  const issuesApi = new FakeIssuesApi();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const baseFetch = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream);
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const match = /^\/api\/projects\/([^/]+)\/issues\/?$/u.exec(decodeURIComponent(new URL(req.url).pathname));
      if (req.method === "GET" && match?.[1] !== undefined) return issuesApi.handle(match[1]);
      return baseFetch(req);
    },
  });
  const eventAdapter: EventStreamAdapter = { subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) };
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={eventAdapter} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale="zh-CN" onReload={vi.fn()}
      now={() => Date.parse("2026-12-07T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSnapshot(1, true));
  const list = await screen.findByTestId("sidebar-project-list");
  const alphaToggle = (await within(list).findByTestId(`project-row-${ALPHA_ID}`)).querySelector('[aria-expanded="false"]');
  if (alphaToggle instanceof HTMLElement) await user.click(alphaToggle);
  await user.click(await within(list).findByTestId(`agent-open-${OPEN_AGENT}`));
  const sidebar = await waitFor(() => {
    const found = document.querySelector<HTMLElement>("aside.board-sidebar");
    if (found === null) throw new Error("no left column yet");
    expect(selectedTreeItem(found)).toBe(OPEN_AGENT);
    return found;
  });
  const shown = (page: HTMLElement, title: string): boolean => titleElement(page, title) !== null;

  const page = await openIssuesPage(user, sidebar);
  await waitForIssue(page, ALPHA_TITLE);
  await waitForIssue(page, BETA_TITLE);
  expect(document.querySelector("[data-selected-project-id]"), "默认「全部项目」：页面上没有 data-selected-project-id").toBeNull();

  await chooseFilter(user, page, BETA);
  await waitFor(() => { expect({ alpha: shown(page, ALPHA_TITLE), beta: shown(page, BETA_TITLE) }, "选了乙：只列乙的工单").toEqual({ alpha: false, beta: true }); });
  expect(document.querySelector("[data-selected-project-id]"), "选了乙：页面上没有 data-selected-project-id").toBeNull();

  boardStream.push(makeSnapshot(2, false));
  await waitFor(() => {
    expect({ alpha: shown(page, ALPHA_TITLE), beta: shown(page, BETA_TITLE) }, "乙从快照里消失后回到「全部项目」：列甲的工单、不再列乙").toEqual({ alpha: true, beta: false });
  });
  expect(document.querySelector("[data-selected-project-id]"), "乙消失后：页面上没有 data-selected-project-id").toBeNull();
});
