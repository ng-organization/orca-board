// @vitest-environment happy-dom
// #1046 验收测试（#1011 子单 1）：左栏把旁活（researcher / side_reviewer / prototyper）挂在主对接（liaison）下面。
// 第 1–3 条各有测试，测试名开头写「#1046 标准N」；第 4 条（`pnpm run check` 全绿）判单时直接跑命令，不写成测试。
// 只从外面看：项目块（`project-section-<项目 id>`）里 role="treeitem" 的行，按文档顺序读 aria-level；
// 一行的上级 = 它前面最近的、层数正好小一层的行（WAI-ARIA 树的先序展开），层数从该项目最小的 aria-level 起记作第 1 层。
// 行怎么认：带 `data-terminal-id` 的是终端行，行名用终端名字；里面有 `plain-terminals-toggle-` 按钮的是收起普通终端那行；
// 别的 treeitem 一律当组行，行名 `group:<行上文字>`（多出 side 工作组占位行就会读成 `group:side`）。
// 两种视图：
// - 电脑：happy-dom 默认满足 (min-width: 1024px)，看左栏 `sidebar-project-list`，鼠标点（userEvent.click）；
// - iPhone：宽 390px，(max-width: 767px) 满足、(min-width: 1024px) 不满足、(pointer: coarse) 和 (hover: none) 设成满足，看首页列表 `project-list`，
//   进了对话后点左上角开抽屉再看列表；手指点用 tapWithFinger（pointer(touch) + touchstart/touchend 再补兼容 click，
//   没有悬停、没有鼠标移动），不拿鼠标 click 冒充手指。真 `.tap()` 不在单元测试里起浏览器，列进判单结果的真机核对项。
import type { ConversationEvent } from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { PROJECT_A, spec, teamBoardProps, waitForSidebar, type TermSpec } from "../../testing/agents-tree/team-tree-test-fixture.ts";
import { setViewport } from "../../testing/board-alerts/board-alerts-render-test-fixture.tsx";
import { tapWithFinger } from "../../testing/board-shell/foreground-version-update-test-fixture.tsx";
import { QueueStream, createFakeSeg3Fetch } from "../../testing/conversation/board-conversation-test-fixture.ts";

const originalMatchMedia: unknown = Reflect.get(window, "matchMedia");
const originalViewport = { width: window.innerWidth, height: window.innerHeight };

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  setViewport(originalViewport.width, originalViewport.height);
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  globalThis.sessionStorage.clear();
});

const ID = { Q: "m1:t2", S: "m1:t1", L: "m1:t11", W: "m1:t12", RS: "m1:t81", SR: "m1:t82", PT: "m1:t83" } as const;
const NAME = {
  Q: "对接：orca-board 主线",
  S: "调度：#1011 编排旁活",
  L: "负责人：左栏旁活归类",
  W: "工人：team-tree-roles 改法",
  RS: "调研：去脚本化与重试",
  SR: "独立审查：ADR 0026 边界",
  PT: "左栏拖拽排序 demo",
} as const;
const WORK_GROUP = "wg-1046";
const GROUP_ROW = `group:${WORK_GROUP}`;

type SideKey = "RS" | "SR" | "PT";
type SideGroup = "side" | null;
type View = "电脑" | "iPhone";

// 旁活的 parent 故意各不相同：没有、调度、对接。小单要的是「挂在主对接下面 / 没对接时在第 1 层」，不看 parent。
const SIDES: ReadonlyArray<{ readonly key: SideKey; readonly role: string; readonly word: string; readonly parent: string | null }> = [
  { key: "RS", role: "researcher", word: "调研", parent: null },
  { key: "SR", role: "side_reviewer", word: "独立审查", parent: ID.S },
  { key: "PT", role: "prototyper", word: "原型", parent: ID.Q },
];
const SIDE_REPLY: Readonly<Record<string, string>> = {
  [ID.RS]: "调研结论：重试改成幂等，去掉 shell 脚本",
  [ID.SR]: "独立审查：ADR 0026 的边界没越界",
  [ID.PT]: "原型做好了：左栏拖拽排序 demo 可以试",
};

