// @vitest-environment happy-dom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  LONG_FILE_NAME, ORCA, PRACTICE, STAGES, doing, found, idleChild, issue, listedNumbers, overview, progress, renderPage, row,
  split, startedChild, textOf, type InProgressItem, type WorkOverview,
} from "./work-overview-test-fixture.ts";

// #1348「在做」这一块：步骤和时长、大单拆成几张、展开和收起（鼠标、键盘、来了新数据）。

const ASKPASS = issue(1189, "askpass,board: 本机受控命令一次性密码审批卡（Agent 零接触密码明文）");
const STORE = issue(1217, "密码审批（1189-1）：后台密码请求、纯内存 60 秒过期与本机私有 socket");
const COMMANDS = issue(1218, "密码审批（1189-2）：orca sudo 和 askpass 命令");
const CARD = issue(1219, "密码审批（1189-3）：审批卡组件，电脑和手机");
const WIRING = issue(1220, "密码审批（1189-4）：接线与端到端，接口登记和看板挂卡");
const FLAKY = issue(1088, `偶发失败：${LONG_FILE_NAME}`);
/** 五张小单，一张已经合入（不在列表里），两张在做，两张没开工。 */
const BIG = split(ASKPASS, 5, [
  startedChild(STORE, progress("reviewing", 24)), startedChild(COMMANDS, progress("write_tests", 22)), idleChild(CARD, 1218), idleChild(WIRING, null),
]);
const CHILD_NUMBERS = [1217, 1218, 1219, 1220];
const EXPAND = "展开 #1189 的小单";
const COLLAPSE = "收起 #1189 的小单";
const arrow = (name: string): HTMLElement => screen.getByRole("button", { name });
const inProgress = (...items: InProgressItem[]): WorkOverview => overview({ inProgress: found(items) });

afterEach(() => {
  cleanup();
});

/** 先认长的：「等审查」里也有「审查」。 */
const STEP_WORDS = ["PR 已关闭", "等审查", "等验收", "等合并", "合并中", "被踢出", "写测试", "写代码", "拆单", "审查", "验收"];
const STEPS = {
  breakdown: "拆单", write_tests: "写测试", coding: "写代码", awaiting_review: "等审查", reviewing: "审查", awaiting_judge: "等验收",
  judging: "验收", awaiting_merge: "等合并", merging: "合并中", ejected: "被踢出", pr_closed: "PR 已关闭",
} as const satisfies Record<NonNullable<InProgressItem["progress"]>["stage"], string>;

it("第 4 条 十一种步骤各写各的字", async () => {
  const rows = STAGES.map((stage, index) => ({ stage, ref: issue(1300 + index, "看板左栏：刚起的 AI 先掉进「其他」，过几分钟才归到项目") }));
  const { user } = renderPage(inProgress(...rows.map(({ stage, ref }) => doing(ref, progress(stage, 17)))));
  await user.click(screen.getByRole("button", { name: "再显示 3 张" }));
  const shown = rows.map(({ stage, ref }) => {
    const text = row("在做", ref).textContent;
    return [stage, STEP_WORDS.find((word) => text.includes(word))];
  });
  expect(Object.fromEntries(shown)).toEqual(STEPS);
});

it.each<{ readonly name: string; readonly item: InProgressItem; readonly shown: RegExp }>([
  { name: "准的", item: doing(FLAKY, progress("coding", 56)), shown: /(?<!至少\s*)56 分钟/u },
  { name: "不准的写「至少」", item: doing(FLAKY, progress("coding", 41, "no_later_than")), shown: /至少 41 分钟/u },
  { name: "不准的、过了一小时也写「至少」", item: doing(FLAKY, progress("coding", 134, "no_later_than")), shown: /至少 2 小时 14 分钟/u },
  { name: "查不到的写「时长查不到」", item: doing(FLAKY, progress("coding", null, "unknown")), shown: /时长查不到/u },
])("第 4、9 条 这一步多久了：$name", ({ item, shown }) => {
  renderPage(inProgress(item));
  const text = row("在做", FLAKY).textContent;
  expect(text).toMatch(shown);
  expect(/分钟/u.test(text), "查不到时不许再编一个时长").toBe(item.progress?.since !== null);
});

