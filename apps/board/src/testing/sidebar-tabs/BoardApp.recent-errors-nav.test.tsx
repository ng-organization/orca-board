// @vitest-environment happy-dom
import {
  ProjectIdSchema,
  RecentErrorIdSchema,
  type ConversationEvent,
  type RecentErrorEntry,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  makeSeg3BoardSnapshot,
} from "../conversation/board-conversation-test-fixture.ts";
import { openBoardPage } from "./open-board-page-test-fixture.ts";

const BASE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const NOW_ISO = "2026-12-20T10:10:00.000Z";
const PROJECT_ID = ProjectIdSchema.parse("repo:1111111111111111");
const ISSUE_ERROR_ID = RecentErrorIdSchema.parse("E-7K9M2Q");
const FIRST_ERROR_ID = RecentErrorIdSchema.parse("E-2A3B4C");
const SECOND_ERROR_ID = RecentErrorIdSchema.parse("E-5D6E7F");
const SAMPLE_ISSUE_URL = `${["https", "://"].join("")}${["github", "com"].join(".")}/example-org/example-repo/issues/42`;

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 844 }]);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function makeTrackedInternalResponse(errorId: string, step: string, summary: string): Response {
  return jsonResponse({
    defined: true,
    code: "INTERNAL_ERROR",
    status: 500,
    message: "INTERNAL_ERROR",
    data: { params: { errorId, step, summary }, retryable: false, aiHint: "report_internal_error" },
  }, 500);
}

function makeRecentEntry(errorId: RecentErrorEntry["errorId"], step: string, summary: string): RecentErrorEntry {
  return { errorId, step, summary, retryable: false, count: 1, firstSeenAt: NOW_ISO, lastSeenAt: NOW_ISO };
}

function mountBoard(width: number, customFetch: typeof globalThis.fetch) {
  setViewportWidth(width);
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment5BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const apiBundle = createBoardApiClient({
    baseUrl: BASE_ORIGIN,
    getToken: () => credentialStore.read(),
    fetch: customFetch,
  });
  const eventAdapter: EventStreamAdapter = { subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) };
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={eventAdapter}
      conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      onReload={vi.fn()}
      now={() => Date.parse(NOW_ISO)}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSeg3BoardSnapshot());
  return { boardStream };
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  setViewportWidth(1024);
});

