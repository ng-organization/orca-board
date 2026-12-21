// @vitest-environment happy-dom
// #1084 验收标准 1：首页「没处理的放最上面」（ADR 0016「看板里的提醒」）。
// 没处理 = 等你（waiting）、出错（error）、待查看（new_reply）；它们排在处理中（working）、完成（idle）前面，
// 项目内的行和项目之间的顺序都这样排；处理掉（标已读、切回处理中 / 完成）以后不刷新页面马上掉回去。
// 跟既有排序约束兼容（terminal-tree.test.ts、BoardApp.pin-sidebar.test.tsx、@orca-board/contract 的 board-ordering）：
// - 置顶（重点）仍最先：含置顶项的项目整块排最上，项目内置顶行排第一；
// - 等你仍排在所有别的状态前面，同是等你按开始等的时间早的在前（所以「等你」也排在「出错」「待查看」前面）；
// - 处理中、完成之间不因状态变化跳动：仍按名字、再按 id 的稳定顺序（项目之间同理）。
// 「出错」与「待查看」两者之间谁先，本测试不规定。
import { AgentSummarySchema, type ProjectGroup } from "@orca-board/contract";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import { flattenProjectTreeRows } from "../../agents/tree/terminal-tree-rows.ts";
import { buildTerminalTree } from "../../agents/tree/terminal-tree.ts";
import { installFakePushEnvironment, type FakePushEnvironment } from "./board-alerts-browser-test-fixture.ts";
import {
  agentJson, agentStatusEvent, boardSnapshot, resetEventSeq, type AgentSpec, type ProjectSpec,
} from "./board-alerts-data-test-fixture.ts";
import { renderAlertsBoard, setViewport } from "./board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer } from "./board-alerts-server-test-fixture.ts";

const FACTORY: ProjectSpec = { id: "local:m1:aaaaaaaaaaaaaaaa", name: "社交内容工厂" };
const REBUILD: ProjectSpec = { id: "local:m1:bbbbbbbbbbbbbbbb", name: "看板重构" };
const FAMILY: ProjectSpec = { id: "local:m1:cccccccccccccccc", name: "家庭任务平台" };
const PROJECTS = [FACTORY, REBUILD, FAMILY];

// 社交内容工厂：总控助手等你回答、封面出图工人待查看、选题整理工人处理中、发布排期工人完成；
// 看板重构：样式工人出错、接口工人完成、文档工人处理中；家庭任务平台：只有处理中和完成。
const AGENTS: readonly AgentSpec[] = [
  { id: "m1:t1", name: "总控助手", project: FACTORY, status: "waiting", statusSince: "2026-12-20T09:20:00.000Z" },
  { id: "m1:t2", name: "选题整理工人", project: FACTORY, status: "working" },
  { id: "m1:t3", name: "封面出图工人", project: FACTORY, status: "new_reply" },
  { id: "m1:t4", name: "发布排期工人", project: FACTORY, status: "idle" },
  { id: "m1:t5", name: "样式工人", project: REBUILD, status: "error" },
  { id: "m1:t6", name: "接口工人", project: REBUILD, status: "idle" },
  { id: "m1:t7", name: "文档工人", project: REBUILD, status: "working" },
  { id: "m1:t8", name: "日程同步工人", project: FAMILY, status: "idle" },
  { id: "m1:t9", name: "家务分派工人", project: FAMILY, status: "working" },
];

const UNHANDLED: ReadonlySet<string> = new Set(["waiting", "error", "new_reply"]);
const NAME_BY_ID: ReadonlyMap<string, string> = new Map(AGENTS.map((a) => [a.id, a.name]));
const PROJECT_NAME_BY_ID: ReadonlyMap<string, string> = new Map(PROJECTS.map((p) => [p.id, p.name]));

function agent(id: string): AgentSpec {
  const found = AGENTS.find((a) => a.id === id);
  if (found === undefined) throw new Error(`no agent ${id}`);
  return found;
}

function toProjectGroups(agents: readonly AgentSpec[]): readonly ProjectGroup[] {
  return PROJECTS.map((project) => ({
    kind: "local" as const, id: project.id, machineCode: "m1", name: project.name,
    agents: agents.filter((a) => a.project.id === project.id).map((a) => AgentSummarySchema.parse(agentJson(a))),
  })).filter((group) => group.agents.length > 0);
}

function withChanges(agents: readonly AgentSpec[], changes: Readonly<Record<string, Partial<AgentSpec>>>): readonly AgentSpec[] {
  return agents.map((a) => ({ ...a, ...changes[a.id] }));
}

