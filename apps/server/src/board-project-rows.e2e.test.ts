import { expect, it } from "vitest";
import {
  COLLAPSED,
  expandedView,
  hasNumber,
  projectView,
  readSidebar,
  rowsOf,
  type SidebarState,
} from "./board-project-rows-sidebar-test-fixture.ts";
import {
  ALL_PROJECTS,
  ALPHA,
  BETA,
  GAMMA,
  withRowsBoard,
  type BoardLocale,
  type RowsBoard,
  type RowsProject,
} from "./board-project-rows-test-fixture.ts";
import { readMoreMenu } from "./testing/board-open-page-test-fixture.ts";

// #457 验收标准 1、3、7（真浏览器 + 假 herdr-core，1280px 宽，打开一个 AI 的对话后量左栏）。
// 标准 7 已按 #648 U11 / #771 更新：左栏移除 role=tablist / role=tab，底部单行五个入口排在所有项目行下方。

interface RowSummary {
  readonly rows: number;
  readonly oneLine: boolean | string;
  readonly hasName: boolean | string;
  readonly count: number | string;
  readonly waiting: number | string | null;
}

function summarizeRow(state: SidebarState, projectId: string, project: RowsProject, count: number, waiting: number | null): RowSummary {
  const rows = rowsOf(state, projectId);
  const row = rows[0];
  if (rows.length !== 1 || row === undefined) return { rows: rows.length, oneLine: "-", hasName: "-", count: "-", waiting: "-" };
  const shownMarks = row.marks;
  let seenWaiting: number | string | null = null;
  if (shownMarks.length > 0) {
    const mark = shownMarks[0];
    seenWaiting = shownMarks.length === 1 && mark !== undefined && mark.inRow && waiting !== null && hasNumber(mark.text, waiting)
      ? waiting
      : JSON.stringify(shownMarks);
  }
  return {
    rows: rows.length,
    oneLine: !row.shown ? "项目行看不见" : row.singleLine ? true : `折成多行：${row.text}`,
    hasName: row.text.includes(project) ? true : row.text,
    count: hasNumber(row.textOutsideMark, count) ? count : row.textOutsideMark,
    waiting: seenWaiting,
  };
}

it("#457 标准 1 一个项目一行：甲乙丙在左栏各恰好一行，行上有项目名和 AI 数（丙是终端数）；甲的行上等你 1 个、乙丙没有等你数；甲排第一", async () => {
  await withRowsBoard({ openByName: "alpha-lead" }, async ({ page, projectId }: RowsBoard) => {
    const expected: Record<RowsProject, RowSummary> = {
      [ALPHA]: { rows: 1, oneLine: true, hasName: true, count: 2, waiting: 1 },
      [BETA]: { rows: 1, oneLine: true, hasName: true, count: 3, waiting: null },
      [GAMMA]: { rows: 1, oneLine: true, hasName: true, count: 2, waiting: null },
    };
    const summaries = async (): Promise<Record<string, RowSummary>> => {
      const state = await readSidebar(page);
      return {
        [ALPHA]: summarizeRow(state, projectId(ALPHA), ALPHA, 2, 1),
        [BETA]: summarizeRow(state, projectId(BETA), BETA, 3, null),
        [GAMMA]: summarizeRow(state, projectId(GAMMA), GAMMA, 2, null),
      };
    };
    await expect.poll(summaries, {
      message: "每个项目恰好一个项目行（data-testid=project-row-<项目 id>），一行显示完；行上有名字、AI 数（丙是终端数）；等你数只在甲的行上、是 1",
      timeout: 5_000,
    }).toEqual(expected);

    const state = await readSidebar(page);
    expect(state.projectRows.map((row) => row.id).sort(), "左栏只有这三个项目行").toEqual(ALL_PROJECTS.map(projectId).sort());
    expect({ [BETA]: projectView(state, projectId(BETA), BETA), [GAMMA]: projectView(state, projectId(GAMMA), GAMMA) },
      "乙、丙（没打开对话的项目）在左栏只有项目行这一行：项目块里除了这一行，别的都看不见").toEqual({ [BETA]: COLLAPSED, [GAMMA]: COLLAPSED });
    const byTop = [...state.projectRows].sort((a, b) => a.top - b.top).map((row) => row.id);
    expect(byTop[0], "有 AI 等你的甲排第一").toBe(projectId(ALPHA));
  });
});

