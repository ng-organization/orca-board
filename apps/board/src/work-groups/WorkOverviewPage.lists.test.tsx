// @vitest-environment happy-dom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  LONG_FILE_NAME, ORCA, PRACTICE, buttonIn, countOf, doing, found, gap, githubGap, issue, listedNumbers, merged, numberedIssues, overview, progress, queued,
  renderPage, row, sentencesIn, textOf, type WaitingItem, type WorkOverview,
} from "./work-overview-test-fixture.ts";

// #1348 排队中、最近完成两块写什么，缺来源时怎么写，和三块各自的「再显示 N 张」。

const TREE = issue(1194, "手机看板：键盘弹出后一打字，背后的对话内容会往下跳");
const LOCKED = issue(1086, `偶发失败：${LONG_FILE_NAME}`, PRACTICE);

afterEach(() => {
  cleanup();
});

it("第 5 条 排队中写在等什么；接口说不知道的写「在等什么查不到」；点一行去工单详情", async () => {
  const { user, onOpenIssue } = renderPage(overview({ queued: found([queued(TREE, 1193), queued(LOCKED, null)]) }));
  expect(row("排队中", TREE).textContent).toContain("等同组的 #1193 做完");
  expect(row("排队中", LOCKED).textContent).toContain("在等什么查不到");
  expect(row("排队中", LOCKED).textContent).not.toContain("等同组的");

  await user.click(row("排队中", LOCKED));
  expect(onOpenIssue.mock.calls).toEqual([[{ projectId: PRACTICE, number: 1086 }]]);
});

const QUEUE_LOST = "排队的情况查不到，这里可能不全";
const MERGED_LOST = "最近完成的情况查不到，这里可能不全";
const PROGRESS_LOST = "在做的情况查不到，这里可能不全";
const DEVICES_LOST = "有的设备没连上，它们排着的单查不到，这里可能不全";
/** 前面是 GitHub 的原因，跟「等你定」那块同一种写法。 */
const FAMILY_LOST = "哪些是同一张大单可能认不全";
const SENTENCES = [QUEUE_LOST, MERGED_LOST, PROGRESS_LOST, DEVICES_LOST, FAMILY_LOST];
const GITHUB_GAPS = [githubGap("timeout"), githubGap("timeout", PRACTICE)];
const CASES: readonly { readonly name: string; readonly gaps: Parameters<typeof found>[1]; readonly shown: readonly string[] }[] = [
  { name: "在做", gaps: [gap("terminals")], shown: [QUEUE_LOST] },
  { name: "在做", gaps: [gap("journal")], shown: [MERGED_LOST] },
  { name: "在做", gaps: [gap("terminals", ORCA), gap("terminals", PRACTICE), gap("journal"), ...GITHUB_GAPS], shown: [QUEUE_LOST, MERGED_LOST, FAMILY_LOST] },
  { name: "排队中", gaps: [gap("journal")], shown: [PROGRESS_LOST] },
  { name: "排队中", gaps: [gap("terminals")], shown: [DEVICES_LOST] },
  { name: "排队中", gaps: [gap("journal"), gap("terminals", ORCA), gap("terminals", PRACTICE), ...GITHUB_GAPS], shown: [PROGRESS_LOST, DEVICES_LOST, FAMILY_LOST] },
];
const withGaps = (name: string, count: number, gaps: Parameters<typeof found>[1]): WorkOverview => name === "在做"
  ? overview({ inProgress: found([doing(TREE, progress("coding", 9))].slice(0, count), gaps) })
  : overview({ queued: found([queued(TREE, 1193)].slice(0, count), gaps) });

it.each(CASES)("第 9 条 $name 缺来源：查得到的照列，数字写「至少 N」，块顶上写 $shown，各写一次", ({ name, gaps, shown }) => {
  renderPage(withGaps(name, 1, gaps));
  expect(countOf(name)).toBe("至少 1");
  expect(sentencesIn(name, SENTENCES)).toEqual(shown);
  const text = textOf(name);
  expect(shown.filter((sentence) => text.indexOf(sentence) > text.indexOf("#1194")), "写在单子前面").toEqual([]);
});

