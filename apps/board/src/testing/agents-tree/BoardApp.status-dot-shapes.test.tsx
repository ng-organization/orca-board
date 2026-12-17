// @vitest-environment happy-dom
import {
  BoardEventSchema,
  type ConversationEvent,
  type Segment3BoardEvent,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createFakeSeg3Fetch, createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";
import { dotColors, dotShape, installBoardCss, removeBoardCss, tokenColor } from "./status-dot-test-fixture.ts";

// #510 + #405 验收测试：左栏彩点「完成」和「未知」分开、「出错」跟「等你」分开。
// 只看左栏（1280px 宽时的 `sidebar-project-list`）渲染出来的东西，不看内部怎么分类：
// - 一行的彩点 = 这行（`agent-row-<AI id>`）里唯一带 `data-status-dot` 的元素（现有约定，#431 的等你标记测试也靠它）；
// - 「形状」「颜色」怎么读见 `status-dot-test-fixture.ts`：只换颜色算形状相同；测试时装上看板整套样式。

const SERVER_TIME = "2026-12-14T10:10:00.000Z";
const P_ALL = "local:m1:aaaaaaaaaaaaaaaa";
const P_405 = "local:m1:bbbbbbbbbbbbbbbb";

type Status = "waiting" | "working" | "new_reply" | "error" | "idle" | "unreported";
interface AgentSpec {
  readonly id: string;
  readonly name: string;
  readonly status: Status;
  readonly waitingKind?: "approval" | "answer" | "login";
}

// 每种状态一行（等你分要批准、要回答、要登录三行）。
const ROW_KEYS = ["working", "new_reply", "approval", "answer", "login", "error", "idle", "unreported"] as const;
type RowKey = (typeof ROW_KEYS)[number];
const ALL_STATUS_AGENTS: Readonly<Record<RowKey, AgentSpec>> = {
  working: { id: "m1:t1", name: "busy-a", status: "working" },
  new_reply: { id: "m1:t2", name: "reply-b", status: "new_reply" },
  approval: { id: "m1:t3", name: "ask-approve", status: "waiting", waitingKind: "approval" },
  answer: { id: "m1:t4", name: "ask-answer", status: "waiting", waitingKind: "answer" },
  login: { id: "m1:t5", name: "ask-login", status: "waiting", waitingKind: "login" },
  error: { id: "m1:t6", name: "broken-f", status: "error" },
  idle: { id: "m1:t7", name: "done-g", status: "idle" },
  unreported: { id: "m1:t8", name: "mute-h", status: "unreported" },
};

// #405 写明的场景：一个项目里一个等批准、一个出错。
const SCENE_405 = {
  approval: { id: "m1:t11", name: "ask-approve-405", status: "waiting", waitingKind: "approval" },
  error: { id: "m1:t12", name: "broken-405", status: "error" },
} as const satisfies Readonly<Record<string, AgentSpec>>;

interface ProjectSpec { readonly id: string; readonly name: string; readonly agents: readonly AgentSpec[] }
const ALL_STATUS_BOARD: ProjectSpec = { id: P_ALL, name: "all-statuses", agents: ROW_KEYS.map((k) => ALL_STATUS_AGENTS[k]) };
const BOARD_405: ProjectSpec = { id: P_405, name: "scene-405", agents: [SCENE_405.approval, SCENE_405.error] };

function agentJson(projectId: string, spec: AgentSpec, status: Status = spec.status) {
  return {
    id: spec.id, terminalId: spec.id, machineCode: "m1", machineLabel: null, projectId,
    name: spec.name, provider: "claude_code", status,
    waitingKind: status === "waiting" ? (spec.waitingKind ?? "approval") : null,
    statusSince: "2026-12-14T10:00:00.000Z", activity: "Ready", turnSeq: 2, conversationSeq: 2,
    parentTerminalId: null, roleLabel: null, groupLabel: null,
  };
}

function snapshotEvent(project: ProjectSpec): Segment3BoardEvent {
  return BoardEventSchema.parse({
    kind: "snapshot", reason: "initial", seq: 1, serverTime: SERVER_TIME,
    projects: [{
      kind: "local", id: project.id, machineCode: "m1", name: project.name,
      agents: project.agents.map((a) => agentJson(project.id, a)), terminals: [],
    }],
  });
}

function statusEvent(project: ProjectSpec, spec: AgentSpec, status: Status, seq: number): Segment3BoardEvent {
  return BoardEventSchema.parse({
    kind: "agent_upserted", seq, serverTime: SERVER_TIME,
    project: { kind: "local", id: project.id, machineCode: "m1", name: project.name },
    agent: agentJson(project.id, spec, status),
  });
}

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 800 }]);
}

function renderBoard(project: ProjectSpec, locale: Locale = "zh-CN") {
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
      credentialStore={credentialStore} initialLocale={locale}
      now={() => Date.parse(SERVER_TIME)}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(snapshotEvent(project));
  return { push: (event: Segment3BoardEvent): void => { boardStream.push(event); } };
}

