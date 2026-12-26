// @vitest-environment happy-dom
import type { ConversationEvent, Segment3BoardEvent } from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createFakeSeg3Fetch, createMemoryStorage, makeSeg3BoardSnapshot } from "../conversation/board-conversation-test-fixture.ts";
import { setViewportWidth } from "./sidebar-issues-test-fixture.tsx";

// 整个看板挂起来看：每种页有没有底栏、有没有三条杠，从每一页去每一页，亮哪个（标准 2、3、4、5、7、8）。
// 接口约定写在 apps/board/src/agents/shell/SidebarBottomEntries.layout.test.tsx 开头。
// 高度、挡不挡、键盘弹起、右滑和后退要真浏览器，在 apps/server/src/testing/board-bottom-bar.e2e.test.ts。

const PHONE = 390;
const DESKTOP = 1280;
const NOW_ISO = "2026-12-07T10:10:00.000Z";
const PROJECT_ID = "repo:1111111111111111";
const ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const ISSUE = {
  number: 42, title: "Sample issue", url: `${["https", "://"].join("")}github.com/example-org/example-repo/issues/42`,
  labels: [], updatedAt: NOW_ISO, closedAt: null, pullRequests: [], workGroups: [],
};
const BODIES: Readonly<Record<string, unknown>> = {
  "/api/questions": { serverTime: NOW_ISO, totalCount: 0, questions: [], groups: [] },
  "/api/ci": { projects: [] },
  "/api/devices": { serverTime: NOW_ISO, currentDeviceId: null, devices: [] },
  "/api/quota": { providers: [], fetchedAt: NOW_ISO, cacheTtlSeconds: 180, nextManualRefreshAt: null },
  "/api/board/recent-errors": { items: [] },
  [`/api/projects/${PROJECT_ID}/issues/42`]: { ...ISSUE, body: "Sample body", comments: [] },
  [`/api/projects/${PROJECT_ID}/issues`]: {
    projectId: PROJECT_ID, truncated: false,
    groups: ["waiting_on_owner", "in_progress", "pr_open", "not_started", "recently_closed"].map((key) => ({ key, issues: key === "in_progress" ? [ISSUE] : [] })),
  },
};

afterEach(() => {
  cleanup();
  for (const key of ["orca-board.expanded-projects", "orca-board.locale"]) globalThis.localStorage.removeItem(key);
  globalThis.sessionStorage.clear();
  setViewportWidth(1024);
});

function mountBoard(width: number): { readonly user: UserEvent; readonly push: (event: Segment3BoardEvent) => void } {
  setViewportWidth(width);
  const events = new QueueStream<Segment3BoardEvent>();
  const conversation = new QueueStream<ConversationEvent>();
  const base = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, conversation);
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const apiBundle = createBoardApiClient({
    baseUrl: ORIGIN, getToken: () => credentialStore.read(),
    fetch: (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = BODIES[decodeURIComponent(new URL(request.url).pathname)];
      return body === undefined ? base(request)
        : Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
    },
  });
  render(
    <BoardApp
      apiBundle={apiBundle} credentialStore={credentialStore} initialLocale="zh-CN" onReload={vi.fn()} now={() => Date.parse(NOW_ISO)}
      eventStreamAdapter={{ subscribeEvents: (...args) => Promise.resolve(events.toIterable(args[1].signal)) }}
      conversationStreamAdapter={{ subscribeConversation: (...args) => Promise.resolve(conversation.toIterable(args[1].signal)) }}
      terminalScreenStreamAdapter={{ watchScreen: (...args) => Promise.resolve(new QueueStream<never>().toIterable(args[1].signal)) }}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  return { user: userEvent.setup(), push: (event) => { events.push(event); } };
}

const inDrawer = (el: Element): boolean => el.closest('[data-testid="mobile-drawer-content"]') !== null;
const shown = (testId: string): readonly HTMLElement[] =>
  screen.queryAllByTestId(testId).filter((el) => el.closest("[hidden]") === null && !inDrawer(el));

