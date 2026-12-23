// @vitest-environment happy-dom
import {
  BoardEventSchema,
  type ConversationEvent,
  type Segment3BoardEvent,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createFakeSeg3Fetch, createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";
import { switchBoardLocale } from "../sidebar-tabs/open-board-page-test-fixture.ts";

// #431 验收测试：等你回答的醒目标记（左栏行、项目行、标签页标题）。
// 对外约定（工人照这两个名字挂 data-testid）：
// - AI 行的标记：`agent-waiting-mark-<AI id>`，放在这个 AI 的行（`agent-row-<AI id>`）里面，是行里单独的一个元素；
// - 项目行的标记：`project-waiting-mark-<项目 id>`，放在项目块（`project-section-<项目 id>`）里，文字里带等你的个数。
// 宽屏左栏 = 1280px 宽时的 `sidebar-project-list`；窄屏列表 = 390px 宽时的 `project-list`（此时没有左栏）。
// 造的看板：P1 里 t1、t2 等你，t3 在干活，t4 出错（彩点跟等你同色，但不是等你）；P2 里 t5 等你，t6 空着；P3 里 t7 干完没看。
const P1 = "local:m1:aaaaaaaaaaaaaaaa";
const P2 = "local:m1:bbbbbbbbbbbbbbbb";
const P3 = "local:m1:cccccccccccccccc";
const PROJECT_NAMES: Readonly<Record<string, string>> = { [P1]: "alpha-repo", [P2]: "beta-repo", [P3]: "gamma-repo" };
const SERVER_TIME = "2026-12-10T10:10:00.000Z";

type Status = "waiting" | "working" | "new_reply" | "error" | "idle";
interface AgentSpec { readonly id: string; readonly name: string; readonly projectId: string; readonly status: Status }

const AGENTS: readonly AgentSpec[] = [
  { id: "m1:t1", name: "ask-alpha-one", projectId: P1, status: "waiting" },
  { id: "m1:t2", name: "ask-alpha-two", projectId: P1, status: "waiting" },
  { id: "m1:t3", name: "busy-alpha", projectId: P1, status: "working" },
  { id: "m1:t4", name: "broken-alpha", projectId: P1, status: "error" },
  { id: "m1:t5", name: "ask-beta", projectId: P2, status: "waiting" },
  { id: "m1:t6", name: "quiet-beta", projectId: P2, status: "idle" },
  { id: "m1:t7", name: "reply-gamma", projectId: P3, status: "new_reply" },
];
const NOT_WAITING = ["m1:t3", "m1:t4", "m1:t6", "m1:t7"] as const;

const LAYOUTS = [
  { name: "宽屏左栏", width: 1280, listTestId: "sidebar-project-list", otherTestId: null },
  { name: "窄屏列表", width: 390, listTestId: "project-list", otherTestId: "sidebar-project-list" },
] as const;
type Layout = (typeof LAYOUTS)[number];

function agentJson(spec: AgentSpec, status: Status = spec.status) {
  return {
    id: spec.id, terminalId: spec.id, machineCode: "m1", machineLabel: null, projectId: spec.projectId,
    name: spec.name, provider: "claude_code", status, waitingKind: status === "waiting" ? "approval" : null,
    statusSince: "2026-12-10T10:00:00.000Z", activity: "Ready", turnSeq: 2, conversationSeq: 2,
    parentTerminalId: null, roleLabel: null, groupLabel: null,
  };
}

function snapshotEvent(): Segment3BoardEvent {
  return BoardEventSchema.parse({
    kind: "snapshot", reason: "initial", seq: 1, serverTime: SERVER_TIME,
    projects: [P1, P2, P3].map((id) => ({
      kind: "local", id, machineCode: "m1", name: PROJECT_NAMES[id],
      agents: AGENTS.filter((a) => a.projectId === id).map((a) => agentJson(a)), terminals: [],
    })),
  });
}

let nextSeq = 1;
function statusEvent(agentId: string, status: Status): Segment3BoardEvent {
  const spec = AGENTS.find((a) => a.id === agentId);
  if (spec === undefined) throw new Error(`no agent ${agentId}`);
  nextSeq += 1;
  return BoardEventSchema.parse({
    kind: "agent_upserted", seq: nextSeq, serverTime: SERVER_TIME,
    project: { kind: "local", id: spec.projectId, machineCode: "m1", name: PROJECT_NAMES[spec.projectId] },
    agent: agentJson(spec, status),
  });
}

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 800 }]);
}