async function openSidebar(project: ProjectSpec): Promise<HTMLElement> {
  const list = await screen.findByTestId("sidebar-project-list");
  const user = userEvent.setup();
  await waitFor(() => { expect(within(list).getByTestId(`project-row-${project.id}`)).toBeTruthy(); });
  for (const toggle of list.querySelectorAll('[data-testid^="project-row-"] [aria-expanded="false"]')) {
    if (toggle instanceof HTMLElement) await user.click(toggle);
  }
  const last = project.agents.at(-1);
  if (last !== undefined) await waitFor(() => { expect(within(list).getByTestId(`agent-row-${last.id}`)).toBeTruthy(); });
  return list;
}

function rowOf(list: HTMLElement, spec: AgentSpec): HTMLElement {
  return within(list).getByTestId(`agent-row-${spec.id}`);
}

function dotOf(list: HTMLElement, spec: AgentSpec): Element {
  const dots = rowOf(list, spec).querySelectorAll("[data-status-dot]");
  expect(dots.length, `${spec.name} 的左栏行里有且只有一个彩点`).toBe(1);
  const dot = dots[0];
  if (dot === undefined) throw new Error(`${spec.name} 没有彩点`);
  return dot;
}

// ---- 改之前的基准（2026-12-14 照 main 上的左栏渲染记下）----

// 「处理中」「待查看」「等你」三种彩点改之前的形状（dotShape 的结果）和颜色（tokens.css 里的名字）。
const SHAPE_BEFORE = {
  working:
    "<svg viewBox=0 0 12 12><path d=M6 1.75A4.25 4.25 0 1 1 1.75 6 fill:none stroke-linecap=round stroke-width=1.75 stroke:paint></path></svg>",
  new_reply: "<svg viewBox=0 0 12 12><circle cx=6 cy=6 fill:paint r=4.25 stroke:none></circle></svg>",
  waiting:
    "<svg viewBox=0 0 12 12><path d=M6 1.2L11.2 10.4H0.8L6 1.2ZM5.25 4.2V7.3H6.75V4.2H5.25ZM5.25 8.1V9.5H6.75V8.1H5.25Z fill-rule=evenodd fill:paint stroke:none></path></svg>",
} as const;
const COLOR_TOKEN_BEFORE = {
  working: "--color-status-working-fg",
  new_reply: "--color-status-reply-fg",
  waiting: "--color-status-waiting-fg",
} as const;

// 每行跟状态有关的说明文字（读屏、悬停）改之前的样子：
// - 读屏：行的 aria-label，行里读屏读得到、带状态词的 aria-label；
// - 悬停：行里带状态词的 title（同样的字出现几处只记一次）；
// - 彩点自己的 aria-hidden、aria-label、title（「待查看」的彩点是「标为已查看」按钮）。
// 不带状态词的（打开对话、重命名）跟彩点无关，不在这里比。
const STATUS_WORD_BEFORE: Readonly<Record<"zh-CN" | "en", Readonly<Record<RowKey, string>>>> = {
  "zh-CN": {
    working: "处理中", new_reply: "待查看", approval: "等你 · 要批准", answer: "等你 · 要回答",
    login: "等你 · 要登录", error: "出错", idle: "完成", unreported: "未知",
  },
  en: {
    working: "Processing", new_reply: "To review", approval: "Waiting · Approval", answer: "Waiting · Answer",
    login: "Waiting · Login", error: "Error", idle: "Done", unreported: "Unknown",
  },
};

function rowTextsBefore(locale: "zh-CN" | "en", key: RowKey): string[] {
  const { name } = ALL_STATUS_AGENTS[key];
  const word = STATUS_WORD_BEFORE[locale][key];
  const texts = [
    locale === "zh-CN" ? `读屏:${name}，Claude Code，${word}` : `读屏:${name}, Claude Code, ${word}`,
    `悬停:Claude Code · ${word}`,
  ];
  if (key === "new_reply") {
    texts.push(locale === "zh-CN" ? `彩点 aria-label:将 ${name} 标为已查看` : `彩点 aria-label:Mark ${name} as reviewed`);
    texts.push(locale === "zh-CN" ? "彩点 title:标为已查看（空格）" : "彩点 title:Mark as reviewed (Space)");
  } else {
    texts.push("彩点 aria-hidden:true");
  }
  return texts.sort();
}

function isReadAloud(el: Element, row: Element): boolean {
  for (let node: Element | null = el; node !== null && node !== row; node = node.parentElement) {
    if (node.getAttribute("aria-hidden") === "true") return false;
  }
  return true;
}

function rowTexts(row: HTMLElement, dot: Element, statusWord: string): string[] {
  const texts = new Set<string>();
  const own = row.getAttribute("aria-label");
  if (own !== null) texts.add(`读屏:${own}`);
  for (const el of row.querySelectorAll("[aria-label]")) {
    const value = el.getAttribute("aria-label") ?? "";
    if (el !== dot && value.includes(statusWord) && isReadAloud(el, row)) texts.add(`读屏:${value}`);
  }
  for (const el of row.querySelectorAll("[title]")) {
    const value = el.getAttribute("title") ?? "";
    if (el !== dot && value.includes(statusWord)) texts.add(`悬停:${value}`);
  }
  for (const attr of ["aria-hidden", "aria-label", "title"]) {
    const value = dot.getAttribute(attr);
    if (value !== null) texts.add(`彩点 ${attr}:${value}`);
  }
  return [...texts].sort();
}