/** 一个项目：（可选）对接、调度、一个工作组（负责人 + 工人），（可选）3 个旁活；sideParents 为 none 时旁活都不带 parent。 */
function teamSpecs(opts: {
  readonly liaison: boolean; readonly sides: boolean; readonly sideGroup: SideGroup; readonly sideParents?: "mixed" | "none";
}): readonly TermSpec[] {
  const core = [
    ...(opts.liaison ? [spec("Q", ID.Q, { name: NAME.Q, role: "liaison" })] : []),
    spec("S", ID.S, { name: NAME.S, role: "dispatcher", group: "dispatch", parent: opts.liaison ? ID.Q : null }),
    spec("L", ID.L, { name: NAME.L, role: "lead", group: WORK_GROUP, parent: ID.S }),
    spec("W", ID.W, { name: NAME.W, role: "worker.simple", group: WORK_GROUP, parent: ID.L }),
  ];
  if (!opts.sides) return core;
  const parentOf = (s: (typeof SIDES)[number]): string | null => (opts.sideParents === "none" ? null : s.parent);
  return [...core, ...SIDES.map((s) => spec(s.key, ID[s.key], { name: NAME[s.key], role: s.role, group: opts.sideGroup, parent: parentOf(s) }))];
}

function enterIphoneViewport(): void {
  setViewport(390, 844);
  const iphoneMatches = new Set(["(pointer: coarse)", "(hover: none)", "(max-width: 767px)"]);
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: iphoneMatches.has(query), media: query, onchange: null,
      addListener: () => undefined, removeListener: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
    }),
  });
}

