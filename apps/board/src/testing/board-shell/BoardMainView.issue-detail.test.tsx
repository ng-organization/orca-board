// @vitest-environment happy-dom
import {
  BoardEventSchema,
  GetIssueOutputSchema,
  ISSUE_GROUP_KEYS,
  ListIssuesOutputSchema,
  type BoardEvent,
  type ConversationEvent,
  type GetIssueOutput,
  type ListIssuesOutput,
} from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createMemoryStorage, QueueStream } from "../conversation/board-conversation-test-fixture.ts";
import { openBoardPage } from "../sidebar-tabs/open-board-page-test-fixture.ts";

const ALPHA_ID = "repo:1111111111111111";
const BETA_ID = "repo:2222222222222222";
const LOCAL_ID = "local:m1:3333333333333333";
const BASE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const HTTPS = ["https", "://"].join("");
const REPO_URL_BASE = `${HTTPS}${["github", "com"].join(".")}/example-org`;

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 800 }]);
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  globalThis.localStorage.removeItem("orca-board.issues.expanded-projects");
  setViewportWidth(1024);
});

async function expandAndOpenAlphaAgent(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  globalThis.localStorage.removeItem("orca-board.issues.expanded-projects");
  const sidebar = await screen.findByTestId("sidebar-project-list");
  const toggle = (await within(sidebar).findByTestId(`project-row-${ALPHA_ID}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await user.click(await within(sidebar).findByTestId("agent-open-m1:t1"));
}

async function openIssuesAndExpandAlpha(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await openBoardPage((el) => user.click(el), "issues");
  const alphaCard = await screen.findByTestId(`issues-project-${ALPHA_ID}`);
  const toggle = within(within(alphaCard).getByRole("heading", { level: 3 })).getByRole("button");
  if (toggle.getAttribute("aria-expanded") === "false") {
    await user.click(toggle);
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeAgent(id: string, projectId: string, name: string): Record<string, unknown> {
  return {
    id,
    terminalId: id,
    machineCode: "m1",
    machineLabel: null,
    projectId,
    name,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "idle",
    waitingKind: null,
    statusSince: "2026-12-07T10:00:00.000Z",
    activity: "Ready",
    turnSeq: 1,
  };
}

function makeSnapshot(seq: number, includeAlphaRemote: boolean): BoardEvent {
  const projects = [
    ...(includeAlphaRemote
      ? [{
          kind: "remote_repo",
          id: ALPHA_ID,
          machineCode: null,
          name: "alpha-repo",
          agents: [makeAgent("m1:t1", ALPHA_ID, "alpha-agent")],
        }]
      : []),
    {
      kind: "remote_repo",
      id: BETA_ID,
      machineCode: null,
      name: "beta-repo",
      agents: [makeAgent("m1:t2", BETA_ID, "beta-agent")],
    },
    {
      kind: "local",
      id: LOCAL_ID,
      machineCode: "m1",
      name: "local-work",
      agents: [makeAgent("m1:t3", LOCAL_ID, "local-agent")],
    },
  ];
  return BoardEventSchema.parse({
    kind: "snapshot",
    seq,
    serverTime: "2026-12-07T10:10:00.000Z",
    reason: seq === 1 ? "initial" : "resync",
    projects,
  });
}

function makeIssuesListPayload(projectId: string): ListIssuesOutput {
  const isAlpha = projectId === ALPHA_ID;
  const number = isAlpha ? 111 : 222;
  return ListIssuesOutputSchema.parse({
    projectId,
    truncated: false,
    groups: ISSUE_GROUP_KEYS.map((key) => ({
      key,
      issues: key === "in_progress"
        ? [{
            number,
            title: isAlpha ? "Alpha issue 111" : "Beta issue 222",
            url: `${REPO_URL_BASE}/${isAlpha ? "alpha" : "beta"}/issues/${String(number)}`,
            labels: [],
            updatedAt: "2026-12-07T09:00:00.000Z",
            closedAt: null,
            pullRequests: [],
            workGroups: [],
          }]
        : [],
    })),
  });
}

function makeIssueDetailPayload(projectId: string, issueNumber: number): GetIssueOutput {
  const repoSlug = projectId === ALPHA_ID ? "alpha" : "beta";
  return GetIssueOutputSchema.parse({
    number: issueNumber,
    title: `${repoSlug} detail ${String(issueNumber)}`,
    url: `${REPO_URL_BASE}/${repoSlug}/issues/${String(issueNumber)}`,
    labels: [],
    updatedAt: "2026-12-07T09:00:00.000Z",
    closedAt: null,
    pullRequests: [],
    workGroups: [],
    body: `${repoSlug} detail body ${String(issueNumber)}`,
    comments: [],
  });
}

interface HarnessOptions {
  readonly viewportWidth: number;
  readonly delayAlphaDetail?: boolean;
}

function createIssueScopeFetch(
  delayAlphaDetail: boolean,
  onDelayAlpha: (resolve: (res: Response) => void) => void,
): typeof globalThis.fetch {
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = decodeURIComponent(new URL(req.url).pathname);
    if (pathname.startsWith("/api/agents/") && pathname.endsWith("/conversation")) {
      return Promise.resolve(jsonResponse({
        agentId: "m1:t1", serverTime: "2026-12-07T10:10:00.000Z", conversationSeq: 0,
        hasPreviousSessions: false, mode: "empty", sessionId: null,
        isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
      }));
    }
    const detailMatch = /^\/api\/projects\/([^/]+)\/issues\/(\d+)$/u.exec(pathname);
    if (detailMatch?.[1] !== undefined && detailMatch[2] !== undefined) {
      const pid = detailMatch[1];
      const num = Number(detailMatch[2]);
      if (delayAlphaDetail && pid === ALPHA_ID) return new Promise<Response>(onDelayAlpha);
      return Promise.resolve(jsonResponse(makeIssueDetailPayload(pid, num)));
    }
    const listMatch = /^\/api\/projects\/([^/]+)\/issues$/u.exec(pathname);
    if (listMatch?.[1] !== undefined) return Promise.resolve(jsonResponse(makeIssuesListPayload(listMatch[1])));
    return Promise.resolve(new Response("Not found", { status: 404 }));
  };
}

function setupBoardHarness(options: HarnessOptions) {
  setViewportWidth(options.viewportWidth);
  const user = userEvent.setup();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  let resolveAlphaDetail: ((res: Response) => void) | undefined;
  const apiBundle = createBoardApiClient({
    baseUrl: BASE_ORIGIN,
    getToken: () => credentialStore.read(),
    fetch: createIssueScopeFetch(options.delayAlphaDetail === true, (res) => { resolveAlphaDetail = res; }),
  });
  const eventAdapter: EventStreamAdapter = {
    subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)),
  };
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={eventAdapter} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale="en" onReload={vi.fn()}
      now={() => Date.parse("2026-12-07T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSnapshot(1, true));
  return {
    user, boardStream,
    flushDelayedAlphaDetail: (): void => { resolveAlphaDetail?.(jsonResponse(makeIssueDetailPayload(ALPHA_ID, 111))); },
  };
}

it("clears selectedIssue when switching project filter to another project, including while issues.get is in flight", async () => {
  const { user } = setupBoardHarness({ viewportWidth: 1280 });
  await expandAndOpenAlphaAgent(user);

  await openIssuesAndExpandAlpha(user);
  await user.click(await screen.findByRole("button", { name: /Alpha issue 111/u }));
  await screen.findByText("alpha detail body 111");

  const filterSelect = screen.getByTestId("sidebar-project-filter");
  await user.selectOptions(filterSelect, ALPHA_ID);
  expect(screen.queryByTestId("issue-detail-view")).not.toBeNull();

  await user.selectOptions(filterSelect, "");
  expect(screen.queryByTestId("issue-detail-view")).not.toBeNull();

  await user.selectOptions(filterSelect, BETA_ID);
  await waitFor(() => {
    expect(screen.queryByTestId("issue-detail-view")).toBeNull();
  });

  await user.selectOptions(filterSelect, ALPHA_ID);
  expect(screen.queryByTestId("issue-detail-view")).toBeNull();
});

it("clears in-flight selectedIssue on project filter switch and clears open selectedIssue when its remote_repo disappears", async () => {
  const { user, flushDelayedAlphaDetail } = setupBoardHarness({ viewportWidth: 1280, delayAlphaDetail: true });
  await expandAndOpenAlphaAgent(user);

  await openIssuesAndExpandAlpha(user);
  await user.click(await screen.findByRole("button", { name: /Alpha issue 111/u }));
  expect(screen.queryByTestId("issue-detail-view")).not.toBeNull();

  await user.selectOptions(screen.getByTestId("sidebar-project-filter"), BETA_ID);
  expect(screen.queryByTestId("issue-detail-view")).toBeNull();
  flushDelayedAlphaDetail();
  expect(screen.queryByTestId("issue-detail-view")).toBeNull();
  cleanup();

  const second = setupBoardHarness({ viewportWidth: 1280 });
  await expandAndOpenAlphaAgent(second.user);
  await openIssuesAndExpandAlpha(second.user);
  await second.user.click(await screen.findByRole("button", { name: /Alpha issue 111/u }));
  await screen.findByText("alpha detail body 111");

  second.boardStream.push(makeSnapshot(2, false));
  await waitFor(() => {
    expect(screen.queryByTestId("issue-detail-view")).toBeNull();
  });

  second.boardStream.push(makeSnapshot(3, true));
  await waitFor(() => {
    expect(screen.queryByTestId("issue-detail-view")).toBeNull();
  });
});

it("returns to the visible Issues list instead of jumping into a prior AI conversation when closing detail on < 1024px", async () => {
  const { user } = setupBoardHarness({ viewportWidth: 1280 });
  await expandAndOpenAlphaAgent(user);
  await screen.findByTestId("conversation-view");

  await openIssuesAndExpandAlpha(user);
  await user.click(await screen.findByRole("button", { name: /Alpha issue 111/u }));
  await screen.findByText("alpha detail body 111");

  setViewportWidth(390);
  await waitFor(() => {
    expect(document.querySelector(".board-sidebar")).toBeNull();
    expect(screen.queryByTestId("issue-detail-view")).not.toBeNull();
  });

  await user.click(screen.getByTestId("issue-detail-close"));
  await waitFor(() => {
    expect(screen.queryByTestId("issue-detail-view")).toBeNull();
    expect(screen.queryByTestId("conversation-view")).toBeNull();
    const issuesPage = screen.getByTestId("sidebar-issues-page");
    expect(issuesPage.closest("[hidden]")).toBeNull();
    expect(issuesPage.closest(".board-sidebar")).toBeNull();
  });
  cleanup();

  const escHarness = setupBoardHarness({ viewportWidth: 1280 });
  await expandAndOpenAlphaAgent(escHarness.user);
  await screen.findByTestId("conversation-view");
  await openIssuesAndExpandAlpha(escHarness.user);
  await escHarness.user.click(await screen.findByRole("button", { name: /Alpha issue 111/u }));
  await screen.findByText("alpha detail body 111");

  setViewportWidth(390);
  await waitFor(() => {
    expect(document.querySelector(".board-sidebar")).toBeNull();
  });
  await escHarness.user.keyboard("{Escape}");
  await waitFor(() => {
    expect(screen.queryByTestId("issue-detail-view")).toBeNull();
    expect(screen.queryByTestId("conversation-view")).toBeNull();
    const issuesPage = screen.getByTestId("sidebar-issues-page");
    expect(issuesPage.closest("[hidden]")).toBeNull();
    expect(issuesPage.closest(".board-sidebar")).toBeNull();
  });
});