it("#457 标准 3 选中的看得见：打开乙里 beta-two 的对话后，乙是点开的，beta-two 的行是选中状态、在左栏里看得见", async () => {
  await withRowsBoard({ openByName: "beta-two" }, async ({ page, projectId }: RowsBoard) => {
    await expect.poll(async () => {
      const state = await readSidebar(page);
      const selected = state.terminals.filter((row) => row.selected);
      return {
        beta: projectView(state, projectId(BETA), BETA),
        selected: selected.map((row) => row.id),
        selectedShown: selected.map((row) => row.shown),
      };
    }, {
      message: "乙的项目行 aria-expanded=true、乙的 AI 行都看得见；左栏里 aria-selected=true 的只有 beta-two（m1:t5）这一行，它没被收起、没被滚出视野",
      timeout: 5_000,
    }).toEqual({ beta: expandedView(BETA), selected: ["m1:t5"], selectedShown: [true] });
  });
});

interface BottomEntriesSummary {
  readonly tabLists: number;
  readonly tabs: number;
  readonly bottomBars: number;
  readonly belowProjectRows: boolean;
  readonly entries: readonly { readonly text: string; readonly pressed: string | null; readonly shown: boolean; readonly disabled: boolean }[];
}

const EXPECTED_ZH = { bar: ["总览", "工单", "更多"], more: ["CI", "额度", "设备", "切换界面语言 中/EN"] } as const;
const EXPECTED_EN = { bar: ["Work", "Issues", "More"], more: ["CI", "Quota", "Devices", "Switch display language EN/ZH"] } as const;

function stripOverviewBadge(text: string): string {
  const match = /^(总览|Work) (?:(?:至少 |At least )?\d+|查不到|Unavailable)$/u.exec(text);
  return match?.[1] ?? text;
}

function summarizeBottomEntries(state: SidebarState): BottomEntriesSummary {
  const bar = state.bottomBars[0];
  if (state.bottomBars.length !== 1 || bar === undefined) {
    return {
      tabLists: state.tabLists,
      tabs: state.tabs,
      bottomBars: state.bottomBars.length,
      belowProjectRows: false,
      entries: [],
    };
  }
  const lastRowBottom = Math.max(...state.projectRows.map((row) => row.bottom));
  return {
    tabLists: state.tabLists,
    tabs: state.tabs,
    bottomBars: 1,
    belowProjectRows: state.projectRows.length > 0 && bar.shown && bar.top >= lastRowBottom - 0.5,
    entries: bar.entries.map((entry, index) => (index === 0 ? { ...entry, text: stripOverviewBadge(entry.text) } : entry)),
  };
}

it("#457 标准 7 底部入口（按 #648 U11 / #771 / #1843 更新，真浏览器）：左栏移除 role=tablist/tab，所有项目行下方有一排底部入口「总览、工单、更多」，可见且未禁用；CI、额度、设备、语言切换在「更多」里", async () => {
  const checked: BoardLocale[] = [];
  for (const locale of ["zh-CN", "en"] as const) {
    const labels = locale === "zh-CN" ? EXPECTED_ZH : EXPECTED_EN;
    await withRowsBoard({ locale, openByName: "alpha-lead" }, async ({ page }: RowsBoard) => {
      await expect.poll(async () => summarizeBottomEntries(await readSidebar(page)), {
        message: `${locale}：左栏无 role=tablist/tab，底部一排「总览、工单、更多」排在所有项目行下方`,
        timeout: 5_000,
      }).toEqual({
        tabLists: 0,
        tabs: 0,
        bottomBars: 1,
        belowProjectRows: true,
        entries: labels.bar.map((text) => ({ text, pressed: "false", shown: true, disabled: false })),
      });
      expect(await readMoreMenu(page), `${locale}：「更多」里的入口`).toEqual(labels.more);
    });
    checked.push(locale);
  }
  expect(checked, "中英文界面都量过").toEqual(["zh-CN", "en"]);
});