function renderBoard(width: number, locale: Locale = "zh-CN") {
  setViewportWidth(width);
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const onReload = vi.fn();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(),
    fetch: createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream),
  });
  const eventAdapter: EventStreamAdapter = { subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) };
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={eventAdapter} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale={locale} onReload={onReload}
      now={() => Date.parse(SERVER_TIME)}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(snapshotEvent());
  return { push: (event: Segment3BoardEvent): void => { boardStream.push(event); }, onReload };
}

async function openList(layout: Layout): Promise<HTMLElement> {
  const list = await screen.findByTestId(layout.listTestId);
  if (layout.listTestId === "sidebar-project-list") {
    const user = userEvent.setup();
    await waitFor(() => { expect(within(list).getByTestId(`project-row-${P1}`)).toBeTruthy(); });
    for (const toggle of list.querySelectorAll('[data-testid^="project-row-"] [aria-expanded="false"]')) {
      if (toggle instanceof HTMLElement) await user.click(toggle);
    }
  }
  await waitFor(() => { expect(within(list).getByTestId("agent-row-m1:t7")).toBeTruthy(); });
  if (layout.otherTestId !== null) expect(screen.queryByTestId(layout.otherTestId), "窄屏时没有左栏").toBeNull();
  return list;
}

function rowMark(list: HTMLElement, agentId: string): HTMLElement | null {
  return within(within(list).getByTestId(`agent-row-${agentId}`)).queryByTestId(`agent-waiting-mark-${agentId}`);
}

function projectMark(list: HTMLElement, projectId: string): HTMLElement | null {
  return within(within(list).getByTestId(`project-section-${projectId}`)).queryByTestId(`project-waiting-mark-${projectId}`);
}

function expectSeparateVisibleRowMark(list: HTMLElement, agentId: string): void {
  const mark = rowMark(list, agentId);
  expect(mark, `${agentId} 的行里有等你标记`).not.toBeNull();
  if (mark === null) return;
  const name = AGENTS.find((a) => a.id === agentId)?.name ?? agentId;
  expect(mark.closest("[hidden]"), `${agentId} 的标记没被藏起来`).toBeNull();
  expect(mark.matches("[data-status-dot]") || mark.closest("[data-status-dot]") !== null, `${agentId} 的标记不是彩点本身`).toBe(false);
  expect(mark.querySelector("[data-status-dot]"), `${agentId} 的标记是单独的元素，不包着彩点`).toBeNull();
  expect(mark.textContent.includes(name), `${agentId} 的标记是单独的元素，不包着名字`).toBe(false);
}

function expectProjectMarkCount(list: HTMLElement, projectId: string, count: number): void {
  const mark = projectMark(list, projectId);
  if (count === 0) {
    expect(mark, `${PROJECT_NAMES[projectId] ?? projectId} 没有 AI 等你时项目行没有标记`).toBeNull();
    return;
  }
  expect(mark, `${PROJECT_NAMES[projectId] ?? projectId} 的项目行有等你标记`).not.toBeNull();
  expect(mark?.closest("[hidden]") ?? null, "项目行标记没被藏起来").toBeNull();
  expect(mark?.textContent ?? "", `${PROJECT_NAMES[projectId] ?? projectId} 的项目行显示 ${String(count)}`).toMatch(new RegExp(`(^|\\D)${String(count)}(\\D|$)`, "u"));
}

function titleWith(locale: Locale, count: number): string {
  const base = t(locale, "board.page_title");
  return count === 0 ? base : `(${String(count)}) ${base}`;
}

beforeEach(() => {
  nextSeq = 1;
  document.title = "";
});

afterEach(() => {
  cleanup();
  setViewportWidth(1024);
});

it.each(LAYOUTS)("标准1 左栏行（$name）：等你的 AI 行里有单独的标记，不等你的行（含出错、干活、干完没看、空着）没有；状态变成别的以后标记消失", async (layout) => {
  const board = renderBoard(layout.width);
  const list = await openList(layout);
  await waitFor(() => { expect(rowMark(list, "m1:t1"), "t1 等你时行里有标记").not.toBeNull(); });
  for (const id of ["m1:t1", "m1:t2", "m1:t5"]) expectSeparateVisibleRowMark(list, id);
  for (const id of NOT_WAITING) expect(rowMark(list, id), `${id} 不在等你，行里没有标记`).toBeNull();

  board.push(statusEvent("m1:t1", "working"));
  await waitFor(() => { expect(rowMark(list, "m1:t1"), "t1 变成干活后标记消失").toBeNull(); });
  board.push(statusEvent("m1:t5", "new_reply"));
  await waitFor(() => { expect(rowMark(list, "m1:t5"), "t5 变成干完没看后标记消失").toBeNull(); });
  expectSeparateVisibleRowMark(list, "m1:t2");
});

