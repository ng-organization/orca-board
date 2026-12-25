// @vitest-environment happy-dom
// 左栏手机两行摆法（宽度不到 768px）：每样内容在哪一行、角色从名字里拿出来只写一次、工作组那一行什么时候画。
// 高度、行数、横不横滚要真排版，在 apps/server/src/board-sidebar-compact-rows.e2e.test.ts 里量。
// 不认类名：第二行 = 包住「角色、机器、标记、在等什么或在干什么、时间」的最小那块，第一行 = 行上剩下的字。
import { AgentSummarySchema, deriveRemoteProjectId, type AgentSummary } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import {
  PROJECT_A, shapeOf, spec, standardSet, teamBoardProps, teamShape, waitForSidebar, withoutKeys, type Shape, type TermSpec,
} from "../../testing/agents-tree/team-tree-test-fixture.ts";
import { setViewport } from "../../testing/board-alerts/board-alerts-render-test-fixture.tsx";
import { tapWithFinger } from "../../testing/board-shell/foreground-version-update-test-fixture.tsx";
import { AgentRow } from "./AgentRow.tsx";

const NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
const PHONE_WIDTH = 390;
const DESKTOP_WIDTH = 1280;
const minutesAgo = (count: number): string => new Date(NOW_MS - count * 60_000).toISOString();

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function agentWith(patch: Readonly<Record<string, unknown>>): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t9", terminalId: "m1:t9", machineCode: "m1", machineLabel: null, projectId: PROJECT_A,
    name: "工人：核对开关", provider: "claude_code", status: "working", waitingKind: null,
    statusSince: minutesAgo(180), lastActivityAt: minutesAgo(3), waitingOn: null, anomaly: null,
    activity: "正在核对第 2 份", turnSeq: 1, conversationSeq: 1, parentTerminalId: null, roleLabel: "worker.simple", groupLabel: null, ...patch,
  });
}

const REMOTE = { id: "m2:t9", terminalId: "m2:t9", machineCode: "m2", machineLabel: "build-box-01", projectId: deriveRemoteProjectId("https://github.com/acme/demo-repo.git") } as const;
const WAITING = { waitingOn: { kind: "children", count: 2, names: ["甲", "乙"], since: minutesAgo(9) } } as const;

function renderRow(width: number, agent: AgentSummary, isSidebar = true, locale: Locale = "zh-CN"): HTMLElement {
  setViewport(width, 844);
  render(
    <ul role="tree">
      <AgentRow
        locale={locale} agent={agent} isSidebar={isSidebar} referenceNowMs={NOW_MS} isSelected={false} tabIndex={0}
        onSelectAgent={() => undefined} onMarkReadAgent={() => undefined}
      />
    </ul>,
  );
  return screen.getByRole("treeitem");
}

