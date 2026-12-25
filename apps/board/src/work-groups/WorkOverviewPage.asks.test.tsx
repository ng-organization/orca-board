// @vitest-environment happy-dom
// 验收测试：#1419 进度总览页面和词条里新增的「要操作」「没记答复」和「升级前留下 N 件，是否已回答查不到」。
// 口径见 #1419 正文与交接留言；用 WorkOverviewSchema.parse 运行时构造，新契约字段未加时在运行时变红而不阻塞类型检查。
import { contractParts } from "@orca-board/contract";
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  ORCA, block, countOf, issue, jumpButton, minutesAgo, renderPage, row, textOf, type WorkOverview,
} from "./work-overview-test-fixture.ts";

const { WorkOverviewSchema } = contractParts["work-groups/overview"].values;
const EMPTY_BLOCK = { status: "ok", items: [], gaps: [], unrecordedCount: 0 };

function buildOverview(waitingItems: readonly Record<string, unknown>[], beforeUpdate: readonly Record<string, unknown>[] = []): WorkOverview {
  return WorkOverviewSchema.parse({
    generatedAt: minutesAgo(1),
    waiting: { status: "ok", items: waitingItems, beforeUpdate, gaps: [], unrecordedCount: 0 },
    inProgress: EMPTY_BLOCK,
    queued: EMPTY_BLOCK,
    justMerged: EMPTY_BLOCK,
  });
}

function askItem(id: string, fields: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id,
    kind: "answer",
    unrecorded: false,
    question: "默认问题",
    issue: issue(1419, "进度总览接上要你定"),
    agentName: "负责人",
    since: minutesAgo(25),
    target: { type: "agent", agentId: "m1:t_liaison" },
    ...fields,
  };
}

function legacyItem(id: string, question: string, minutes: number): Record<string, unknown> {
  return { id, question, since: minutesAgo(minutes) };
}

function hasAmberClass(root: HTMLElement): boolean {
  return [root, ...root.querySelectorAll("*")].some((node) => (node.getAttribute("class") ?? "").includes("status-waiting"));
}

afterEach(() => {
  cleanup();
});

it("要操作（kind=act）显示「要操作」，没记答复（unrecorded=true）显示「没记答复」，都算进等你定并点亮琥珀色", async () => {
  const { user, onOpenAgent } = renderPage(buildOverview([
    askItem("report/a_1", { kind: "answer", unrecorded: false, question: "常规要回答" }),
    askItem("report/a_2", { kind: "act", unrecorded: false, question: "需要手动登录", issue: issue(1420, "登录") }),
    askItem("report/a_3", { kind: "answer", unrecorded: true, question: "单子做完了忘了记答复", issue: issue(1421, "忘了记") }),
    askItem("report/a_4", { kind: "act", unrecorded: true, question: "要操作且没记答复", issue: issue(1422, "操作忘记") }),
  ]));

  expect(countOf("等你定")).toBe("4");
  expect([hasAmberClass(block("等你定")), hasAmberClass(jumpButton("等你定"))]).toEqual([true, true]);
  expect(row("等你定", issue(1420, "登录")).textContent).toContain("要操作");
  expect(row("等你定", issue(1421, "忘了记")).textContent).toContain("没记答复");
  expect(row("等你定", issue(1422, "操作忘记")).textContent).toContain("没记答复");

  await user.click(row("等你定", issue(1420, "登录")));
  expect(onOpenAgent).toHaveBeenCalledWith("m1:t_liaison");
});

it("升级前留下 0 件时不显示那一行", () => {
  renderPage(buildOverview([askItem("report/a_1", { question: "还在等" })], []));
  expect(textOf("等你定")).not.toContain("升级前留下");
});

it("升级前留下 N 件：默认收着、不算进数、排在列表下面；点开看到每条原话和时间，再点收起", async () => {
  const { user } = renderPage(buildOverview(
    [askItem("report/a_1", { question: "还在等的新问题" })],
    [
      legacyItem("report/old_1", "升级前旧问题甲", 120),
      legacyItem("report/old_2", "升级前旧问题乙", 180),
    ],
  ));

  expect(countOf("等你定")).toBe("1");
  const summaryText = "升级前留下 2 件，是否已回答查不到";
  const textCollapsed = textOf("等你定");
  expect(textCollapsed).toContain(summaryText);
  expect(textCollapsed.indexOf(summaryText)).toBeGreaterThan(textCollapsed.indexOf("还在等的新问题"));
  expect(textCollapsed).not.toContain("升级前旧问题甲");
  expect(textCollapsed).not.toContain("升级前旧问题乙");

  const toggle = within(block("等你定")).getByRole("button", { name: new RegExp(summaryText, "u") });
  await user.click(toggle);

  const textExpanded = textOf("等你定");
  expect(textExpanded).toContain("升级前旧问题甲");
  expect(textExpanded).toContain("升级前旧问题乙");
  expect(textExpanded).toMatch(/2 小时前|3 小时前|\d{1,2}:\d{2}/u);
  expect(textExpanded).not.toContain("T0");

  await user.click(toggle);
  expect(textOf("等你定")).not.toContain("升级前旧问题甲");
});

it("只有升级前留下的旧条目时：数仍为 0，不点亮琥珀色，照写「暂无等你定的事」，下面跟那一行", () => {
  renderPage(buildOverview([], [legacyItem("report/old_1", "只有旧条目", 90)]));
  expect(countOf("等你定")).toBe("0");
  expect([hasAmberClass(block("等你定")), hasAmberClass(jumpButton("等你定"))]).toEqual([false, false]);
  const text = textOf("等你定");
  expect(text).toContain("暂无等你定的事");
  expect(text).toContain("升级前留下 1 件，是否已回答查不到");
  expect(text.indexOf("升级前留下 1 件，是否已回答查不到")).toBeGreaterThan(text.indexOf("暂无等你定的事"));
});

it("英文界面：要操作显示 Action，升级前留下写固定英文，展开前后都不出现中文", async () => {
  const { container, user } = renderPage(
    buildOverview(
      [
        askItem("report/a_1", { kind: "act", unrecorded: false, question: "Sign in to staging", issue: issue(1420, "Sign in", ORCA), agentName: "Lead" }),
        askItem("report/a_2", { kind: "answer", unrecorded: true, question: "Old decision without recorded answer", issue: issue(1421, "Unrecorded", ORCA), agentName: "Lead" }),
      ],
      [
        legacyItem("report/old_1", "Legacy prompt one", 120),
        legacyItem("report/old_2", "Legacy prompt two", 180),
      ],
    ),
    { locale: "en" },
  );

  const summary = "2 from before the update, answer status unavailable";
  expect(container.textContent).toContain("Action");
  expect(container.textContent).toContain(summary);
  expect(container.textContent).not.toContain("Legacy prompt one");

  const collapsedHtml = container.innerHTML;
  await user.click(screen.getByRole("button", { name: new RegExp(summary, "u") }));
  expect(container.textContent).toContain("Legacy prompt one");
  expect(container.textContent).toContain("Legacy prompt two");
  expect(`${collapsedHtml}${container.innerHTML}`.match(/[\p{Script=Han}，。：「」]+/gu) ?? []).toEqual([]);
});