function treeOrder(agents: readonly AgentSpec[]) {
  return buildTerminalTree(toProjectGroups(agents)).map((section) => ({
    project: section.project.name,
    rows: flattenProjectTreeRows(section, new Set())
      .flatMap((row) => (row.kind === "terminal" ? [NAME_BY_ID.get(row.node.item.terminalId) ?? row.node.item.terminalId] : [])),
  }));
}

function unhandledOnTop(agents: readonly AgentSpec[], rows: readonly string[]): boolean {
  const flags = rows.map((name) => UNHANDLED.has(agents.find((a) => a.name === name)?.status ?? "missing"));
  const firstHandled = flags.indexOf(false);
  return firstHandled === -1 || flags.lastIndexOf(true) < firstHandled;
}

let pushEnv: FakePushEnvironment | null = null;

beforeEach(() => {
  resetEventSeq();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

afterEach(() => {
  cleanup();
  pushEnv?.restore();
  pushEnv = null;
  setViewport(1024, 768);
});

it("标准 1 排序规则：多个真实中文项目里，等你 / 出错 / 待查看排在处理中、完成前面，项目之间也一样；等你仍排第一", () => {
  const order = treeOrder(AGENTS);

  expect(order.map((s) => s.project), "项目顺序：有等你的社交内容工厂 > 有出错的看板重构 > 只有处理中和完成的家庭任务平台").toEqual([
    "社交内容工厂", "看板重构", "家庭任务平台",
  ]);
  expect(order[0]?.rows.slice(0, 2), "社交内容工厂：等你回答的总控助手第一，待查看的封面出图工人紧跟其后").toEqual(["总控助手", "封面出图工人"]);
  expect(order[1]?.rows[0], "看板重构里出错的样式工人排第一").toBe("样式工人");
  expect(order.filter((s) => !unhandledOnTop(AGENTS, s.rows)).map((s) => s.rows.join(" > ")), "每个项目里没处理的都在处理中、完成前面").toEqual([]);
  expect(order[2]?.rows, "没有没处理的项目，行仍按名字的稳定顺序").toEqual(["家务分派工人", "日程同步工人"]);
});

it("标准 1 置顶仍最先：置顶的（重点）项目和行排在没处理的前面，没处理的紧跟在置顶后面", () => {
  const order = treeOrder(withChanges(AGENTS, {
    "m1:t8": { pinnedAt: "2026-12-19T08:00:00.000Z" },
    "m1:t4": { pinnedAt: "2026-12-19T09:00:00.000Z" },
  }));

  expect(order.map((s) => s.project), "含置顶项的项目按最早置顶时间排最上，其余按没处理的置顶").toEqual([
    "家庭任务平台", "社交内容工厂", "看板重构",
  ]);
  expect(order[0]?.rows[0], "家庭任务平台里置顶的日程同步工人排第一").toBe("日程同步工人");
  expect(order[1]?.rows.slice(0, 3), "社交内容工厂：置顶的发布排期工人 > 等你的总控助手 > 待查看的封面出图工人").toEqual([
    "发布排期工人", "总控助手", "封面出图工人",
  ]);
});

it("标准 1 处理掉就掉回去：待查看标已读、出错切回处理中、等你答完以后，按处理中 / 完成的稳定名字顺序回到原位", () => {
  const afterRead = withChanges(AGENTS, { "m1:t3": { status: "idle" }, "m1:t5": { status: "working" } });
  const order = treeOrder(afterRead);
  expect(order.map((s) => s.project), "看板重构没有没处理的了，跟家庭任务平台按名字排").toEqual(["社交内容工厂", "家庭任务平台", "看板重构"]);
  expect(order[0]?.rows, "社交内容工厂只剩总控助手置顶，其余按名字").toEqual(["总控助手", "发布排期工人", "封面出图工人", "选题整理工人"]);
  expect(order[2]?.rows, "看板重构按名字").toEqual(["接口工人", "文档工人", "样式工人"]);

  const allHandled = withChanges(afterRead, { "m1:t1": { status: "idle" } });
  expect(treeOrder(allHandled).map((s) => s.project), "全处理完以后项目按名字排").toEqual(["家庭任务平台", "看板重构", "社交内容工厂"]);
});

async function openList(listTestId: string): Promise<HTMLElement> {
  const list = await screen.findByTestId(listTestId);
  await waitFor(() => { expect(within(list).getByTestId(`project-section-${FAMILY.id}`)).toBeTruthy(); });
  const user = userEvent.setup();
  for (const toggle of list.querySelectorAll('[data-testid^="project-row-"] [aria-expanded="false"]')) {
    if (toggle instanceof HTMLElement) await user.click(toggle);
  }
  await waitFor(() => { expect(within(list).getByTestId("agent-row-m1:t9")).toBeTruthy(); });
  return list;
}

function renderedOrder(list: HTMLElement) {
  return [...list.querySelectorAll('[data-testid^="project-section-"]')].map((section) => ({
    project: PROJECT_NAME_BY_ID.get((section.getAttribute("data-testid") ?? "").replace("project-section-", "")) ?? "?",
    rows: [...section.querySelectorAll('[data-testid^="agent-row-"]')]
      .map((row) => NAME_BY_ID.get((row.getAttribute("data-testid") ?? "").replace("agent-row-", "")) ?? "?"),
  }));
}

it.each([
  { name: "电脑 1280 左栏", device: "desktop", listTestId: "sidebar-project-list" },
  { name: "iPhone 390×844 列表", device: "iphone_standalone", listTestId: "project-list" },
] as const)("标准 1 界面（$name）：首页列表里没处理的排最上；处理掉以后不刷新页面即时掉回去", async ({ device, listTestId }) => {
  pushEnv = installFakePushEnvironment({ device, permission: "granted" });
  const { feed } = renderAlertsBoard({ server: createAlertsFakeServer(), device, snapshot: boardSnapshot(AGENTS) });
  const list = await openList(listTestId);

  await waitFor(() => {
    expect(renderedOrder(list).map((s) => s.project), "项目顺序").toEqual(["社交内容工厂", "看板重构", "家庭任务平台"]);
  });
  const initial = renderedOrder(list);
  expect(initial[0]?.rows.slice(0, 2), "社交内容工厂：总控助手（等你）> 封面出图工人（待查看）").toEqual(["总控助手", "封面出图工人"]);
  expect(initial[1]?.rows[0], "看板重构：样式工人（出错）排第一").toBe("样式工人");
  expect(initial.filter((s) => !unhandledOnTop(AGENTS, s.rows)).map((s) => s.project), "每个项目里没处理的都在最上").toEqual([]);

  feed.push(agentStatusEvent(agent("m1:t3"), "idle"));
  feed.push(agentStatusEvent(agent("m1:t5"), "working"));
  await waitFor(() => {
    expect(renderedOrder(list).map((s) => s.project), "看板重构处理掉以后掉到家庭任务平台后面").toEqual(["社交内容工厂", "家庭任务平台", "看板重构"]);
  });
  expect(renderedOrder(list)[0]?.rows, "封面出图工人标已读后按名字回到原位").toEqual(["总控助手", "发布排期工人", "封面出图工人", "选题整理工人"]);

  feed.push(agentStatusEvent(agent("m1:t1"), "idle"));
  feed.push(agentStatusEvent(agent("m1:t6"), "error"));
  await waitFor(() => {
    expect(renderedOrder(list).map((s) => s.project), "新出错的接口工人把看板重构顶到最上").toEqual(["看板重构", "家庭任务平台", "社交内容工厂"]);
  });
  expect(renderedOrder(list)[0]?.rows[0], "看板重构里新出错的接口工人排第一").toBe("接口工人");
  expect(screen.getByTestId(listTestId), "还是同一个列表，没有整页刷新").toBe(list);
});

it("标准 1 电脑鼠标：点开待查看的 AI 会标已读，后台回推完成以后它即时掉回原位", async () => {
  pushEnv = installFakePushEnvironment({ device: "desktop", permission: "granted" });
  const server = createAlertsFakeServer();
  const { feed } = renderAlertsBoard({ server, device: "desktop", snapshot: boardSnapshot(AGENTS) });
  const list = await openList("sidebar-project-list");
  await waitFor(() => { expect(renderedOrder(list)[0]?.rows[1]).toBe("封面出图工人"); });

  await userEvent.setup().click(within(list).getByTestId("agent-open-m1:t3"));
  await waitFor(() => { expect(server.requestsTo("POST", "/api/agents/m1:t3/read").length, "点开待查看的 AI 发标已读").toBeGreaterThan(0); });
  feed.push(agentStatusEvent(agent("m1:t3"), "idle"));
  await waitFor(() => {
    expect(renderedOrder(list)[0]?.rows, "标已读后封面出图工人不再占第二").toEqual(["总控助手", "发布排期工人", "封面出图工人", "选题整理工人"]);
  });
});
