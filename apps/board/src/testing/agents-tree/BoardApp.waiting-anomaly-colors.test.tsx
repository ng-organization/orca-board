// @vitest-environment happy-dom
import { AgentSummarySchema, type AgentSummary } from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MobileDrawerContext } from "../../agents/shell/MobileDrawerContext.tsx";
import { AgentRow } from "../../agents/tree/AgentRow.tsx";
import { ConversationHeaderBar } from "../../conversation/header/ConversationHeaderBar.tsx";
import { setViewport } from "../board-alerts/board-alerts-render-test-fixture.tsx";
import { relativeLuminance } from "../style-checks/color-contrast-test-fixture.ts";
import {
  hasNonNeutralBorderOrRing, hasVisibleBorderOrRing, installCompiledBoardCss, isNeutralGreyColor, isSvgSpinning,
  readCompositedTextColors, readElementOwnBackgroundRgba, readRootTokenRgba, removeCompiledBoardCss, rgbaKey,
} from "./compiled-board-css-test-fixture.ts";
import { dotColors, installBoardCss, removeBoardCss, tokenColor } from "./status-dot-test-fixture.ts";

const NOW_MS = Date.parse("2026-12-23T12:00:00.000Z");
const MIN_MS = 60_000;
const PROJECT_ID = "local:m1:aaaaaaaaaaaaaaaa";
const DESKTOP_WIDTH = 1280;
const PHONE_WIDTH = 390;
const isoAgo = (minutes: number): string => new Date(NOW_MS - minutes * MIN_MS).toISOString();

function makeAgent(idSuffix: string, name: string, overrides: Readonly<Record<string, unknown>>): AgentSummary {
  const id = `m1:${idSuffix}`;
  return AgentSummarySchema.parse({
    id, terminalId: id, machineCode: "m1", machineLabel: null, projectId: PROJECT_ID, name,
    provider: "claude_code", status: "working", waitingKind: null, statusSince: isoAgo(60),
    lastActivityAt: isoAgo(3), waitingOn: null, anomaly: null, activity: "正在核对分页查询与列表排序",
    turnSeq: 2, conversationSeq: 2, parentTerminalId: null, roleLabel: "worker.simple", groupLabel: null,
    ...overrides,
  });
}

type RowCategory = "waiting" | "muted" | "error_quota" | "error_plain";
interface TableCase {
  readonly label: string; readonly category: RowCategory; readonly agent: AgentSummary;
  readonly rowMarkText: string | null; readonly headerMarkText: string | null;
}

