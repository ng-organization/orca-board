// @vitest-environment happy-dom
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  NOW_MS, block, buttonIn, countOf, doing, found, gap, githubGap, idleChild, issue, lost, merged, minutesAgo, numberedIssues, overview, progress, renderPage, row,
  split, startedChild, textOf, waiting,
} from "./work-overview-test-fixture.ts";

// #1348 验收测试写完以后才定的口径（第三、四条补充留言），和验收没管到的几个边角。

const TREE = issue(1194, "手机看板：键盘弹出后一打字，背后的对话内容会往下跳");

afterEach(() => {
  cleanup();
});

it.each(["timeout", "failed"] as const)("GitHub 超时、失败都写「GitHub 连不上」（%s）", (reason) => {
  renderPage(overview({ waiting: found([], [githubGap(reason)]) }));
  expect(textOf("等你定")).toContain("GitHub 连不上，等你核对的单查不到，这里可能不全");
});

it("GitHub 的另外几种原因用现成的那句，去掉句尾句号", () => {
  renderPage(overview({ inProgress: found([], [githubGap("gh_not_found")]) }));
  expect(textOf("在做")).toContain("本机没装 gh，装上后刷新，哪些是同一张大单可能认不全");
});

it("等你定三个来源全断：几个原因都写，一样的只写一次", () => {
  renderPage(overview({ waiting: lost(gap("terminals"), gap("inbox"), githubGap("timeout"), githubGap("failed")) }));
  expect(textOf("等你定")).toContain("查不到 · 终端状态没连上 · 收件箱读不出来 · GitHub 连不上重试");
});

it("最近完成只缺一部分：写哪里不全，数字写「至少 N」；一条都没有时也不写「暂无」", () => {
  const { update } = renderPage(overview({ justMerged: found([merged(TREE, 21), merged(issue(1158, "看板对话页"), null)], [gap("journal")]) }));
  expect(countOf("最近完成")).toBe("至少 2");
  expect(textOf("最近完成")).toContain("流水账有一部分读不出来，这里可能不全");
  expect(row("最近完成", issue(1158, "看板对话页")).textContent).toContain("合入时间查不到");
  update(overview({ justMerged: found([], [gap("journal")]) }));
  expect(countOf("最近完成")).toBe("至少 0");
  expect(textOf("最近完成")).not.toContain("暂无合入的工单");
});

it("等你定查得到零条又缺来源时，标题和数字不亮琥珀色", () => {
  renderPage(overview({ waiting: found([], [gap("inbox")]) }));
  expect(screen.getByRole("heading", { name: "等你定" }).className).not.toContain("status-waiting");
});

it("时间不准、又不到一分钟的写「时长查不到」；满一分钟起写「至少」", () => {
  const data = overview({ inProgress: found([doing(TREE, progress("coding", 0, "no_later_than"))]) });
  const { update } = renderPage(data);
  expect(row("在做", TREE).textContent).toContain("时长查不到");
  expect(row("在做", TREE).textContent).not.toMatch(/至少|分钟/u);
  update(data, { nowMs: NOW_MS + 60_000 });
  expect(row("在做", TREE).textContent).toContain("至少 1 分钟");
});

it("来源齐、只是有几笔没记上：数字写「至少 N」，零条写「至少 0」、不写「暂无」；都记上了才写 0 和「暂无」", () => {
  const { update } = renderPage(overview({ inProgress: found([doing(TREE, progress("coding", 9))], [], 2), justMerged: found([], [], 2) }));
  expect([countOf("在做"), countOf("最近完成")]).toEqual(["至少 1", "至少 0"]);
  expect(textOf("最近完成")).toContain("可能不全 · 有 2 笔没记上");
  expect(textOf("最近完成")).not.toContain("暂无合入的工单");
  update(overview({}));
  expect([countOf("在做"), countOf("最近完成")]).toEqual(["0", "0"]);
  expect(textOf("最近完成")).toContain("最近 24 小时暂无合入的工单");
});

it("没记上和缺来源写在同一个提示框里，共用一个「重试」；只有没记上时不放「重试」", () => {
  const { update } = renderPage(overview({ inProgress: found([doing(TREE, progress("coding", 9))], [gap("terminals"), gap("journal")], 2) }));
  const notices = within(block("在做")).getAllByRole("status");
  expect(notices.map((notice) => [...notice.querySelectorAll("p")].map((line) => line.textContent))).toEqual([
    ["可能不全 · 有 2 笔没记上", "排队的情况查不到，这里可能不全", "最近完成的情况查不到，这里可能不全"],
  ]);
  expect(within(block("在做")).getAllByRole("button", { name: "重试" })).toHaveLength(1);
  update(overview({ inProgress: found([doing(TREE, progress("coding", 9))], [], 2) }));
  expect(within(block("在做")).getAllByRole("status")).toHaveLength(1);
  expect(buttonIn("在做", "重试")).toBeNull();
});

it("大单的总数照接口给的写，列出来的小单比总数多也不倒推", () => {
  const children = numberedIssues(3, 1300, "密码审批：审批卡组件").map((ref) => startedChild(ref, progress("coding", 4)));
  renderPage(overview({ inProgress: found([split(TREE, 2, [...children, idleChild(issue(1400, "密码审批：接线"), null)])]) }));
  expect(row("在做", TREE).textContent).toContain("拆成 2 张，在做 3 张");
});

it("要核对的那句话就是单名时只写一遍", () => {
  renderPage(overview({ waiting: found([waiting("agent/m1:t_1", { question: TREE.title, issue: TREE, since: minutesAgo(5) })]) }));
  expect(textOf("等你定").split("键盘弹出后").length - 1).toBe(1);
});

it("点「再显示 N 张」以后，焦点到新露出来的第一张", async () => {
  const refs = numberedIssues(9, 1300, "编排：写代码队列");
  const { user } = renderPage(overview({ justMerged: found(refs.map((ref) => merged(ref, 9))) }));
  await user.click(screen.getByRole("button", { name: "再显示 3 张" }));
  expect(block("最近完成").contains(document.activeElement)).toBe(true);
  expect(document.activeElement?.textContent).toContain("#1306");
});
