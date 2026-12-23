// @vitest-environment happy-dom
import type { ConversationEvent, Segment3BoardEvent } from "@orca-board/contract";
import { enMessages, zhCnMessages, type Locale } from "@orca-board/i18n";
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
  makeSeg3BoardSnapshot,
} from "../conversation/board-conversation-test-fixture.ts";
import { backToBoardList, openBoardPage } from "../board-shell/open-board-page-test-fixture.ts";

// #457 标准 7（按 #648 U11 / #771 更新，组件测试，宽屏 1280px）：左栏顶部不再有 role=tablist / role=tab，顶部标题为「对话」/「Conversations」，
// 底部单行五个入口为「设备」「工单」「CI」「额度」「中/EN」（英文为「Devices」「Issues」「CI」「Quota」「EN/ZH」），排在项目列表后面，文字均来自共享词典键。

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
    pressed: buttons.slice(0, 4).map((el) => el.getAttribute("aria-pressed")),
    disabled: buttons.some((el) => el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true"),
    afterProjects: bar !== undefined && projects.length > 0
      && projects.every((el) => (el.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0),
    texts: buttons.map((el) => el.textContent.trim()),
  };
}

async function openConversationAndReadSidebar(locale: Locale): Promise<SidebarChrome> {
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
  cleanup();
  return chrome;
}

function keysWithValue(messages: Readonly<Record<string, unknown>>, text: string): string[] {
  return Object.entries(messages).filter(([, value]) => value === text).map(([key]) => key);
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  setViewportWidth(1024);
});

it("#457 标准 7（按 #648 U11 / #771 更新）：左栏彻底移除 role=tablist，顶部显示对话标题，底部一排五个入口（设备、工单、CI、额度、语言切换）排在项目列表下方，文字来自两份词典的同一个键", async () => {
  const zh = await openConversationAndReadSidebar("zh-CN");
  const en = await openConversationAndReadSidebar("en");
  const shape = {
    tabLists: 0,
    tabs: 0,
    bottomBars: 1,
    entryCount: 5,
    pressed: ["false", "false", "false", "false"],
    disabled: false,
    afterProjects: true,
  };
  expect({ ...zh, headerTitle: undefined, texts: undefined }).toEqual({ ...shape, headerTitle: undefined, texts: undefined });
  expect({ ...en, headerTitle: undefined, texts: undefined }).toEqual({ ...shape, headerTitle: undefined, texts: undefined });
  expect(zh.headerTitle).toBe("对话");
  expect(en.headerTitle).toBe("Conversations");
  expect(zh.texts).toEqual(["设备", "工单", "CI", "额度", "中/EN"]);
  expect(en.texts).toEqual(["Devices", "Issues", "CI", "Quota", "EN/ZH"]);

  const pairs: readonly [string, string][] = [
    [zh.headerTitle, en.headerTitle],
    ...zh.texts.map((zhText, idx): [string, string] => [zhText, en.texts[idx] ?? ""]),
  ];
  for (const [zhText, enText] of pairs) {
    const zhKeys = keysWithValue(zhCnMessages, zhText);
    const enKeys = new Set(keysWithValue(enMessages, enText));
    expect(zhKeys.filter((key) => enKeys.has(key)), `中文词典里值为「${zhText}」、英文词典里同一个键的值为「${enText}」的键至少有一个`).not.toEqual([]);
  }
});

it("手机窄屏（390px）NarrowListChrome 在加载态、空态与列表态均渲染完整底部 5 入口", async () => {
  const { boardStream } = mountBoardForViewport(390, "zh-CN");
  const expectFiveNarrowEntries = (): void => {
    const narrow = document.querySelector(".board-narrow-home");
    if (!(narrow instanceof HTMLElement)) throw new Error("missing .board-narrow-home");
    const nav = within(narrow).getByTestId("sidebar-bottom-entries");
    expect(["devices-open-button", "issues-open-button", "ci-open-button", "quota-open-button", "locale-toggle"].map((id) => within(nav).getByTestId(id).textContent.trim())).toEqual(["设备", "工单", "CI", "额度", "中/EN"]);
  };

  await screen.findByTestId("board-loading");
  expectFiveNarrowEntries();

  boardStream.push({ kind: "snapshot", seq: 1, serverTime: NOW_ISO, reason: "initial", projects: [] });
  await screen.findByTestId("board-empty");
  expectFiveNarrowEntries();

  boardStream.push({ ...makeSeg3BoardSnapshot(), seq: 2 });
  await screen.findByTestId("project-list");
  expectFiveNarrowEntries();
});

it("手机窄屏（390px）首帧快照未到达时点工单或 CI 可唤出抽屉（显示加载态而非空态）并能切去 CI 或设备页返回", async () => {
  const { user, view } = mountBoardForViewport(390, "zh-CN");
  const shell = view.container.querySelector(".board-shell");
  await screen.findByTestId("board-loading");
  expect(shell?.classList.contains("board-shell--detail-open")).toBe(false);

  await openBoardPage((el) => user.click(el), "issues");
  await screen.findByTestId("sidebar-issues-page");
  expect(shell?.classList.contains("board-shell--detail-open")).toBe(true);

  const issuesHamburger = screen.getByTestId("mobile-drawer-trigger");
  await user.click(issuesHamburger);
  const drawerInIssues = await screen.findByTestId("mobile-drawer-content");
  expect(within(drawerInIssues).getByTestId("board-loading")).toBeTruthy();
  expect(within(drawerInIssues).queryByTestId("board-empty")).toBeNull();

  await openBoardPage((el) => user.click(el), "ci");
  await screen.findByTestId("sidebar-ci-page");
  await waitFor(() => { expect(screen.queryByTestId("mobile-drawer-content")).toBeNull(); });

  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  const drawerInCi = await screen.findByTestId("mobile-drawer-content");
  expect(within(drawerInCi).getByTestId("board-loading")).toBeTruthy();
  expect(within(drawerInCi).queryByTestId("board-empty")).toBeNull();

  await openBoardPage((el) => user.click(el), "devices");
  await screen.findByTestId("devices-view");
  expect(screen.queryByTestId("devices-back-button")).toBeNull();
  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  const drawerInDevices = await screen.findByTestId("mobile-drawer-content");
  expect(within(drawerInDevices).getByTestId("board-loading")).toBeTruthy();
  await backToBoardList((el) => user.click(el));
  await screen.findByTestId("board-loading");
  expect(shell?.classList.contains("board-shell--detail-open")).toBe(false);
});
