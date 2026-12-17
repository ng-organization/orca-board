// #532 验收测试共用（组件测试，宽屏 1280px）：造看板快照、打开一个 AI 的对话让左栏出来、从外面读左栏标签和工单页上的项目筛选控件。
//
// 造的看板快照：
//   甲 alpha-remote（remote_repo）：AI m1:t1、m1:t2；
//   乙 beta-remote（remote_repo）：AI m1:t4；
//   丙 gamma-local（local）：AI m1:t5；
//   「其他」（other）：AI m1:t6。
// 只从外面看：标签用 role="tab"，页用 aria-controls 指向的 role="tabpanel"；对话列表是左栏里的
// `sidebar-project-list`；工单页是 `sidebar-issues-page`；项目行是 `project-row-<项目 id>`，展开开关是行本身
// 或行里唯一带 aria-expanded 的元素。筛选控件可以是原生 <select>、内嵌的 listbox / radiogroup，或点开才出选项的
// combobox，下面的读法都认。
import {
  OTHER_PROJECT_ID,
  Segment3BoardEventSchema,
  type ConversationEvent,
  type Segment3BoardEvent,
} from "@orca-board/contract";
import { enMessages, zhCnMessages, type Locale } from "@orca-board/i18n";
import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import { expect, vi } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createFakeSeg3Fetch, createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";

export const ALPHA_ID = "repo:aaaaaaaaaaaaaaaa";
export const BETA_ID = "repo:bbbbbbbbbbbbbbbb";
export const GAMMA_ID = "local:m1:cccccccccccccccc";
export const ALPHA = "alpha-remote";
export const BETA = "beta-remote";
export const GAMMA = "gamma-local";
export const OTHER_NAME = "Other";
export const OPEN_AGENT = "m1:t2";

export function agent(id: string, projectId: string, name: string): Record<string, unknown> {
  return {
    id, terminalId: id, machineCode: "m1", machineLabel: null, projectId, name,
    parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
    status: "idle", waitingKind: null, statusSince: "2026-12-07T10:05:00.000Z", activity: "Ready", turnSeq: 1,
  };
}

function makeSnapshot(): Segment3BoardEvent {
  return Segment3BoardEventSchema.parse({
    kind: "snapshot", seq: 1, serverTime: "2026-12-07T10:10:00.000Z", reason: "initial",
    projects: [
      {
        kind: "remote_repo", id: ALPHA_ID, machineCode: null, name: ALPHA,
        agents: [agent("m1:t1", ALPHA_ID, "alpha-one"), agent("m1:t2", ALPHA_ID, "alpha-two")], terminals: [],
      },
      { kind: "remote_repo", id: BETA_ID, machineCode: null, name: BETA, agents: [agent("m1:t4", BETA_ID, "beta-one")], terminals: [] },
      { kind: "local", id: GAMMA_ID, machineCode: "m1", name: GAMMA, agents: [agent("m1:t5", GAMMA_ID, "gamma-one")], terminals: [] },
      { kind: "other", id: OTHER_PROJECT_ID, machineCode: null, name: OTHER_NAME, agents: [agent("m1:t6", OTHER_PROJECT_ID, "other-one")], terminals: [] },
    ],
  });
}

export function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 800 }]);
}

export interface OpenBoard {
  readonly user: UserEvent;
  readonly sidebar: HTMLElement;
}

export interface OpenBoardOptions {
  /** 换掉默认的看板快照（要含 OPEN_AGENT）。 */
  readonly snapshot?: Segment3BoardEvent;
  /** 在默认假接口外面再包一层（如接管 ci.list）。 */
  readonly wrapFetch?: (base: typeof globalThis.fetch) => typeof globalThis.fetch;
}

