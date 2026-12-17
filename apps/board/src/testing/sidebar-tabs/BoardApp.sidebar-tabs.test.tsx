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

// #457 验收标准 7（按 #532 第 1 条、#546 第 1 条更新，组件测试，宽屏 1280px）：宽屏打开一个 AI 的对话后，左栏 `aside.board-sidebar` 顶上有一排标签
// （role=tablist），里面有「对话」「工单」「CI」三个 role=tab，默认「对话」aria-selected=true、其余为 false；中文、英文界面的文字分别是两份词典里
// 同一个键的值。真浏览器里的位置和可见性见 apps/server/src/board-project-rows.e2e.test.ts。

const OPEN_AGENT = "m1:t2";
const FOCUSABLE = 'button, a[href], input, select, textarea, [tabindex], [role="tab"], [role="button"]';

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 800 }]);
}

function renderWideBoard(locale: Locale): void {
  setViewportWidth(1280);
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(),
    fetch: createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream),
  });
  const eventAdapter: EventStreamAdapter = { subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) };
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={eventAdapter} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale={locale} onReload={vi.fn()}
      now={() => Date.parse("2026-12-07T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSeg3BoardSnapshot());
}

interface TabStrip {
  readonly tabLists: number;
  readonly tabs: number;
  readonly selected: readonly (string | null)[];
  readonly disabled: boolean;
  readonly otherFocusables: number;
  readonly onlyTabTexts: boolean;
  readonly beforeProjects: boolean;
  readonly texts: readonly string[];
}

function readTabStrip(sidebar: Element): TabStrip {
  const lists = Array.from(sidebar.querySelectorAll('[role="tablist"]'));
  const list = lists[0];
  const tabs = list === undefined ? [] : Array.from(list.querySelectorAll('[role="tab"]'));
  const texts = tabs.map((el) => el.textContent.trim());
  const others = list === undefined ? [] : Array.from(list.querySelectorAll(FOCUSABLE)).filter((el) => !tabs.some((tab) => tab.contains(el)));
  const projects = Array.from(sidebar.querySelectorAll('[data-testid^="project-section-"], [data-testid^="project-row-"]'));
  return {
    tabLists: lists.length,
    tabs: tabs.length,
    selected: tabs.map((el) => el.getAttribute("aria-selected")),
    disabled: tabs.some((el) => el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true"),
    otherFocusables: others.length,
    onlyTabTexts: list !== undefined && list.textContent.trim() === texts.join(""),
    beforeProjects: list !== undefined && projects.length > 0
      && projects.every((el) => (list.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0),
    texts,
  };
}

async function openConversationAndReadTabs(locale: Locale): Promise<TabStrip> {
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  const user = userEvent.setup();
  renderWideBoard(locale);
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
  const strip = readTabStrip(sidebar);
  cleanup();
  return strip;
}

function keysWithValue(messages: Readonly<Record<string, unknown>>, text: string): string[] {
  return Object.entries(messages).filter(([, value]) => value === text).map(([key]) => key);
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  setViewportWidth(1024);
});

it("#457 标准 7 标签排（按 #532、#546 第 1 条更新）：左栏顶上一排标签有「对话」「工单」「CI」（英文界面是对应的英文词），默认选中「对话」，文字来自两份词典的同一个键", async () => {
  const zh = await openConversationAndReadTabs("zh-CN");
  const en = await openConversationAndReadTabs("en");
  const shape = { tabLists: 1, tabs: 3, selected: ["true", "false", "false"], disabled: false, otherFocusables: 0, onlyTabTexts: true, beforeProjects: true };
  expect({ ...zh, texts: undefined }, "中文界面：一个 tablist、三个 tab，默认选中第一个、没禁用、没有别的能点的东西，排在项目前面").toEqual({ ...shape, texts: undefined });
  expect({ ...en, texts: undefined }, "英文界面：同上").toEqual({ ...shape, texts: undefined });
  expect(zh.texts, "中文界面的标签叫「对话」「工单」「CI」").toEqual(["对话", "工单", "CI"]);
  for (const enText of en.texts) {
    expect(enText, "英文界面的标签是英文词，不是中文").toMatch(/^[A-Za-z][A-Za-z -]*$/u);
  }

  for (let i = 0; i < zh.texts.length; i += 1) {
    const zhText = zh.texts[i] ?? "";
    const enText = en.texts[i] ?? "";
    const zhKeys = keysWithValue(zhCnMessages, zhText);
    const enKeys = new Set(keysWithValue(enMessages, enText));
    expect(zhKeys.filter((key) => enKeys.has(key)), `中文词典里值为「${zhText}」、英文词典里同一个键的值为「${enText}」的键至少有一个`).not.toEqual([]);
  }
});