it("clears selected issue and keeps the mobile bottom bar (no drawer trigger) when jumping from issue detail error to recent errors", async () => {
  const baseFetch = createFakeSeg3Fetch(
    { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
    new QueueStream<ConversationEvent>(),
  );
  const issueEntry = makeRecentEntry(ISSUE_ERROR_ID, "issues.get", "issue fetch crashed");
  mountBoard(390, (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = decodeURIComponent(new URL(req.url).pathname);
    if (pathname === `/api/projects/${PROJECT_ID}/issues`) {
      return Promise.resolve(jsonResponse({
        projectId: PROJECT_ID,
        truncated: false,
        groups: [
          { key: "waiting_on_owner", issues: [] },
          {
            key: "in_progress",
            issues: [{ number: 42, title: "Broken issue", url: SAMPLE_ISSUE_URL, labels: [], updatedAt: NOW_ISO, closedAt: null, pullRequests: [], workGroups: [] }],
          },
          { key: "pr_open", issues: [] },
          { key: "not_started", issues: [] },
          { key: "recently_closed", issues: [] },
        ],
      }));
    }
    if (pathname === `/api/projects/${PROJECT_ID}/issues/42`) {
      return Promise.resolve(makeTrackedInternalResponse(ISSUE_ERROR_ID, "issues.get", "issue fetch crashed"));
    }
    if (pathname === "/api/board/recent-errors") {
      return Promise.resolve(jsonResponse({ items: [issueEntry] }));
    }
    if (pathname === "/api/questions") {
      return Promise.resolve(jsonResponse({ serverTime: NOW_ISO, totalCount: 0, questions: [], groups: [] }));
    }
    return baseFetch(input, init);
  });

  await openBoardPage((el) => fireEvent.click(el), "issues");
  const projectCard = await screen.findByTestId(`issues-project-${PROJECT_ID}`);
  const expandBtn = projectCard.querySelector('[aria-expanded="false"]');
  if (expandBtn instanceof HTMLElement) fireEvent.click(expandBtn);
  fireEvent.click(await screen.findByRole("button", { name: /#42/u }));

  const detailView = await screen.findByTestId("issue-detail-view");
  const jumpBtn = await within(detailView).findByRole("button", { name: /出错记录/u });
  fireEvent.click(jumpBtn);

  await waitFor(() => {
    expect(screen.queryByTestId("issue-detail-view")).toBeNull();
  });
  const recentPage = await screen.findByTestId("recent-errors-page");
  const highlighted = await within(recentPage).findByTestId(`recent-error-row-${ISSUE_ERROR_ID}`);
  expect(highlighted.getAttribute("data-highlighted")).toBe("true");

  expect(screen.queryByTestId("mobile-drawer-trigger")).toBeNull();
  fireEvent.click(within(screen.getByTestId("sidebar-bottom-entries")).getByTestId("conversations-open-button"));
  expect(await screen.findByTestId("project-list")).toBeTruthy();
  expect(screen.queryByTestId("recent-errors-page")).toBeNull();
});

it("refetches recent errors and updates highlight and badge when jumping with a new errorId while recent errors page is already open", async () => {
  const baseFetch = createFakeSeg3Fetch(
    { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
    new QueueStream<ConversationEvent>(),
  );
  const firstEntry = makeRecentEntry(FIRST_ERROR_ID, "conversations.get", "first error");
  const secondEntry = makeRecentEntry(SECOND_ERROR_ID, "agents.markRead", "second error");
  let entries: readonly RecentErrorEntry[] = [firstEntry];

  mountBoard(1280, (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = decodeURIComponent(new URL(req.url).pathname);
    if (pathname === "/api/board/recent-errors") {
      return Promise.resolve(jsonResponse({ items: entries }));
    }
    if (req.method === "POST" && /\/agents\/[^/]+\/read$/u.test(pathname)) {
      entries = [secondEntry, firstEntry];
      return Promise.resolve(makeTrackedInternalResponse(SECOND_ERROR_ID, "agents.markRead", "second error"));
    }
    if (pathname === "/api/questions") {
      return Promise.resolve(jsonResponse({ serverTime: NOW_ISO, totalCount: 0, questions: [], groups: [] }));
    }
    return baseFetch(input, init);
  });

  const user = userEvent.setup();
  await screen.findByTestId("sidebar-project-list");
  await user.click(await screen.findByTestId("recent-errors-open-button"));
  const recentPage = await screen.findByTestId("recent-errors-page");
  expect(await within(recentPage).findByTestId(`recent-error-row-${FIRST_ERROR_ID}`)).toBeTruthy();

  const sidebar = document.querySelector("aside.board-sidebar");
  if (!(sidebar instanceof HTMLElement)) throw new Error("missing desktop sidebar");
  const projectRow = await within(sidebar).findByTestId(`project-row-${PROJECT_ID}`);
  const toggle = projectRow.querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  const markReadBtn = await within(sidebar).findByRole("button", { name: /标为已查看/u });
  await user.click(markReadBtn);

  const banner = await screen.findByTestId("error-banner");
  expect(banner.textContent).toContain(SECOND_ERROR_ID);
  const shortcut = within(banner).getByRole("button", { name: /出错记录/u });
  await user.click(shortcut);

  const newRow = await within(recentPage).findByTestId(`recent-error-row-${SECOND_ERROR_ID}`);
  expect(newRow.getAttribute("data-highlighted")).toBe("true");
  expect(within(sidebar).getByTestId("recent-errors-badge").textContent.trim()).toBe("2");
});