/** 宽屏打开看板，先展开默认收起的甲项目卡（决定第 83 条），点开 alpha-two（OPEN_AGENT）的对话，等左栏选中该 AI。 */
export async function openBoardWithConversation(locale: Locale, options: OpenBoardOptions = {}): Promise<OpenBoard> {
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  setViewportWidth(1280);
  const user = userEvent.setup();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(),
    fetch: (options.wrapFetch ?? ((base) => base))(createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream)),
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
  const snap = options.snapshot ?? makeSnapshot();
  boardStream.push(snap);
  const ownerProject = snap.kind === "snapshot"
    ? snap.projects.find((p) => p.agents.some((a) => a.id === OPEN_AGENT))
    : undefined;
  const list = await screen.findByTestId("sidebar-project-list");
  if (ownerProject !== undefined) {
    const projectRow = await within(list).findByTestId(`project-row-${ownerProject.id}`);
    const toggle = projectRow.querySelector('[aria-expanded="false"]');
    if (toggle instanceof HTMLElement) await user.click(toggle);
  }
  await user.click(await within(list).findByTestId(`agent-open-${OPEN_AGENT}`));
  const sidebar = await waitFor(() => {
    const found = document.querySelector<HTMLElement>("aside.board-sidebar");
    if (found === null) throw new Error("no left column yet");
    expect(selectedTreeItem(found), "the opened AI is selected in the left column").toBe(OPEN_AGENT);
    return found;
  });
  return { user, sidebar };
}

export function selectedTreeItem(sidebar: HTMLElement): string | null {
  return sidebar.querySelector('[role="treeitem"][aria-selected="true"]')?.getAttribute("data-terminal-id") ?? null;
}

export function tabsOf(sidebar: HTMLElement): HTMLElement[] {
  return Array.from(sidebar.querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]'));
}

export function tabNamed(sidebar: HTMLElement, label: string): HTMLElement {
  const tab = tabsOf(sidebar).find((el) => el.textContent.trim() === label);
  if (tab === undefined) throw new Error(`no tab labelled "${label}" in the left column; tabs: ${tabsOf(sidebar).map((el) => el.textContent.trim()).join(" / ")}`);
  return tab;
}

export function panelOf(tab: HTMLElement): HTMLElement | null {
  const id = tab.getAttribute("aria-controls");
  if (id === null || id === "") return null;
  const panel = document.getElementById(id);
  return panel?.getAttribute("role") === "tabpanel" ? panel : null;
}

export function issuesPage(sidebar: HTMLElement): HTMLElement | null {
  return sidebar.querySelector<HTMLElement>('[data-testid="sidebar-issues-page"]');
}

export function conversationListShown(sidebar: HTMLElement): boolean {
  const list = sidebar.querySelector<HTMLElement>('[data-testid="sidebar-project-list"]');
  return list !== null && !list.hasAttribute("hidden") && list.closest("[hidden]") === null;
}

export function toggleOf(sidebar: HTMLElement, projectId: string): HTMLElement {
  const row = sidebar.querySelector<HTMLElement>(`[data-testid="project-row-${projectId}"]`);
  if (row === null) throw new Error(`no project row ${projectId} in the left column`);
  if (row.hasAttribute("aria-expanded")) return row;
  const inner = row.querySelectorAll<HTMLElement>("[aria-expanded]");
  const only = inner[0];
  if (inner.length !== 1 || only === undefined) throw new Error(`project row ${projectId} has ${String(inner.length)} [aria-expanded] children, not 1`);
  return only;
}

export function expandedOf(sidebar: HTMLElement, projectId: string): string | null {
  return toggleOf(sidebar, projectId).getAttribute("aria-expanded");
}

// ---- 项目筛选控件的读法 ----

type FilterControl =
  | { readonly kind: "select"; readonly el: HTMLSelectElement }
  | { readonly kind: "inline"; readonly options: HTMLElement[] }
  | { readonly kind: "popup"; readonly trigger: HTMLElement };