beforeEach(() => {
  document.title = "";
  installBoardCss();
});

afterEach(() => {
  cleanup();
  removeBoardCss();
  setViewportWidth(1024);
});

it("#510-1 左栏只看图标就能分清「完成」和「未知」：两种状态的彩点形状不同（不只是颜色不同）", async () => {
  renderBoard(ALL_STATUS_BOARD);
  const list = await openSidebar(ALL_STATUS_BOARD);
  const done = dotShape(dotOf(list, ALL_STATUS_AGENTS.idle));
  const unknown = dotShape(dotOf(list, ALL_STATUS_AGENTS.unreported));
  expect(done, "「完成」的彩点画了东西").not.toBe("");
  expect(unknown, "「未知」的彩点画了东西").not.toBe("");
  expect(unknown, "「未知」跟「完成」的彩点形状不同").not.toBe(done);
});

it("#510-2 「处理中」「待查看」「等你」（要批准、要回答、要登录）的彩点形状和颜色跟改之前一样", async () => {
  renderBoard(ALL_STATUS_BOARD);
  const list = await openSidebar(ALL_STATUS_BOARD);
  const rows: readonly (readonly [RowKey, keyof typeof SHAPE_BEFORE])[] = [
    ["working", "working"], ["new_reply", "new_reply"],
    ["approval", "waiting"], ["answer", "waiting"], ["login", "waiting"],
  ];
  for (const [key, before] of rows) {
    const dot = dotOf(list, ALL_STATUS_AGENTS[key]);
    expect(dotShape(dot), `${key} 的彩点形状不变`).toBe(SHAPE_BEFORE[before]);
    expect(dotColors(dot), `${key} 的彩点颜色不变`).toEqual([tokenColor(COLOR_TOKEN_BEFORE[before])]);
  }
});

it("#405-1 左栏「出错」行的彩点跟「等你」（要批准、要回答、要登录）形状不同，用出错的颜色", async () => {
  renderBoard(ALL_STATUS_BOARD);
  const list = await openSidebar(ALL_STATUS_BOARD);
  const errorDot = dotOf(list, ALL_STATUS_AGENTS.error);
  const errorShape = dotShape(errorDot);
  expect(errorShape, "「出错」的彩点画了东西").not.toBe("");
  for (const key of ["approval", "answer", "login"] as const) {
    expect(errorShape, `「出错」跟等你（${key}）的彩点形状不同`).not.toBe(dotShape(dotOf(list, ALL_STATUS_AGENTS[key])));
  }
  expect(dotColors(errorDot), "「出错」的彩点用出错的颜色（--color-status-error-fg）").toContain(
    tokenColor("--color-status-error-fg"),
  );
});

it("#405-2 一个项目里一个等批准、一个出错时，项目头写「1 个等你」，两行彩点形状不同", async () => {
  renderBoard(BOARD_405);
  const list = await openSidebar(BOARD_405);
  const projectRow = within(list).getByTestId(`project-row-${P_405}`);
  await waitFor(() => { expect(within(projectRow).getByText("1 个等你")).toBeTruthy(); });
  expect(projectRow.textContent, "项目头只数等你，不写 2").not.toMatch(/(^|\D)2\s*个等你/u);
  expect(dotShape(dotOf(list, SCENE_405.error)), "等批准和出错两行的彩点形状不同").not.toBe(
    dotShape(dotOf(list, SCENE_405.approval)),
  );
});

it("#405-3 页面标题里的等你数只数等你：一个等批准、一个出错时是 (1)；只剩出错时没有数", async () => {
  const board = renderBoard(BOARD_405);
  const base = t("zh-CN", "board.page_title");
  await waitFor(() => { expect(document.title).toBe(`(1) ${base}`); });
  board.push(statusEvent(BOARD_405, SCENE_405.approval, "idle", 2));
  await waitFor(() => { expect(document.title, "只剩出错时标题不带数").toBe(base); });
});

it.each(["zh-CN", "en"] as const)("#510-3 彩点的说明文字（读屏、悬停）照旧（%s）", async (locale) => {
  renderBoard(ALL_STATUS_BOARD, locale);
  const list = await openSidebar(ALL_STATUS_BOARD);
  const actual = Object.fromEntries(ROW_KEYS.map((key) => {
    const spec = ALL_STATUS_AGENTS[key];
    return [key, rowTexts(rowOf(list, spec), dotOf(list, spec), STATUS_WORD_BEFORE[locale][key])];
  }));
  const before = Object.fromEntries(ROW_KEYS.map((key) => [key, rowTextsBefore(locale, key)]));
  expect(actual).toEqual(before);
});
