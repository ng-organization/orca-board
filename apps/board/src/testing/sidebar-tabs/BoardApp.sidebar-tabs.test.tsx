// @vitest-environment happy-dom
import type { ConversationEvent, Segment3BoardEvent } from "@orca-board/contract";
import { enMessages, zhCnMessages, type Locale } from "@orca-board/i18n";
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
import { backToBoardList, moreMenuTexts, openBoardPage, openMoreMenu } from "./open-board-page-test-fixture.ts";
import { labelOf } from "./sidebar-issues-test-fixture.tsx";

// #457 标准 7（按 #648 U11 / #771 更新，组件测试，宽屏 1280px）：左栏顶部不再有 role=tablist / role=tab，顶部标题为「对话」/「Conversations」，
// 底部单行入口为「总览」「工单」「更多」（英文为「Work」「Issues」「More」），排在项目列表后面；CI、额度、设备、切换界面语言在「更多」里。文字均来自共享词典键。

const OPEN_AGENT = "m1:t2";
const BASE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const NOW_ISO = "2026-12-07T10:10:00.000Z";

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 800 }]);
}

function createSubpageSupportingFetch(convStream: QueueStream<ConversationEvent>): typeof globalThis.fetch {
  const baseFetch = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream);
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = decodeURIComponent(new URL(req.url).pathname);
    const headers = { "content-type": "application/json" };
    if (req.method === "GET" && pathname === "/api/ci") {
      return Promise.resolve(new Response(JSON.stringify({ serverTime: NOW_ISO, projects: [] }), { status: 200, headers }));
    }
    if (req.method === "GET" && pathname === "/api/devices") {
      return Promise.resolve(new Response(JSON.stringify({ serverTime: NOW_ISO, currentDeviceId: null, devices: [] }), { status: 200, headers }));
    }
    return baseFetch(req);
  };
}

function mountBoardForViewport(width: number, locale: Locale) {
  setViewportWidth(width);
  const user = userEvent.setup();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const apiBundle = createBoardApiClient({
    baseUrl: BASE_ORIGIN, getToken: () => credentialStore.read(),
    fetch: createSubpageSupportingFetch(convStream),
  });
  const eventAdapter: EventStreamAdapter = { subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) };
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  const view = render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={eventAdapter} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale={locale} onReload={vi.fn()}
      now={() => Date.parse(NOW_ISO)}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  return { user, view, boardStream };
}

interface SidebarChrome {
  readonly tabLists: number;
  readonly tabs: number;
  readonly headerTitle: string;
  readonly bottomBars: number;
  readonly entryCount: number;
  readonly pressed: readonly (string | null)[];
  readonly disabled: boolean;
  readonly afterProjects: boolean;
  readonly texts: readonly string[];
}

interface OpenedSidebar extends SidebarChrome {
  readonly moreTexts: readonly string[];
}