const TABLE_CASES: readonly TableCase[] = [
  {
    label: "等你 · 要批准（卡在批准）", category: "waiting", rowMarkText: "卡在批准", headerMarkText: null,
    agent: makeAgent("t1", "工人：整理接口清单", {
      status: "waiting", waitingKind: "approval", statusSince: isoAgo(8), lastActivityAt: isoAgo(8),
      waitingOn: { kind: "owner", since: isoAgo(8) }, anomaly: { kind: "approval_stuck", since: isoAgo(8) }, activity: "准备运行测试校验改动",
    }),
  },
  {
    label: "等你 · 要批准（刚停下等批准）", category: "waiting", rowMarkText: null, headerMarkText: null,
    agent: makeAgent("t2", "工人：补充边界校验", {
      status: "waiting", waitingKind: "approval", statusSince: isoAgo(1), lastActivityAt: isoAgo(1),
      waitingOn: { kind: "owner", since: isoAgo(1) }, anomaly: null, activity: "准备写入测试夹具",
    }),
  },
  {
    label: "等你 · 要登录（卡在登录）", category: "waiting", rowMarkText: "卡在登录", headerMarkText: null,
    agent: makeAgent("t3", "工人：远端构建核对", {
      status: "waiting", waitingKind: "login", statusSince: isoAgo(12), lastActivityAt: isoAgo(12),
      waitingOn: { kind: "owner", since: isoAgo(12) }, anomaly: { kind: "approval_stuck", since: isoAgo(12) }, activity: null,
    }),
  },
  {
    label: "等你 · 要登录（刚停下等登录）", category: "waiting", rowMarkText: null, headerMarkText: null,
    agent: makeAgent("t4", "工人：远端凭证续期", {
      status: "waiting", waitingKind: "login", statusSince: isoAgo(1), lastActivityAt: isoAgo(1),
      waitingOn: { kind: "owner", since: isoAgo(1) }, anomaly: null, activity: null,
    }),
  },
  {
    label: "等你 · 要回答", category: "waiting", rowMarkText: null, headerMarkText: null,
    agent: makeAgent("t5", "负责人：排期与范围确认", {
      roleLabel: "lead", status: "waiting", waitingKind: "answer", statusSince: isoAgo(3), lastActivityAt: isoAgo(3),
      waitingOn: { kind: "owner", since: isoAgo(3) }, anomaly: null, activity: "确认是否保留旧字段兼容开关？",
    }),
  },
  {
    label: "停住", category: "muted", rowMarkText: "停住 35 分钟", headerMarkText: "停住 35 分钟",
    agent: makeAgent("t6", "工人：长跑回归套件", {
      status: "working", lastActivityAt: isoAgo(35), anomaly: { kind: "stalled", since: isoAgo(35) }, activity: "正在跑集成检查",
    }),
  },
  {
    label: "已完成待接手", category: "muted", rowMarkText: "已完成待接手", headerMarkText: "已完成待接手",
    agent: makeAgent("t7", "工人：汇总交付说明", {
      status: "idle", statusSince: isoAgo(45), lastActivityAt: isoAgo(45),
      anomaly: { kind: "done_idle", since: isoAgo(45) }, activity: "已写完说明等待负责人接手",
    }),
  },
  {
    label: "额度已满", category: "error_quota", rowMarkText: "额度已满", headerMarkText: "额度已满",
    agent: makeAgent("t8", "工人：批量压测任务", {
      status: "error", statusSince: isoAgo(5), lastActivityAt: isoAgo(5),
      anomaly: { kind: "quota_exhausted", since: isoAgo(5) }, activity: "Claude usage limit reached. Your limit will reset at 5pm.",
    }),
  },
  {
    label: "出错", category: "error_plain", rowMarkText: "命令退出码为 1，构建中断", headerMarkText: null,
    agent: makeAgent("t9", "工人：编译异常排查", {
      status: "error", statusSince: isoAgo(6), lastActivityAt: isoAgo(6), anomaly: null, activity: "命令退出码为 1，构建中断",
    }),
  },
];

afterEach(() => { cleanup(); removeCompiledBoardCss(); removeBoardCss(); });

function findLeafByText(root: ParentNode, text: string): HTMLElement {
  const match = [...root.querySelectorAll<HTMLElement>("*")].find(
    (el) => el.textContent.trim() === text && [...el.children].every((c) => c.textContent.trim() !== text),
  );
  if (match === undefined) throw new Error(`找不到文字「${text}」，当前内容：${root.textContent}`);
  return match;
}

function findLeafContainingText(root: ParentNode, text: string): HTMLElement {
  const match = [...root.querySelectorAll<HTMLElement>("*")].find(
    (el) => el.textContent.includes(text) && [...el.children].every((c) => !c.textContent.includes(text)),
  );
  if (match === undefined) throw new Error(`找不到含「${text}」的节点，当前内容：${root.textContent}`);
  return match;
}

async function mountSidebarRow(width: number, agent: AgentSummary, isSelected = false): Promise<HTMLElement> {
  cleanup();
  setViewport(width, 844);
  render(
    <section className="rounded-xl bg-bg-subtle p-1.5">
      <ul role="tree">
        <AgentRow
          locale="zh-CN" agent={agent} isSidebar referenceNowMs={NOW_MS} stallMinutes={20}
          isSelected={isSelected} tabIndex={0} onSelectAgent={() => undefined} onMarkReadAgent={() => undefined}
        />
      </ul>
    </section>,
  );
  installBoardCss();
  await installCompiledBoardCss();
  return screen.getByRole("treeitem");
}