function findFilter(panel: HTMLElement): FilterControl {
  const select = panel.querySelector("select");
  if (select !== null) return { kind: "select", el: select };
  const inline = Array.from(panel.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"], [role="radiogroup"] [role="radio"]'));
  if (inline.length > 0) return { kind: "inline", options: inline };
  const trigger = panel.querySelector<HTMLElement>('[role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"]');
  if (trigger !== null) return { kind: "popup", trigger };
  throw new Error("no project filter control (select / listbox / radiogroup / combobox) on the issues page");
}

function isChosen(el: HTMLElement): boolean {
  return el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-checked") === "true";
}

export function textOf(el: Element): string {
  return el.textContent.trim();
}

export interface FilterState {
  readonly options: string[];
  readonly selected: string | null;
}

export async function readFilter(user: UserEvent, panel: HTMLElement): Promise<FilterState> {
  const control = findFilter(panel);
  if (control.kind === "select") {
    const chosen = control.el.selectedOptions[0];
    return { options: Array.from(control.el.options).map(textOf), selected: chosen === undefined ? null : textOf(chosen) };
  }
  if (control.kind === "inline") {
    const chosen = control.options.find(isChosen);
    return { options: control.options.map(textOf), selected: chosen === undefined ? null : textOf(chosen) };
  }
  const shown = control.trigger.getAttribute("aria-label") !== null && textOf(control.trigger) === ""
    ? null
    : textOf(control.trigger);
  await user.click(control.trigger);
  const options = await waitFor(() => {
    const found = Array.from(document.querySelectorAll<HTMLElement>('[role="option"], [role="menuitemradio"]'));
    if (found.length === 0) throw new Error("the filter control shows no options after opening");
    return found;
  });
  const chosen = options.find(isChosen);
  const state = { options: options.map(textOf), selected: chosen === undefined ? shown : textOf(chosen) };
  await user.keyboard("{Escape}");
  return state;
}

export async function chooseFilter(user: UserEvent, panel: HTMLElement, label: string): Promise<void> {
  const control = findFilter(panel);
  if (control.kind === "select") {
    const option = Array.from(control.el.options).find((o) => textOf(o) === label);
    if (option === undefined) throw new Error(`the filter control has no option "${label}"`);
    await user.selectOptions(control.el, option);
    return;
  }
  if (control.kind === "inline") {
    const option = control.options.find((o) => textOf(o) === label);
    if (option === undefined) throw new Error(`the filter control has no option "${label}"`);
    await user.click(option);
    return;
  }
  await user.click(control.trigger);
  const option = await waitFor(() => {
    const found = Array.from(document.querySelectorAll<HTMLElement>('[role="option"], [role="menuitemradio"]')).find((o) => textOf(o) === label);
    if (found === undefined) throw new Error(`the opened filter control has no option "${label}"`);
    return found;
  });
  await user.click(option);
}

export function keysWithValue(locale: Locale, text: string): string[] {
  const entries: [string, unknown][] = Object.entries(locale === "en" ? enMessages : zhCnMessages);
  return entries.filter(([, value]) => value === text).map(([key]) => key);
}

/** 点「工单」标签（按位置第二个，不看文字），等工单页出来。 */
export async function openIssuesPage(user: UserEvent, sidebar: HTMLElement): Promise<HTMLElement> {
  const tab = tabsOf(sidebar)[1];
  if (tab === undefined) throw new Error("the tab strip has no second tab");
  await user.click(tab);
  return waitFor(() => {
    const found = issuesPage(sidebar);
    if (found === null) throw new Error("no issues page (data-testid=sidebar-issues-page)");
    return found;
  });
}

/** 工单页上除项目名以外的每段文字（含筛选控件里的「全部项目」）。 */
export function pageTexts(page: HTMLElement, projectNames: readonly string[]): string[] {
  const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT);
  const texts: string[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = (node.textContent ?? "").trim();
    if (text !== "" && !projectNames.includes(text)) texts.push(text);
  }
  return texts;
}