function readSidebarChrome(sidebar: Element): SidebarChrome {
  const tabLists = sidebar.querySelectorAll('[role="tablist"]').length;
  const tabs = sidebar.querySelectorAll('[role="tab"]').length;
  const headerTitle = sidebar.querySelector('[data-testid="sidebar-header"] > span')?.textContent.trim() ?? "";
  const bars = Array.from(sidebar.querySelectorAll('[data-testid="sidebar-bottom-entries"]'));
  const bar = bars[0];
  const buttons = bar === undefined ? [] : Array.from(bar.querySelectorAll("button"));
  const projects = Array.from(sidebar.querySelectorAll('[data-testid^="project-section-"], [data-testid^="project-row-"]'));
  return {
    tabLists,
    tabs,
    headerTitle,
    bottomBars: bars.length,
    entryCount: buttons.length,
    pressed: buttons.map((el) => el.getAttribute("aria-pressed")),
    disabled: buttons.some((el) => el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true"),
    afterProjects: bar !== undefined && projects.length > 0
      && projects.every((el) => (el.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0),
    texts: buttons.map(labelOf),
  };
}

async function openConversationAndReadSidebar(locale: Locale): Promise<OpenedSidebar> {
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  const { user, boardStream } = mountBoardForViewport(1280, locale);
  boardStream.push(makeSeg3BoardSnapshot());
  const list = await screen.findByTestId("sidebar-project-list");
  const projectRow = await within(list).findByTestId("project-row-repo:1111111111111111");
  const toggle = projectRow.querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await user.click(await within(list).findByTestId(`agent-open-${OPEN_AGENT}`));
  const sidebar = await waitFor(() => {
    const found = document.querySelector("aside.board-sidebar");
    if (found === null) throw new Error("no left column yet");
    expect(found.querySelector(`[role="treeitem"][data-terminal-id="${OPEN_AGENT}"][aria-selected="true"]`), "打开的 AI 在左栏是选中的").not.toBeNull();
    return found;
  });
  const chrome = readSidebarChrome(sidebar);
  const moreTexts = moreMenuTexts(await openMoreMenu((el) => user.click(el)));
  cleanup();
  return { ...chrome, moreTexts };
}

function keysWithValue(messages: Readonly<Record<string, unknown>>, text: string): string[] {
  return Object.entries(messages).filter(([, value]) => value === text).map(([key]) => key);
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  setViewportWidth(1024);
});

it("#457 标准 7（按 #648 U11 / #771 更新）：左栏彻底移除 role=tablist，顶部显示对话标题，底部一排「总览、工单、更多」排在项目列表下方，CI、额度、设备、语言切换在「更多」里，文字来自两份词典的同一个键", async () => {
  const zh = await openConversationAndReadSidebar("zh-CN");
  const en = await openConversationAndReadSidebar("en");
  const shape = {
    tabLists: 0,
    tabs: 0,
    bottomBars: 1,
    entryCount: 3,
    pressed: ["false", "false", "false"],
    disabled: false,
    afterProjects: true,
  };
  expect({ ...zh, headerTitle: undefined, texts: undefined, moreTexts: undefined }).toEqual(shape);
  expect({ ...en, headerTitle: undefined, texts: undefined, moreTexts: undefined }).toEqual(shape);
  expect(zh.headerTitle).toBe("对话");
  expect(en.headerTitle).toBe("Conversations");
  expect([zh.texts, zh.moreTexts]).toEqual([["总览", "工单", "更多"], ["CI", "额度", "设备", "切换界面语言", "中/EN"]]);
  expect([en.texts, en.moreTexts]).toEqual([["Work", "Issues", "More"], ["CI", "Quota", "Devices", "Switch display language", "EN/ZH"]]);

  const pairs: readonly [string, string][] = [
    [zh.headerTitle, en.headerTitle],
    ...zh.texts.map((zhText, idx): [string, string] => [zhText, en.texts[idx] ?? ""]),
    ...zh.moreTexts.map((zhText, idx): [string, string] => [zhText, en.moreTexts[idx] ?? ""]),
  ];
  for (const [zhText, enText] of pairs) {
    const zhKeys = keysWithValue(zhCnMessages, zhText);
    const enKeys = new Set(keysWithValue(enMessages, enText));
    expect(zhKeys.filter((key) => enKeys.has(key)), `中文词典里值为「${zhText}」、英文词典里同一个键的值为「${enText}」的键至少有一个`).not.toEqual([]);
  }
});

it("手机窄屏（390px）在加载态、空态与列表态底栏都是「对话、总览、工单、更多」，「更多」里都有 CI、额度、设备、语言切换", async () => {
  const { user, boardStream } = mountBoardForViewport(390, "zh-CN");
  const expectNarrowEntries = async (): Promise<void> => {
    expect(document.querySelector(".board-narrow-home"), "还是满屏列表").not.toBeNull();
    const nav = screen.getByTestId("sidebar-bottom-entries");
    expect(within(nav).getAllByRole("button").map(labelOf)).toEqual(["对话", "总览", "工单", "更多"]);
    expect(moreMenuTexts(await openMoreMenu((el) => user.click(el)))).toEqual(["CI", "额度", "设备", "切换界面语言", "中/EN"]);
    await user.keyboard("{Escape}");
    await waitFor(() => { expect(screen.queryByTestId("more-menu-popup")).toBeNull(); });
  };

  await screen.findByTestId("board-loading");
  await expectNarrowEntries();

  boardStream.push({ kind: "snapshot", seq: 1, serverTime: NOW_ISO, reason: "initial", projects: [] });
  await screen.findByTestId("board-empty");
  await expectNarrowEntries();

  boardStream.push({ ...makeSeg3BoardSnapshot(), seq: 2 });
  await screen.findByTestId("project-list");
  await expectNarrowEntries();
});

/** 手指往右滑，拉出对话列表。 */
function swipeRight(target: HTMLElement): void {
  const touchAt = (clientX: number): Touch => new Touch({ identifier: 1, target, clientX, clientY: 300 });
  fireEvent.touchStart(target, { touches: [touchAt(40)], changedTouches: [touchAt(40)] });
  for (const x of [80, 140, 200]) fireEvent.touchMove(target, { touches: [touchAt(x)], changedTouches: [touchAt(x)] });
  fireEvent.touchEnd(target, { touches: [], changedTouches: [touchAt(200)] });
}

it("手机窄屏（390px）首帧快照未到达时点工单、CI 或设备后往右滑可唤出抽屉（显示加载态而非空态），从抽屉能切去别的页，点「对话」返回", async () => {
  const { user, view } = mountBoardForViewport(390, "zh-CN");
  const shell = view.container.querySelector(".board-shell");
  await screen.findByTestId("board-loading");
  expect(shell?.classList.contains("board-shell--detail-open")).toBe(false);

  await openBoardPage((el) => user.click(el), "issues");
  await screen.findByTestId("sidebar-issues-page");
  expect(shell?.classList.contains("board-shell--detail-open")).toBe(true);

  expect(screen.queryByTestId("mobile-drawer-trigger")).toBeNull();
  swipeRight(screen.getByTestId("sidebar-issues-page"));
  const drawerInIssues = await screen.findByTestId("mobile-drawer-content");
  expect(within(drawerInIssues).getByTestId("board-loading")).toBeTruthy();
  expect(within(drawerInIssues).queryByTestId("board-empty")).toBeNull();

  await openBoardPage((el) => user.click(el), "ci");
  await screen.findByTestId("sidebar-ci-page");
  await waitFor(() => { expect(screen.queryByTestId("mobile-drawer-content")).toBeNull(); });

  swipeRight(screen.getByTestId("sidebar-ci-page"));
  const drawerInCi = await screen.findByTestId("mobile-drawer-content");
  expect(within(drawerInCi).getByTestId("board-loading")).toBeTruthy();
  expect(within(drawerInCi).queryByTestId("board-empty")).toBeNull();

  await openBoardPage((el) => user.click(el), "devices");
  await screen.findByTestId("devices-view");
  expect(screen.queryByTestId("devices-back-button")).toBeNull();
  swipeRight(screen.getByTestId("devices-view"));
  const drawerInDevices = await screen.findByTestId("mobile-drawer-content");
  expect(within(drawerInDevices).getByTestId("board-loading")).toBeTruthy();
  await backToBoardList((el) => user.click(el));
  await screen.findByTestId("board-loading");
  expect(shell?.classList.contains("board-shell--detail-open")).toBe(false);
});