it("第 4 条 每行写哪个项目；单名、项目名查不到时照列单号，不拿项目编号顶替", async () => {
  const unknown = { ...issue(1195, null), projectId: "repo:00000000000000aa", projectName: null };
  const practice = issue(58, "练习项目：导入 2 万行表格时进度条停在 99%，导完也不消失", PRACTICE);
  const { user, onOpenIssue } = renderPage(inProgress(doing(FLAKY, progress("coding", 12)), doing(practice, progress("coding", 7)), doing(unknown, progress("coding", 3))));
  expect(row("在做", FLAKY).textContent).toContain("orca-board");
  expect(row("在做", practice).textContent).toContain("practice-app");
  expect(row("在做", unknown).textContent).toContain("写代码");
  expect(textOf("在做")).not.toMatch(/null|undefined|repo:/u);

  await user.click(row("在做", practice));
  expect(onOpenIssue.mock.calls).toEqual([[{ projectId: PRACTICE, number: 58 }]]);
});

it("第 4 条 大单写「拆成 N 张，在做 M 张」，点箭头展开、再点收起，展开不会跳走", async () => {
  const { user, onOpenAgent, onOpenIssue } = renderPage(inProgress(BIG, doing(FLAKY, progress("coding", 12))));
  expect(row("在做", ASKPASS).textContent).toContain("拆成 5 张，在做 2 张");
  expect(listedNumbers("在做"), "默认收着").toEqual([1189, 1088]);
  expect(arrow(EXPAND).getAttribute("aria-expanded")).toBe("false");

  await user.click(arrow(EXPAND));
  expect(listedNumbers("在做")).toEqual([1189, ...CHILD_NUMBERS, 1088]);
  expect(arrow(COLLAPSE).getAttribute("aria-expanded")).toBe("true");
  expect(row("在做", STORE).textContent).toMatch(/审查.*24 分钟/u);
  expect(row("在做", COMMANDS).textContent).toMatch(/写测试.*22 分钟/u);
  expect(row("在做", CARD).textContent).toContain("等同组的 #1218 做完");
  expect(row("在做", WIRING).textContent).toContain("在等什么查不到");

  await user.click(arrow(COLLAPSE));
  expect(listedNumbers("在做")).toEqual([1189, 1088]);
  expect([...onOpenAgent.mock.calls, ...onOpenIssue.mock.calls], "箭头只管展开收起").toEqual([]);
});

it("第 4 条 点大单的单名去大单的工单详情，点小单去小单的；没拆小单的没有箭头", async () => {
  const { user, onOpenIssue } = renderPage(inProgress(BIG, doing(FLAKY, progress("coding", 12))));
  expect(screen.getAllByRole("button", { name: /的小单$/u })).toEqual([arrow(EXPAND)]);
  await user.click(row("在做", ASKPASS));
  expect(listedNumbers("在做"), "点单名不展开").toEqual([1189, 1088]);
  await user.click(arrow(EXPAND));
  await user.click(row("在做", CARD));
  expect(onOpenIssue.mock.calls).toEqual([[{ projectId: ORCA, number: 1189 }], [{ projectId: ORCA, number: 1219 }]]);
});

it("怎么算成功：用键盘也能展开和收起，焦点留在箭头上", async () => {
  const { user } = renderPage(inProgress(BIG));
  arrow(EXPAND).focus();
  await user.keyboard("{Enter}");
  expect(listedNumbers("在做")).toEqual([1189, ...CHILD_NUMBERS]);
  expect(document.activeElement).toBe(arrow(COLLAPSE));
  await user.keyboard(" ");
  expect(listedNumbers("在做")).toEqual([1189]);
  expect(document.activeElement).toBe(arrow(EXPAND));
});

it("怎么算成功：展开以后来了新数据，换了位置、换了小单，还是展开的；别的项目同号的大单不跟着展开", async () => {
  const sameNumber = split(issue(1189, "练习项目：同一个单号的另一张大单", PRACTICE), 1, [startedChild(issue(60, "练习项目：导出表格", PRACTICE), progress("coding", 2))]);
  const { user, update } = renderPage(inProgress(BIG));
  await user.click(arrow(EXPAND));

  const next = split(ASKPASS, 6, [startedChild(CARD, progress("coding", 1)), idleChild(WIRING, 1219)]);
  update(inProgress(sameNumber, doing(FLAKY, progress("coding", 12)), next), { isRefreshing: true });
  expect(listedNumbers("在做")).toEqual([1189, 1088, 1189, 1219, 1220]);
  expect(row("在做", ASKPASS).textContent).toContain("拆成 6 张，在做 1 张");
});

it("第 4 条 大单一张小单都没开工时写「在做 0 张」", () => {
  renderPage(inProgress(split(ASKPASS, 3, [idleChild(CARD, 1218), idleChild(WIRING, null)])));
  expect(row("在做", ASKPASS).textContent).toContain("拆成 3 张，在做 0 张");
});