/** 从 `after` 往后，第一处整段文字含 `text` 的文字所在元素。 */
function holderOf(row: HTMLElement, text: string, after: Element | null): Element {
  const found = [...row.querySelectorAll("*")].find((el) =>
    el.textContent.includes(text) && [...el.children].every((child) => !child.textContent.includes(text)) &&
    (after === null || (after.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0));
  if (found === undefined) throw new Error(`行上在该有的位置找不到「${text}」，行上写的是「${row.textContent}」`);
  return found;
}

/** 依次找到 `texts`（顺序也要对），返回同时包住它们的最小元素。 */
function blockAround(row: HTMLElement, texts: readonly string[], after: Element | null): Element {
  const holders: Element[] = [];
  for (const text of texts) holders.push(holderOf(row, text, holders.at(-1) ?? after));
  let block = holders[0] ?? row;
  while (!holders.every((el) => block.contains(el))) block = block.parentElement ?? row;
  return block;
}

/** 手机上一行的两行字：第二行按 `second` 依次找，第一行是行上剩下的全部文字。 */
function phoneLines(row: HTMLElement, name: string, second: readonly string[]): { readonly first: string; readonly second: string } {
  const block = blockAround(row, second, holderOf(row, name, null));
  return { first: row.textContent.replace(block.textContent, ""), second: block.textContent };
}

const PHONE_CASES = [
  ["在等手下就不写在干什么", { ...REMOTE, ...WAITING }, ["工人", "build-box-01", "等手下（2 个：甲、乙）", "3 分钟前"], ["正在核对"]],
  ["没在等就写在干什么，本机不写机器", {}, ["工人", "正在核对第 2 份", "3 分钟前"], ["本机"]],
  ["又有异常标记又在等，标记在前", { ...REMOTE, ...WAITING, status: "idle", anomaly: { kind: "quota_exhausted", since: minutesAgo(5) } }, ["工人", "build-box-01", "额度已满", "等手下（2 个：甲、乙）", "3 分钟前"], ["正在核对"]],
  ["停住的写标记和在干什么", { lastActivityAt: minutesAgo(45), anomaly: { kind: "stalled", since: minutesAgo(45) } }, ["工人", "停住 45 分钟", "正在核对第 2 份"], ["等手下", "45 分钟前"]],
  ["静默很久、后台没标停住的，页面自己不标", { lastActivityAt: minutesAgo(45) }, ["工人", "正在核对第 2 份", "45 分钟前"], ["停住"]],
  ["还没报过状态", { status: "unreported", activity: null }, ["工人", "启动时错过上报", "3 分钟前"], ["正在核对"]],
  ["同家审查的标写在第二行、角色后面，不挤名字", { sameVendorReview: true }, ["工人", "同家审查", "正在核对第 2 份", "3 分钟前"], []],
  ["机器连不上", { ...REMOTE, machineReachable: false }, ["工人", "build-box-01", "对应电脑连不上", "3 分钟前"], ["等手下"]],
] as const;

describe.each([["isSidebar=true", true], ["isSidebar=false", false]] as const)("手机 390px（%s）一行里的内容在哪一行", (...[, isSidebar]) => {
  it.each(PHONE_CASES)("%s", (...[, patch, second, absentList]) => {
    const row = renderRow(PHONE_WIDTH, agentWith(patch), isSidebar);
    const lines = phoneLines(row, "核对开关", second);
    expect(lines.first, "第一行只有名字，不带「工人：」").toBe("核对开关");
    expect(row.textContent.split("工人").length - 1, "角色只写一次").toBe(1);
    for (const absent of absentList) expect(row.textContent, "不该写的").not.toContain(absent);
  });
});

it("手机、英文界面：中文名字开头的角色一样拿掉，第二行写英文角色", () => {
  const row = renderRow(PHONE_WIDTH, agentWith({}), true, "en");
  expect(phoneLines(row, "核对开关", ["Worker", "正在核对第 2 份", "3m ago"]).first).toBe("核对开关");
});

it("手机：名字开头写的是别的角色时名字照原样，第二行写它真正的角色", () => {
  const row = renderRow(PHONE_WIDTH, agentWith({ name: "验收：首页（第二轮）", roleLabel: "lead" }));
  expect(phoneLines(row, "验收：首页（第二轮）", ["负责人", "正在核对第 2 份", "3 分钟前"]).first).toBe("验收：首页（第二轮）");
});

it("电脑 1280px 跟以前一样：名字带着角色，时间跟名字同一行，在等什么和在干什么都写", () => {
  const row = renderRow(DESKTOP_WIDTH, agentWith({ ...REMOTE, ...WAITING }));
  const top = blockAround(row, ["工人：核对开关", "build-box-01", "3 分钟前"], null);
  expect(top.textContent).toBe("工人：核对开关build-box-013 分钟前");
  expect(row.textContent.replace(top.textContent, "")).toBe("等手下（2 个：甲、乙）正在核对第 2 份");
});

// 下面数行数时：specs 里的底座不显示，照旧画的组多一行，正好抵掉，所以行数等于 specs 的个数。
const TWO_LEADS: readonly TermSpec[] = [...standardSet(), spec("L3", "m1:t40", { role: "lead", group: "g2" })];

/** 手机：手指展开项目，等首页列表里的行出来。 */
async function showPhoneList(specs: readonly TermSpec[]): Promise<void> {
  setViewport(PHONE_WIDTH, 844);
  render(<BoardApp {...teamBoardProps(specs).props} />);
  const collapsed = (await screen.findByTestId(`project-row-${PROJECT_A}`)).querySelector('[aria-expanded="false"]');
  if (collapsed instanceof HTMLElement) tapWithFinger(collapsed);
  await waitFor(() => { expect(within(screen.getByTestId("project-list")).getAllByRole("treeitem").length).toBeGreaterThan(0); });
}

/** 手机列表里每行「第几层、挂在谁下面」：上级 = 前面最近的、小一层的行（跟电脑左栏的 shapeOf 同一种读法）。 */
function phoneShape(specs: readonly TermSpec[]): Shape {
  const rows: { readonly name: string; readonly level: number }[] = [];
  const shape: Record<string, readonly [number, string | null]> = {};
  for (const el of within(screen.getByTestId("project-list")).getAllByRole("treeitem")) {
    const id = el.getAttribute("data-terminal-id");
    const name = id === null ? (el.getAttribute("aria-label") ?? "").replace("工作组：", "group:") : (specs.find((one) => one.id === id)?.name ?? id);
    const level = Number(el.getAttribute("aria-level"));
    if (name in shape) throw new Error(`${name} 出现了两次`);
    shape[name] = [level, rows.findLast((row) => row.level === level - 1)?.name ?? null];
    rows.push({ name, level });
  }
  return shape;
}

describe("手机上工作组那一行", () => {
  it("组里正好一个负责人：不画，负责人顶上来，组员还在负责人下面，一个 AI 都不少", async () => {
    const specs = standardSet();
    await showPhoneList(specs);
    await waitFor(() => {
      const shape = phoneShape(specs);
      expect(shape).toEqual({
        "agent-q": [1, null], "agent-s": [2, "agent-q"], "agent-l1": [3, "agent-s"], "agent-l2": [3, "agent-s"],
        "agent-w1": [4, "agent-l1"], "agent-r1": [4, "agent-l1"], "agent-v1": [4, "agent-l1"], "agent-x": [5, "agent-w1"],
        "agent-w2": [4, "agent-l2"], "agent-r2": [4, "agent-l2"], "agent-v2": [4, "agent-l2"],
      });
    });
  });

  it("没有负责人的组照旧画，组员挂在它下面；同一个项目里有一个负责人的组不画", async () => {
    const specs = withoutKeys(standardSet(), "L1");
    await showPhoneList(specs);
    await waitFor(() => {
      const shape = phoneShape(specs);
      expect(shape).toMatchObject({ "group:g1": [3, "agent-s"], "agent-w1": [4, "group:g1"], "agent-r1": [4, "group:g1"], "agent-v1": [4, "group:g1"], "agent-l2": [3, "agent-s"] });
      expect(Object.keys(shape)).toHaveLength(specs.length);
    });
  });

  it("有两个负责人的组照旧画，两个都在它下面，一个 AI 都不少；有一个负责人的组不画", async () => {
    await showPhoneList(TWO_LEADS);
    await waitFor(() => {
      const shape = phoneShape(TWO_LEADS);
      expect(shape).toMatchObject({ "group:g2": [3, "agent-s"], "agent-l2": [4, "group:g2"], "agent-l3": [4, "group:g2"], "agent-l1": [3, "agent-s"] });
      expect(Object.keys(shape)).toHaveLength(TWO_LEADS.length);
      expect(Object.keys(shape)).toEqual(expect.arrayContaining(["agent-w2", "agent-r2", "agent-v2"]));
    });
  });
});

it("电脑 1280px：有一个、没有、有两个负责人的组都照旧画", async () => {
  const single = standardSet();
  const none = withoutKeys(standardSet(), "L1");
  for (const [specs, expected] of [[single, teamShape({ q: true, s: true })], [none, { "group:g1": [3, "agent-s"] }], [TWO_LEADS, { "group:g1": [3, "agent-s"], "group:g2": [3, "agent-s"] }]] as const) {
    setViewport(DESKTOP_WIDTH, 844);
    render(<BoardApp {...teamBoardProps(specs).props} />);
    await waitForSidebar();
    const [shape, outline] = shapeOf(PROJECT_A, specs);
    expect(shape, outline).toMatchObject(expected);
    cleanup();
  }
});