it.each([["等你定", "暂无等你定的事"], ["在做", "暂无在做的工单"], ["排队中", "暂无排队中的工单"]])("第 9 条 %s 缺来源、查得到的又是零条：不能写成「%s」", (name, emptyText) => {
  renderPage(name === "等你定" ? overview({ waiting: found<WaitingItem>([], [gap("inbox")]) }) : withGaps(name, 0, [gap("terminals")]));
  expect(countOf(name)).toBe("至少 0");
  expect(textOf(name)).toContain("这里可能不全");
  expect(textOf(name)).not.toContain(emptyText);
});

it("第 6 条 最近完成写多久前合入，查不到就写查不到；点一行去工单详情", async () => {
  const unknownTime = issue(1174, "手机看板：修复 iOS 原生选字吞掉松手事件导致底部引用条锁死不出与段末选区误判");
  const { user, onOpenIssue } = renderPage(overview({ justMerged: found([merged(TREE, 21), merged(LOCKED, 185), merged(unknownTime, null)]) }));
  expect(row("最近完成", TREE).textContent).toContain("21 分钟前");
  expect(row("最近完成", LOCKED).textContent).toContain("3 小时前");
  expect(row("最近完成", unknownTime).textContent).toContain("查不到");
  expect(row("最近完成", unknownTime).textContent).not.toMatch(/刚刚|前/u);

  await user.click(row("最近完成", TREE));
  expect(onOpenIssue.mock.calls).toEqual([[{ projectId: ORCA, number: 1194 }]]);
});

const refsOf = (count: number): ReturnType<typeof numberedIssues> => numberedIssues(count, 1300, "编排：写代码队列、按项目选干法和工人 AI 程序、配置只认一份");
const numbers = (count: number): number[] => refsOf(count).map((ref) => ref.number);
const MORE = /再显示/u;
const BLOCKS: readonly [name: string, limit: number, withCount: (count: number) => WorkOverview][] = [
  ["在做", 8, (count) => overview({ inProgress: found(refsOf(count).map((ref) => doing(ref, progress("coding", 9)))) })],
  ["排队中", 4, (count) => overview({ queued: found(refsOf(count).map((ref) => queued(ref, null))) })],
  ["最近完成", 6, (count) => overview({ justMerged: found(refsOf(count).map((ref) => merged(ref, 9))) })],
];

it.each(BLOCKS)("第 7 条 %s：到 %i 张、只多一张都直接显示；多两张起收进「再显示 N 张」，点了全列出来", async (name, limit, withCount) => {
  const { user, update } = renderPage(withCount(limit));
  for (const count of [limit, limit + 1]) {
    update(withCount(count));
    expect(listedNumbers(name)).toEqual(numbers(count));
    expect(buttonIn(name, MORE)).toBeNull();
  }

  update(withCount(limit + 2));
  expect(listedNumbers(name)).toEqual(numbers(limit));
  await user.click(screen.getByRole("button", { name: "再显示 2 张" }));
  expect(listedNumbers(name)).toEqual(numbers(limit + 2));
  expect(buttonIn(name, MORE)).toBeNull();
});

it.each(BLOCKS)("怎么算成功：%s 的「再显示 N 张」用键盘也能点，来了新数据还是全列着", async (name, limit, withCount) => {
  const { user, update } = renderPage(withCount(limit + 5));
  screen.getByRole("button", { name: "再显示 5 张" }).focus();
  await user.keyboard("{Enter}");
  expect(listedNumbers(name)).toEqual(numbers(limit + 5));

  update(withCount(limit + 6), { isRefreshing: true });
  expect(listedNumbers(name)).toEqual(numbers(limit + 6));
});

it("第 7 条 三块各收各的：展开排队中，在做和最近完成还收着", async () => {
  const refs = refsOf(10);
  const { user } = renderPage(overview({
    inProgress: found(refs.map((ref) => doing(ref, progress("coding", 9)))),
    queued: found(refs.map((ref) => queued(ref, null))),
    justMerged: found(refs.map((ref) => merged(ref, 9))),
  }));
  expect(screen.getAllByRole("button", { name: MORE }).map((button) => button.textContent)).toEqual(["再显示 2 张", "再显示 6 张", "再显示 4 张"]);
  await user.click(screen.getByRole("button", { name: "再显示 6 张" }));
  expect([listedNumbers("在做"), listedNumbers("排队中"), listedNumbers("最近完成")].map((list) => list.length)).toEqual([8, 10, 6]);
});