it.each(LAYOUTS)("标准2 项目行（$name）：项目里有 N 个 AI 等你时项目行显示 N，没有等你的项目没有标记；N 跟着变，变成 0 时标记消失", async (layout) => {
  const board = renderBoard(layout.width);
  const list = await openList(layout);
  await waitFor(() => { expect(projectMark(list, P1), "alpha-repo 有 2 个等你，项目行出现等你标记").not.toBeNull(); });
  expectProjectMarkCount(list, P1, 2);
  expectProjectMarkCount(list, P2, 1);
  expectProjectMarkCount(list, P3, 0);

  board.push(statusEvent("m1:t1", "working"));
  await waitFor(() => { expectProjectMarkCount(list, P1, 1); });
  board.push(statusEvent("m1:t2", "idle"));
  await waitFor(() => { expectProjectMarkCount(list, P1, 0); });
  expectProjectMarkCount(list, P2, 1);
  board.push(statusEvent("m1:t5", "error"));
  await waitFor(() => { expectProjectMarkCount(list, P2, 0); });
});

it("标准3 标签页标题：N 个 AI 等你时 document.title 是「(N) 」加原标题，N 变了跟着变，变成 0 恢复原标题；切换中英文后照样对", async () => {
  const user = userEvent.setup();
  const board = renderBoard(1280, "zh-CN");
  await waitFor(() => { expect(document.title).toBe(titleWith("zh-CN", 3)); });

  board.push(statusEvent("m1:t1", "working"));
  await waitFor(() => { expect(document.title, "N 从 3 变 2").toBe(titleWith("zh-CN", 2)); });

  await switchBoardLocale((el) => user.click(el));
  await waitFor(() => { expect(document.title, "切到英文").toBe(titleWith("en", 2)); });

  board.push(statusEvent("m1:t2", "idle"));
  board.push(statusEvent("m1:t5", "new_reply"));
  await waitFor(() => { expect(document.title, "没人等你时是原标题（英文）").toBe(titleWith("en", 0)); });

  board.push(statusEvent("m1:t1", "waiting"));
  await waitFor(() => { expect(document.title, "又有 1 个等你").toBe(titleWith("en", 1)); });

  await switchBoardLocale((el) => user.click(el));
  await waitFor(() => { expect(document.title, "切回中文").toBe(titleWith("zh-CN", 1)); });

  board.push(statusEvent("m1:t1", "idle"));
  await waitFor(() => { expect(document.title, "没人等你时是原标题（中文）").toBe(titleWith("zh-CN", 0)); });
});

it.each(LAYOUTS)("标准4 同时消失（$name）：一个 AI 从等你变走后，它的行、项目行、标签页标题三处不刷新页面一起更新", async (layout) => {
  const board = renderBoard(layout.width);
  const list = await openList(layout);
  await waitFor(() => { expect(document.title).toBe(titleWith("zh-CN", 3)); });
  expectSeparateVisibleRowMark(list, "m1:t2");
  expectProjectMarkCount(list, P1, 2);

  board.push(statusEvent("m1:t2", "idle"));
  await waitFor(() => {
    const anyChanged = rowMark(list, "m1:t2") === null || document.title !== titleWith("zh-CN", 3)
      || !/(^|\D)2(\D|$)/u.test(projectMark(list, P1)?.textContent ?? "");
    expect(anyChanged, "等 t2 变走后的第一处更新").toBe(true);
  });
  expect(rowMark(list, "m1:t2"), "同一时刻：t2 的行标记已消失").toBeNull();
  expectProjectMarkCount(list, P1, 1);
  expect(document.title, "同一时刻：标题已变成 (2)").toBe(titleWith("zh-CN", 2));

  board.push(statusEvent("m1:t1", "working"));
  await waitFor(() => { expect(rowMark(list, "m1:t1")).toBeNull(); });
  expectProjectMarkCount(list, P1, 0);
  expect(document.title, "同一时刻：标题已变成 (1)").toBe(titleWith("zh-CN", 1));
  expect(screen.getByTestId(layout.listTestId), "还是同一页，列表没换掉").toBe(list);
  expect(board.onReload, "没有刷新页面").not.toHaveBeenCalled();
});