/** 页面里（不在抽屉里）看得见的底栏；不是正好一条就报错。 */
function pageBar(): HTMLElement {
  const bars = shown("sidebar-bottom-entries");
  const [bar] = bars;
  if (bar === undefined || bars.length !== 1) throw new Error(`expected one bottom bar on the page, got ${String(bars.length)}`);
  return bar;
}

const buttonLabel = (el: HTMLElement): string => el.querySelector("span")?.textContent.trim() ?? el.textContent.trim();
const barTexts = (bar: HTMLElement): readonly string[] => within(bar).getAllByRole("button").map(buttonLabel);
const litTexts = (bar: HTMLElement): readonly string[] => within(bar).getAllByRole("button")
  .filter((el) => el.getAttribute("aria-pressed") === "true").map(buttonLabel);

type PageName = "conversations" | "issues" | "issue detail" | "ci" | "quota" | "devices" | "recent errors";
const PAGE_MARKS: Readonly<Record<PageName, string>> = {
  conversations: "project-list", issues: "sidebar-issues-page", "issue detail": "issue-detail-view", ci: "sidebar-ci-page",
  quota: "quota-page", devices: "devices-view", "recent errors": "recent-errors-page",
};
const LIT_ON_PHONE: Readonly<Record<PageName, readonly string[]>> = {
  conversations: ["对话"], issues: ["工单"], "issue detail": ["工单"], ci: ["更多"], quota: ["更多"], devices: ["更多"], "recent errors": [],
};
const PHONE_PAGES = ["conversations", "issues", "issue detail", "ci", "quota", "devices", "recent errors"] as const satisfies readonly PageName[];
const DESTINATIONS = ["issues", "ci", "quota", "devices", "conversations"] as const;

/** 从底栏去某一页（在「更多」里的先点开），等那一页出来、别的页都不在。 */
async function goTo(user: UserEvent, page: (typeof DESTINATIONS)[number]): Promise<void> {
  const bar = within(pageBar());
  if (page === "conversations" || page === "issues") {
    await user.click(bar.getByTestId(`${page}-open-button`));
  } else {
    await user.click(bar.getByTestId("more-open-button"));
    await user.click(within(await screen.findByTestId("more-menu-popup")).getByTestId(`${page}-open-button`));
  }
  await expectOnPage(page);
}

async function expectOnPage(page: PageName): Promise<void> {
  await waitFor(() => {
    const seen = PHONE_PAGES.filter((name) => shown(PAGE_MARKS[name]).length > 0);
    expect(seen).toEqual([page]);
  });
}

async function expectFocusOnMore(when: string): Promise<void> {
  await waitFor(() => {
    expect(document.activeElement, `${when}，焦点在页面的「更多」上`).toBe(within(pageBar()).getByTestId("more-open-button"));
  });
}