async function mountHeader(agent: AgentSummary): Promise<HTMLElement> {
  cleanup();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MobileDrawerContext value={null}>
        <ConversationHeaderBar
          locale="zh-CN" agent={agent} referenceNowMs={NOW_MS} stallMinutes={20} manualTerminalMode={false}
          onToggleSessions={() => undefined} onToggleTerminalMode={() => undefined}
        />
      </MobileDrawerContext>
    </QueryClientProvider>,
  );
  installBoardCss();
  await installCompiledBoardCss();
  const header = document.querySelector("header");
  if (header === null) throw new Error("未找到对话页头 header");
  return header;
}

function assertSidebarRowMatchesCategory(row: HTMLElement, item: TableCase): void {
  const waitingBg = rgbaKey(readRootTokenRgba("--color-status-waiting-bg"));
  const waitingFg = rgbaKey(readRootTokenRgba("--color-status-waiting-fg"));
  const dangerBg = rgbaKey(readRootTokenRgba("--color-danger-bg"));
  const dangerFg = rgbaKey(readRootTokenRgba("--color-danger-fg"));
  const errorFg = rgbaKey(readRootTokenRgba("--color-status-error-fg"));
  const clearBg = "rgba(0,0,0,0)";
  const rowBg = rgbaKey(readElementOwnBackgroundRgba(row));
  expect.soft(hasVisibleBorderOrRing(row), `${item.label}：整行不描边、不套框`).toBe(false);

  const dot = row.querySelector("[data-status-dot]");
  expect.soft(dot, `${item.label}：存在状态彩点`).not.toBeNull();
  expect.soft(isSvgSpinning(dot?.querySelector("svg") ?? null), `${item.label}：小圆环不转`).toBe(false);

  const markEl = item.rowMarkText !== null ? findLeafByText(row, item.rowMarkText) : null;
  const markFg = markEl !== null ? rgbaKey(readCompositedTextColors(markEl).fg) : "";
  const markOwnBg = markEl !== null ? rgbaKey(readElementOwnBackgroundRgba(markEl)) : clearBg;
  if (item.category === "waiting") {
    expect.soft(rowBg, `${item.label}：整行用浅琥珀底`).toBe(waitingBg);
    expect.soft(dot !== null ? dotColors(dot) : [], `${item.label}：彩点用琥珀色`).toEqual([tokenColor("--color-status-waiting-fg")]);
    if (markEl !== null) {
      expect.soft(markFg, `${item.label}：标记用琥珀字，不用红字`).toBe(waitingFg);
      expect.soft(markOwnBg, `${item.label}：标记不用浅红底`).not.toBe(dangerBg);
    }
  } else if (item.category === "muted") {
    expect.soft(rowBg, `${item.label}：整行用平常透明底，不用琥珀或红底`).toBe(clearBg);
    if (markEl !== null) {
      expect.soft(isNeutralGreyColor(readCompositedTextColors(markEl).fg), `${item.label}：标记用灰字（实测 ${markFg}）`).toBe(true);
      expect.soft([waitingFg, dangerFg, errorFg], `${item.label}：标记不是琥珀或红`).not.toContain(markFg);
      expect.soft(isNeutralGreyColor(readElementOwnBackgroundRgba(markEl)), `${item.label}：标记底色不带琥珀或红`).toBe(true);
      expect.soft(hasNonNeutralBorderOrRing(markEl), `${item.label}：标记不带琥珀或红描边`).toBe(false);
    }
  } else if (item.category === "error_quota") {
    expect.soft(rowBg, `${item.label}：额度已满照旧浅红底`).toBe(dangerBg);
    expect.soft([dangerFg, errorFg], `${item.label}：额度已满标记照旧红字`).toContain(markFg);
  } else {
    expect.soft(rowBg, `${item.label}：普通出错行保持透明底`).toBe(clearBg);
    expect.soft(dot !== null ? dotColors(dot) : [], `${item.label}：出错彩点照旧红`).toContain(tokenColor("--color-status-error-fg"));
    expect.soft([dangerFg, errorFg], `${item.label}：出错说明字照旧红`).toContain(markFg);
  }
}