function sideConversationResponse(agentId: string, text: string): Response {
  const body = {
    agentId, serverTime: "2026-12-10T10:10:00.000Z", conversationSeq: 1, hasPreviousSessions: false,
    mode: "conversation", sessionId: `sess-${agentId}`, isCurrentSession: true,
    blocks: [{ id: `reply-${agentId}`, sessionId: `sess-${agentId}`, timestamp: "2026-12-10T10:05:00.000Z", kind: "assistant_reply", text, isError: false, truncated: false, outputId: null }],
    olderCursor: null, hasMoreOlder: false,
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

/** 渲染整页看板；假后台给 3 个旁活各回一段对话，记下看板拉过哪些 AI 的对话。 */
function renderBoard(specs: readonly TermSpec[]): { readonly requests: readonly string[] } {
  const { props } = teamBoardProps(specs);
  const requests: string[] = [];
  const fallback = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, new QueueStream<ConversationEvent>());
  const fetchWithSides: typeof globalThis.fetch = (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const agentId = /^\/api\/agents\/([^/]+)\/conversation$/u.exec(decodeURIComponent(new URL(href).pathname))?.[1];
    if (agentId === undefined) return fallback(input, init);
    requests.push(agentId);
    const reply = SIDE_REPLY[agentId];
    return reply === undefined ? fallback(input, init) : Promise.resolve(sideConversationResponse(agentId, reply));
  };
  const store = props.credentialStore;
  const apiBundle = createBoardApiClient({ baseUrl: "http://127.0.0.1:47130", getToken: () => store?.read() ?? null, fetch: fetchWithSides });
  render(<BoardApp {...props} apiBundle={apiBundle} />);
  return { requests };
}

function projectBlock(list: HTMLElement): HTMLElement {
  return within(list).getByTestId(`project-section-${PROJECT_A}`);
}

async function expandProjectWithFinger(list: HTMLElement): Promise<void> {
  const toggle = (await within(list).findByTestId(`project-row-${PROJECT_A}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) tapWithFinger(toggle);
  await waitFor(() => { expect(within(projectBlock(list)).getAllByRole("treeitem").length).toBeGreaterThan(0); });
}

/** 打开看板，展开项目 A，返回看板拉对话的记录。 */
async function openBoard(view: View, specs: readonly TermSpec[]): Promise<{ readonly requests: readonly string[] }> {
  if (view === "iPhone") enterIphoneViewport();
  const board = renderBoard(specs);
  if (view === "电脑") await waitForSidebar();
  else await expandProjectWithFinger(await screen.findByTestId("project-list"));
  return board;
}

function listOf(view: View): HTMLElement {
  return screen.getByTestId(view === "电脑" ? "sidebar-project-list" : "project-list");
}

interface OutlineRow {
  readonly label: string;
  readonly level: number;
  readonly layer: number;
  readonly parent: string | null;
  readonly element: HTMLElement;
}

function labelRow(element: HTMLElement, names: ReadonlyMap<string, string>): string {
  const terminalId = element.getAttribute("data-terminal-id");
  if (terminalId !== null) return names.get(terminalId) ?? `unknown:${terminalId}`;
  if (element.querySelector('[data-testid^="plain-terminals-toggle-"]') !== null) return "toggle";
  return `group:${element.textContent.trim()}`;
}

function outlineOf(list: HTMLElement, specs: readonly TermSpec[]): readonly OutlineRow[] {
  const names = new Map(specs.map((s) => [s.id, s.name]));
  const items = within(projectBlock(list)).getAllByRole("treeitem");
  const levels = items.map((el) => Number.parseInt(el.getAttribute("aria-level") ?? "", 10));
  const top = Math.min(...levels);
  const rows: OutlineRow[] = [];
  items.forEach((element, index) => {
    const level = levels[index] ?? Number.NaN;
    const layer = level - top + 1;
    const above = layer > 1 ? rows.findLast((r) => r.layer === layer - 1) : undefined;
    rows.push({ label: labelRow(element, names), level, layer, parent: above?.label ?? null, element });
  });
  return rows;
}

type Layout = Readonly<Record<string, readonly [layer: number, parent: string | null]>>;

/** 层次表（行名 → [第几层, 上级行名]）连同缩进清单；同一行名出现两次直接报错。 */
function layoutOf(rows: readonly OutlineRow[]): readonly [Layout, string] {
  const listing = rows.map((r) => `${"  ".repeat(Math.max(0, r.layer - 1))}${r.label} (aria-level ${String(r.level)})`).join("\n");
  const layout: Record<string, readonly [number, string | null]> = {};
  for (const r of rows) {
    if (r.label in layout) throw new Error(`row ${r.label} shows twice:\n${listing}`);
    layout[r.label] = [r.layer, r.parent];
  }
  return [layout, `project A outline:\n${listing}`];
}

function pick(layout: Layout, labels: readonly string[]): Layout {
  return Object.fromEntries(Object.entries(layout).filter(([label]) => labels.includes(label)));
}

const CORE_ROWS = [NAME.Q, NAME.S, GROUP_ROW, NAME.L, NAME.W] as const;

/** iPhone 上组里正好一个负责人就不画组行（#1340），负责人和工人各上移一层。期望层次：有对接时旁活在对接下一层；没对接时旁活和调度一样在第 1 层。调度、组行、负责人、工人照 #461 的排法。 */
function expectedLayout(liaison: boolean, view: View): Layout {
  const top = liaison ? NAME.Q : null;
  const d = liaison ? 1 : 0;
  const isPhone = view === "iPhone";
  const g = isPhone ? 0 : 1;
  return {
    ...(liaison ? { [NAME.Q]: [1, null] as const } : {}),
    [NAME.S]: [1 + d, top],
    ...(isPhone ? {} : { [GROUP_ROW]: [2 + d, NAME.S] as const }),
    [NAME.L]: [2 + d + g, isPhone ? NAME.S : GROUP_ROW],
    [NAME.W]: [3 + d + g, NAME.L],
    [NAME.RS]: [1 + d, top],
    [NAME.SR]: [1 + d, top],
    [NAME.PT]: [1 + d, top],
  };
}

function expectNoSideGroupRow(rows: readonly OutlineRow[], view: View): void {
  const groupRows = rows.filter((r) => r.label.startsWith("group:")).map((r) => r.label);
  expect(groupRows, "电脑左栏只有工作组 wg-1046 的组行、手机一个组行都没有，都没有 group:side").toEqual(view === "iPhone" ? [] : [GROUP_ROW]);
  const sideAria = t("zh-CN", "board.team_group_row_aria", { group: "side" });
  expect(rows.filter((r) => r.element.getAttribute("aria-label") === sideAria), "没有读屏名为「工作组：side」的行").toEqual([]);
}

const VIEWS: readonly View[] = ["电脑", "iPhone"];
const VIEW_AND_GROUP: ReadonlyArray<readonly [View, SideGroup]> = VIEWS.flatMap((v) => [[v, "side"], [v, null]] as const);

it.each(VIEW_AND_GROUP)("#1046 标准1 左栏层次（%s，旁活 groupLabel=%s）：有对接、调度、工作组和 3 个旁活时，3 个旁活的 aria-level 都在对接下一层、上级都是对接；没有 group:side 行；调度和工作组层次跟没有旁活时完全一样", async (view, sideGroup) => {
  const withoutSides = teamSpecs({ liaison: true, sides: false, sideGroup });
  await openBoard(view, withoutSides);
  const [before] = layoutOf(outlineOf(listOf(view), withoutSides));
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  globalThis.sessionStorage.clear();

  const specs = teamSpecs({ liaison: true, sides: true, sideGroup });
  await openBoard(view, specs);
  const rows = outlineOf(listOf(view), specs);
  const [layout, listing] = layoutOf(rows);
  expect(layout, listing).toEqual(expectedLayout(true, view));
  const liaisonLevel = rows.find((r) => r.label === NAME.Q)?.level ?? Number.NaN;
  for (const s of SIDES) {
    const row = rows.find((r) => r.label === NAME[s.key]);
    expect(row?.level, `${s.role} 的 aria-level 是对接的下一层\n${listing}`).toBe(liaisonLevel + 1);
    expect(row?.parent, `${s.role} 的上级行是对接\n${listing}`).toBe(NAME.Q);
  }
  expectNoSideGroupRow(rows, view);
  expect(pick(layout, CORE_ROWS), `对接、调度、组行、负责人、工人跟没有旁活时一样\n${listing}`).toEqual(before);
  expect(before, "没有旁活时调度和工作组照 #461 的排法").toEqual(pick(expectedLayout(true, view), CORE_ROWS));
});

it.each(VIEW_AND_GROUP)("#1046 标准2 无对接回退（%s，旁活 groupLabel=%s）：项目里没有对接时，3 个旁活（parent 分别是没有、调度、不存在的对接）都在项目第 1 层，没有 group:side 行", async (view, sideGroup) => {
  const specs = teamSpecs({ liaison: false, sides: true, sideGroup });
  await openBoard(view, specs);
  const rows = outlineOf(listOf(view), specs);
  const [layout, listing] = layoutOf(rows);
  expect(layout, listing).toEqual(expectedLayout(false, view));
  for (const s of SIDES) {
    expect(layout[NAME[s.key]], `${s.role} 在第 1 层、没有上级\n${listing}`).toEqual([1, null]);
  }
  expectNoSideGroupRow(rows, view);
});

function expectSideRowSelected(list: HTMLElement, specs: readonly TermSpec[], side: (typeof SIDES)[number]): void {
  const rows = outlineOf(list, specs);
  const [layout, listing] = layoutOf(rows);
  expect(layout[NAME[side.key]], `点完以后 ${side.role} 还挂在对接下面\n${listing}`).toEqual([2, NAME.Q]);
  const row = rows.find((r) => r.label === NAME[side.key])?.element;
  const selected = rows.filter((r) => r.element.getAttribute("aria-selected") === "true").map((r) => r.label);
  expect(selected, `选中的只有 ${side.role} 这一行`).toEqual([NAME[side.key]]);
  expect(row?.textContent ?? "", `${side.role} 行上还显示角色「${side.word}」`).toContain(side.word);
  expect(row?.getAttribute("aria-label") ?? "", `${side.role} 行的读屏名里还有角色`).toContain(t("zh-CN", "board.terminal_role_aria", { value: side.word }));
  expect(row?.textContent ?? "", `${side.role} 行上不显示原值 ${side.role}`).not.toContain(side.role);
}

async function expectSideConversationShown(requests: readonly string[], side: (typeof SIDES)[number]): Promise<void> {
  const id = ID[side.key];
  await waitFor(() => { expect(screen.getByTestId("conversation-view").textContent).toContain(SIDE_REPLY[id]); });
  expect(requests, `看板拉了 ${side.role} 自己的对话`).toContain(id);
  expect(requests.at(-1), "最后拉的是这个旁活的对话").toBe(id);
  expect(screen.queryByTestId("conversation-error"), "对话不报错").toBeNull();
  expect(screen.queryByTestId("error-banner"), "页面不报错").toBeNull();
}

const VIEW_AND_SIDE: ReadonlyArray<readonly [View, string]> = VIEWS.flatMap((v) => SIDES.map((s) => [v, s.role] as const));

it.each(VIEW_AND_SIDE)("#1046 标准3 点击查看对话（%s，%s）：点挂在对接下面的旁活行，打开它自己的对话、不报错；这一行被选中、角色标签还在", async (view, role) => {
  const side = SIDES.find((s) => s.role === role);
  if (side === undefined) throw new Error(`unknown side role ${role}`);
  const specs = teamSpecs({ liaison: true, sides: true, sideGroup: "side", sideParents: "none" });
  const board = await openBoard(view, specs);
  const before = layoutOf(outlineOf(listOf(view), specs));
  expect(before[0][NAME[side.key]], `点之前 ${side.role} 挂在对接下面\n${before[1]}`).toEqual([2, NAME.Q]);

  const open = within(projectBlock(listOf(view))).getByTestId(`agent-open-${ID[side.key]}`);
  if (view === "电脑") await userEvent.setup().click(open);
  else tapWithFinger(open);
  await expectSideConversationShown(board.requests, side);

  if (view === "电脑") {
    expectSideRowSelected(listOf(view), specs, side);
    return;
  }
  tapWithFinger(await screen.findByTestId("mobile-drawer-trigger"));
  const drawerList = await within(await screen.findByRole("dialog")).findByTestId("project-list");
  await expandProjectWithFinger(drawerList);
  expectSideRowSelected(drawerList, specs, side);
});