async function openPhonePage(user: UserEvent, page: PageName): Promise<void> {
  await screen.findByTestId("project-list");
  if (page === "recent errors") {
    await user.click(await screen.findByTestId("recent-errors-open-button"));
  } else if (page === "issue detail") {
    await goTo(user, "issues");
    const card = await screen.findByTestId(`issues-project-${PROJECT_ID}`);
    const collapsed = card.querySelector('[aria-expanded="false"]');
    if (collapsed instanceof HTMLElement) await user.click(collapsed);
    await user.click(await screen.findByRole("button", { name: /#42/u }));
  } else if (page !== "conversations") {
    await goTo(user, page);
  }
  await expectOnPage(page);
}

async function openRow(user: UserEvent, kind: "agent" | "terminal"): Promise<void> {
  const list = await screen.findByTestId("project-list");
  const collapsed = within(list).getByTestId(`project-row-${PROJECT_ID}`).querySelector('[aria-expanded="false"]');
  if (collapsed instanceof HTMLElement) await user.click(collapsed);
  if (kind === "agent") {
    await user.click(await within(list).findByTestId("agent-open-m1:t1"));
    await screen.findByTestId("conversation-view");
    return;
  }
  const group = within(list).getByTestId(`plain-terminals-toggle-${PROJECT_ID}`);
  if (group.getAttribute("aria-expanded") !== "true") await user.click(group);
  const row = within(list).getByTestId("plain-terminal-row-m1:t9").querySelector("button.plain-terminal-row");
  if (!(row instanceof HTMLElement)) throw new Error("no open button on the plain terminal row");
  await user.click(row);
  await screen.findByTestId("plain-terminal-header-meta");
}

it.each(PHONE_PAGES)("标准 2、3、7 手机：%s 页有一条底栏「对话、总览、工单、更多」，亮的那个对，没有三条杠，也看不到编排", async (page) => {
  const { user, push } = mountBoard(PHONE);
  push(makeSeg3BoardSnapshot());
  await openPhonePage(user, page);

  expect(barTexts(pageBar())).toEqual(["对话", "总览", "工单", "更多"]);
  expect(litTexts(pageBar())).toEqual(LIT_ON_PHONE[page]);
  expect(shown("mobile-drawer-trigger"), "没有三条杠").toEqual([]);
  await user.click(within(pageBar()).getByTestId("more-open-button"));
  const rows = within(await screen.findByTestId("more-menu-popup")).getAllByRole("menuitem");
  expect(rows.map((el) => el.dataset["testid"])).toEqual(["ci-open-button", "quota-open-button", "devices-open-button", "locale-toggle"]);
});

it("标准 2 手机：对话列表还在读取、一个 AI 都没有时，底栏也在，亮着「对话」", async () => {
  const { push } = mountBoard(PHONE);
  await screen.findByTestId("board-loading");
  expect([barTexts(pageBar()), litTexts(pageBar())]).toEqual([["对话", "总览", "工单", "更多"], ["对话"]]);
  push({ kind: "snapshot", seq: 1, serverTime: NOW_ISO, reason: "initial", projects: [] });
  await screen.findByTestId("board-empty");
  expect([barTexts(pageBar()), litTexts(pageBar())]).toEqual([["对话", "总览", "工单", "更多"], ["对话"]]);
});

it.each(PHONE_PAGES)("标准 3 手机：从 %s 页能到工单、CI、额度、设备，也能回对话列表；每到一页，亮的都对", async (page) => {
  for (const destination of DESTINATIONS) {
    const { user, push } = mountBoard(PHONE);
    push(makeSeg3BoardSnapshot());
    await openPhonePage(user, page);
    await goTo(user, destination);
    expect(litTexts(pageBar()), `从 ${page} 到 ${destination}`).toEqual(LIT_ON_PHONE[destination]);
    cleanup();
    globalThis.sessionStorage.clear();
  }
});

it.each(["agent", "terminal"] as const)("标准 2、3、8 手机：%s 的页没有底栏、有三条杠；拉出来的列表底下是同一条，从那里去别的页以后点「对话」回的是满屏列表", async (kind) => {
  const { user, push } = mountBoard(PHONE);
  push(makeSeg3BoardSnapshot());
  await openRow(user, kind);
  expect(screen.queryAllByTestId("sidebar-bottom-entries")).toEqual([]);
  expect(shown("mobile-drawer-trigger")).toHaveLength(1);

  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  const drawer = within(await screen.findByTestId("mobile-drawer-content"));
  const drawerBar = drawer.getByTestId("sidebar-bottom-entries");
  expect([barTexts(drawerBar), litTexts(drawerBar)]).toEqual([["对话", "总览", "工单", "更多"], ["对话"]]);
  await user.click(within(drawerBar).getByTestId("more-open-button"));
  await user.click(within(await screen.findByTestId("more-menu-popup")).getByTestId("ci-open-button"));
  await waitFor(() => { expect(screen.queryByTestId("mobile-drawer-content"), "选完抽屉也关").toBeNull(); });
  await expectOnPage("ci");
  await expectFocusOnMore("从抽屉选了 CI 以后");

  await goTo(user, "conversations");
  expect(screen.queryByTestId("conversation-view")).toBeNull();
  expect(screen.queryByTestId("plain-terminal-header-meta")).toBeNull();
});

it.each(["conversations", "issues"] as const)("标准 3 手机：在对话页拉出列表，点 %s 关掉抽屉、去满屏的那一页", async (page) => {
  const { user, push } = mountBoard(PHONE);
  push(makeSeg3BoardSnapshot());
  await openRow(user, "agent");
  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  await user.click(within(await screen.findByTestId("mobile-drawer-content")).getByTestId(`${page}-open-button`));
  await waitFor(() => { expect(screen.queryByTestId("mobile-drawer-content")).toBeNull(); });
  await expectOnPage(page);
  expect(screen.queryByTestId("conversation-view")).toBeNull();
});

it.each(["conversation-menu-terminal", "conversation-menu-sessions"])("标准 2、8 手机：从对话「⋯」点进去的子页（%s）没有底栏、没有三条杠，左上角是返回", async (entry) => {
  const { user, push } = mountBoard(PHONE);
  push(makeSeg3BoardSnapshot());
  await openRow(user, "agent");
  await user.click(screen.getByTestId("conversation-menu-trigger"));
  await user.click(await screen.findByTestId(entry));
  await screen.findByTestId("conversation-subpage-back");
  expect(screen.queryAllByTestId("sidebar-bottom-entries")).toEqual([]);
  expect(shown("mobile-drawer-trigger")).toEqual([]);
});

it("标准 4 手机：从「更多」选了一页，换到新的一页以后，焦点在那一页的「更多」上", async () => {
  const { user, push } = mountBoard(PHONE);
  push(makeSeg3BoardSnapshot());
  await screen.findByTestId("project-list");
  for (const page of ["ci", "devices", "quota"] as const) {
    await goTo(user, page);
    await expectFocusOnMore(`到 ${page} 以后`);
    expect(litTexts(pageBar()), `到 ${page} 以后亮着「更多」`).toEqual(["更多"]);
  }
});

it("标准 5 手机：在「更多」里切换语言，底栏、页面和「更多」里的字马上都换，还在原来那一页", async () => {
  const { user, push } = mountBoard(PHONE);
  push(makeSeg3BoardSnapshot());
  await openPhonePage(user, "devices");
  await user.click(within(pageBar()).getByTestId("more-open-button"));
  await user.click(within(await screen.findByTestId("more-menu-popup")).getByTestId("locale-toggle"));
  await waitFor(() => { expect(screen.queryByTestId("more-menu-popup")).toBeNull(); });
  expect(barTexts(pageBar())).toEqual(["Conversations", "Work", "Issues", "More"]);
  expect(document.documentElement.lang).toBe("en");
  expect(globalThis.localStorage.getItem("orca-board.locale")).toBe("en");
  await expectOnPage("devices");
});

it("标准 2、3、7 电脑：只有左栏底下一条「总览、工单、更多」，右边页面里没有；每一页亮的都对，看对话时都不亮", async () => {
  const { user, push } = mountBoard(DESKTOP);
  push(makeSeg3BoardSnapshot());
  await screen.findByTestId("sidebar-project-list");
  const state = (): readonly (readonly string[])[] => {
    expect(pageBar().closest("aside.board-sidebar"), "底栏在左栏里").not.toBeNull();
    return [barTexts(pageBar()), litTexts(pageBar())];
  };
  expect(state()).toEqual([["总览", "工单", "更多"], []]);
  for (const page of ["issues", "ci", "quota", "devices"] as const) {
    const bar = within(pageBar());
    if (page !== "issues") await user.click(bar.getByTestId("more-open-button"));
    await user.click(await screen.findByTestId(`${page}-open-button`));
    await waitFor(() => { expect(shown(PAGE_MARKS[page])).toHaveLength(1); });
    expect(state(), page).toEqual([["总览", "工单", "更多"], [page === "issues" ? "工单" : "更多"]]);
  }
  expect(shown("mobile-drawer-trigger")).toEqual([]);
});

it("标准 2、7 电脑：还没拿到列表就先开了设备页，底栏也是电脑的「总览、工单、更多」", async () => {
  const { user } = mountBoard(DESKTOP);
  await screen.findByTestId("board-loading");
  await user.click(within(pageBar()).getByTestId("more-open-button"));
  await user.click(await screen.findByTestId("devices-open-button"));
  await screen.findByTestId("devices-view");
  expect([barTexts(pageBar()), litTexts(pageBar())]).toEqual([["总览", "工单", "更多"], ["更多"]]);
});