function assertHeaderMatchesCategory(header: HTMLElement, item: TableCase, sidebarMarkFg: string): void {
  const waitingFg = rgbaKey(readRootTokenRgba("--color-status-waiting-fg"));
  const dangerFg = rgbaKey(readRootTokenRgba("--color-danger-fg"));
  const errorFg = rgbaKey(readRootTokenRgba("--color-status-error-fg"));
  expect.soft(isSvgSpinning(header.querySelector('[role="group"] svg')), `${item.label}：页头小圆环不转`).toBe(false);
  const headerMark = screen.queryByTestId("conversation-header-waiting-or-anomaly");
  if (item.headerMarkText !== null) {
    expect.soft(headerMark?.textContent, `${item.label}：页头显示异常标记`).toBe(item.headerMarkText);
    if (headerMark === null) return;
    expect.soft(hasVisibleBorderOrRing(headerMark), `${item.label}：页头标记不描边`).toBe(false);
    const headerColors = readCompositedTextColors(headerMark);
    const headerMarkFg = rgbaKey(headerColors.fg);
    expect.soft(headerMarkFg, `${item.label}：页头标记与左栏同一个颜色`).toBe(sidebarMarkFg);
    if (item.category === "muted") {
      expect.soft(isNeutralGreyColor(headerColors.fg), `${item.label}：页头标记用灰字`).toBe(true);
      expect.soft([waitingFg, dangerFg, errorFg], `${item.label}：页头标记不用琥珀或红`).not.toContain(headerMarkFg);
      expect.soft(isNeutralGreyColor(readElementOwnBackgroundRgba(headerMark)), `${item.label}：页头标记底色不带琥珀`).toBe(true);
    } else {
      expect.soft([dangerFg, errorFg], `${item.label}：页头额度已满标记照旧红`).toContain(headerMarkFg);
    }
  } else if (item.category === "waiting") {
    expect.soft(rgbaKey(readCompositedTextColors(findLeafByText(header, "等你")).fg), `${item.label}：页头「等你」用琥珀字`).toBe(waitingFg);
  } else {
    expect.soft([dangerFg, errorFg], `${item.label}：页头「出错」照旧红字`).toContain(
      rgbaKey(readCompositedTextColors(findLeafByText(header, "出错")).fg),
    );
  }
}

describe("验收标准第 1 条（连同第 6 条埋错）：三类情形在电脑左栏、手机左栏与对话页头的底色、描边、标记颜色和圆环", () => {
  it("基线核对：平常正在干活的行（未停住）无描边、透明底，且左栏和页头的小圆环都在旋转", async () => {
    const activeWorker = makeAgent("t0", "工人：正常干活基线", { status: "working", lastActivityAt: isoAgo(2) });
    const desktopRow = await mountSidebarRow(DESKTOP_WIDTH, activeWorker);
    expect(rgbaKey(readElementOwnBackgroundRgba(desktopRow))).toBe("rgba(0,0,0,0)");
    expect(hasVisibleBorderOrRing(desktopRow)).toBe(false);
    expect(isSvgSpinning(desktopRow.querySelector("[data-status-dot] svg"))).toBe(true);
    await mountHeader(activeWorker);
    expect(isSvgSpinning(screen.getByRole("group", { name: "处理中" }).querySelector("svg"))).toBe(true);
  });

  it("验收标准第 1 条 · 电脑左栏 1280px：等你浅琥珀底配琥珀字、停住与待接手平常底配灰字、额度已满与出错照旧红，全部不描边且圆环不转", async () => {
    for (const item of TABLE_CASES) {
      assertSidebarRowMatchesCategory(await mountSidebarRow(DESKTOP_WIDTH, item.agent), item);
      const selectedRow = await mountSidebarRow(DESKTOP_WIDTH, item.agent, true);
      expect.soft(hasVisibleBorderOrRing(selectedRow), `${item.label}：选中时也不套异常描边框`).toBe(false);
    }
  });

  it("验收标准第 1 条 · 手机左栏 390px：两行画法下三类情形的底色、无描边、标记颜色与静止圆环同样成立", async () => {
    for (const item of TABLE_CASES) {
      assertSidebarRowMatchesCategory(await mountSidebarRow(PHONE_WIDTH, item.agent), item);
    }
  });

  it("验收标准第 1 条 · 对话页头：同一个标记跟左栏一个颜色，不描边，三类情形下页头小圆环都不转", async () => {
    for (const item of TABLE_CASES) {
      const sidebarRow = await mountSidebarRow(DESKTOP_WIDTH, item.agent);
      const sidebarMarkEl = item.rowMarkText !== null ? findLeafByText(sidebarRow, item.rowMarkText) : null;
      const sidebarMarkFg = sidebarMarkEl !== null ? rgbaKey(readCompositedTextColors(sidebarMarkEl).fg) : "";
      assertHeaderMatchesCategory(await mountHeader(item.agent), item, sidebarMarkFg);
    }
  });
});

describe("验收标准第 2 条：深色主题下停住灰字的对比度与辨识度", () => {
  it("验收标准第 2 条：电脑左栏、手机左栏与对话页头的停住灰字对比度不低于 4.5:1，且跟平常干活的行分得出来", async () => {
    const stalledAgent = makeAgent("t21", "工人：核对索引迁移脚本", {
      status: "working", lastActivityAt: isoAgo(35), anomaly: null, activity: "正在比对三张历史表的字段约束",
    });
    const normalAgent = makeAgent("t22", "工人：核对索引迁移脚本", {
      status: "working", lastActivityAt: isoAgo(3), anomaly: null, activity: "正在比对三张历史表的字段约束",
    });
    for (const width of [DESKTOP_WIDTH, PHONE_WIDTH] as const) {
      const stalledRow = await mountSidebarRow(width, stalledAgent);
      const { fg, contrast } = readCompositedTextColors(findLeafByText(stalledRow, "停住 35 分钟"));
      expect.soft(isNeutralGreyColor(fg), `${String(width)}px：停住标记是灰字`).toBe(true);
      expect.soft(contrast, `${String(width)}px：停住灰字对比度 >= 4.5`).toBeGreaterThanOrEqual(4.5);
      const nameFg = readCompositedTextColors(findLeafContainingText(stalledRow, "核对索引迁移脚本")).fg;
      expect.soft(Math.abs(relativeLuminance(nameFg) - relativeLuminance(fg)), "灰字与主标题有亮度层级差").toBeGreaterThan(0.1);
      expect.soft(isSvgSpinning(stalledRow.querySelector("[data-status-dot] svg")), "停住行圆环静止").toBe(false);

      const normalRow = await mountSidebarRow(width, normalAgent);
      expect.soft(normalRow.textContent).not.toContain("停住");
      expect.soft(isSvgSpinning(normalRow.querySelector("[data-status-dot] svg")), "平常行圆环在转").toBe(true);
    }
    const header = await mountHeader(stalledAgent);
    const headerColors = readCompositedTextColors(findLeafByText(header, "停住 35 分钟"));
    expect.soft(isNeutralGreyColor(headerColors.fg), "页头：停住标记是灰字").toBe(true);
    expect.soft(headerColors.contrast, "页头：停住灰字对比度 >= 4.5").toBeGreaterThanOrEqual(4.5);
  });
});
