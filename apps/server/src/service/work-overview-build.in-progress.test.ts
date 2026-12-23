// 验收测试：#1347「在做」怎么写哪一步、怎么排、大单小单怎么合成一行。纯函数，手摆来源；口径见 #1347 的正文和四条留言。
import { expect, it } from "vitest";
import { z } from "zod";
import {
  buildOverview, down, gapOf, info, issueRef, mergedEntry, mergedOf, numbersOf, ok, okBlock, openIssue, openOf, progressOf, queueOf,
  type Fields, type Overview,
} from "./work-overview-build-test-fixture.ts";

const PARENT_TITLE = "把几乎每张单都要改的公共文件拆开，让单子能同时做";
const titleOf = (number: number): string => `第 ${String(number)} 张：接口写在自己的小文件里（contract parts），不用再改公共文件`;

/** 大单 200 带这几张小单；`closed` 里的在 GitHub 上已经关了。 */
const family = (children: readonly number[], closed: readonly number[] = []): Fields => ok([
  info(200, PARENT_TITLE, { childNumbers: children }),
  ...children.map((number) => info(number, titleOf(number), { parentNumber: 200, closed: closed.includes(number) })),
]);
/** 不止一层的单：每张大单带哪几张，名字都照 titleOf；`missing` 里的只有别人提到它，自己查不到。 */
function tree(parents: Readonly<Record<number, readonly number[]>>, { closed = [], missing = [] }: { closed?: readonly number[]; missing?: readonly number[] } = {}): Fields {
  const links = Object.entries(parents).map(([parent, children]) => ({ parent: Number(parent), children }));
  const numbers = new Set(links.flatMap(({ parent, children }) => [parent, ...children]));
  return ok([...numbers].filter((number) => !missing.includes(number)).map((number) => info(number, titleOf(number), {
    parentNumber: links.find(({ children }) => children.includes(number))?.parent ?? null,
    childNumbers: links.find(({ parent }) => parent === number)?.children ?? [],
    closed: closed.includes(number),
  })));
}
const plainRow = (number: number, step: Parameters<typeof progressOf>[0], title: string | null = null): Fields =>
  ({ issue: issueRef(number, title), progress: progressOf(step), children: [], childrenTotal: 0 });
const doingChild = (number: number, step: Parameters<typeof progressOf>[0]): Fields =>
  ({ issue: issueRef(number, titleOf(number)), progress: progressOf(step), waitingFor: null });
const idleChild = (number: number, predecessor: number | null): Fields => ({
  issue: issueRef(number, titleOf(number)), progress: null,
  waitingFor: predecessor === null ? { type: "unknown" } : { type: "group_predecessor", number: predecessor },
});

const RowSchema = z.looseObject({ children: z.array(z.looseObject({ issue: z.looseObject({ number: z.number() }) })) });
/** 「在做」整块；小单之间的先后口径没写，按单号排好再比。 */
function inProgressOf({ inProgress }: Overview): unknown {
  const items = z.array(RowSchema).parse(inProgress.items)
    .map((row) => ({ ...row, children: row.children.toSorted((a, b) => a.issue.number - b.issue.number) }));
  return { ...inProgress, items };
}

it.each([
  ["审查没完、验收先起了：写验收", [["reviewing", 10], ["judging", 20]], ["judging", 20]],
  ["给的先后反过来，也写验收", [["judging", 20], ["reviewing", 10]], ["judging", 20]],
  ["验收比审查起得还早，仍写验收", [["judging", 10], ["reviewing", 20]], ["judging", 10]],
  ["两个审查都没给结论：取早的那个", [["reviewing", 20], ["reviewing", 10]], ["reviewing", 10]],
  ["只有一步：时间准不准照流水账写", [["coding", 15, "no_later_than"]], ["coding", 15, "no_later_than"]],
  ["几点进的查不到：写 null", [["awaiting_merge", null, "unknown"]], ["awaiting_merge", null, "unknown"]],
] as const)("规则 3：%s，只有一行", async (name, steps, expected) => {
  const overview = await buildOverview({ openIssues: openOf([openIssue(101, steps)]), issueInfo: ok([info(101, "修 `poll.ts`：重试以后，不再连着请求两次")]) });
  expect(overview.inProgress, name).toEqual(okBlock([plainRow(101, expected, "修 `poll.ts`：重试以后，不再连着请求两次")]));
});

it("规则 4：停得久的在前，时间查不到的最后；大单按小单里停得最久的那张排；最近一件事是合入的不列", async () => {
  const overview = await buildOverview({
    openIssues: openOf([
      openIssue(104, [["coding", null, "unknown"]]), openIssue(103, [["coding", 40]]), openIssue(201, [["coding", 50]]), openIssue(202, [["reviewing", 20]]),
      openIssue(101, [["merging", 30]]), openIssue(102, [["coding", 10]]), openIssue(105, []),
    ]),
    issueInfo: family([201, 202]),
  });
  expect(numbersOf(overview.inProgress)).toEqual([102, 200, 101, 103, 104]);
});

it("规则 3：大单带五张小单，三张在做、两张没开工：一行大单，下面五张；大单自己的「拆单」不看；排队那块没有那两张", async () => {
  const overview = await buildOverview({
    openIssues: openOf([
      openIssue(200, [["breakdown", 0]]), openIssue(201, [["reviewing", 10]]), openIssue(202, [["coding", 20]]), openIssue(203, [["write_tests", 30]]),
    ]),
    groupQueues: ok([queueOf(203, [204, 205, 301])]),
    issueInfo: family([201, 202, 203, 204, 205]),
  });
  expect(inProgressOf(overview)).toEqual(okBlock([{
    issue: issueRef(200, PARENT_TITLE), progress: null, childrenTotal: 5,
    children: [doingChild(201, ["reviewing", 10]), doingChild(202, ["coding", 20]), doingChild(203, ["write_tests", 30]), idleChild(204, 203), idleChild(205, 204)],
  }]));
  expect(overview.queued).toEqual(okBlock([{ issue: issueRef(301, null), waitingFor: { type: "group_predecessor", number: 205 } }]));
});

it("补充 1：合入了的、早就关了的小单不列，只算进总数；关了又在做的照列；没排进组的写「不知道在等什么」", async () => {
  const overview = await buildOverview({
    openIssues: openOf([openIssue(201, [["coding", 10]]), openIssue(205, [["coding", 20]])]),
    mergedEntries: mergedOf([mergedEntry(203, 5, 1303)]),
    issueInfo: family([201, 202, 203, 204, 205], [202, 205]),
  });
  expect(inProgressOf(overview)).toEqual(okBlock([{
    issue: issueRef(200, PARENT_TITLE), progress: null, childrenTotal: 5,
    children: [doingChild(201, ["coding", 10]), idleChild(204, null), doingChild(205, ["coding", 20])],
  }]));
});

it("补充 2：小单全合入，或一张都没开工也没排着：流水账里大单还是「拆单」，也不列", async () => {
  const openIssues = openOf([openIssue(200, [["breakdown", 0]])]);
  const allMerged = await buildOverview({
    openIssues, mergedEntries: mergedOf([mergedEntry(202, 5, 1302)]), issueInfo: family([201, 202], [201, 202]),
  });
  const noneStarted = await buildOverview({ openIssues, issueInfo: family([201, 202]) });
  expect([allMerged.inProgress, noneStarted.inProgress]).toEqual([okBlock([]), okBlock([])]);
});

it("补充 2：小单只排着、一张都没在做：也列大单那一行，排队那块不重复", async () => {
  const overview = await buildOverview({ groupQueues: ok([queueOf(null, [201, 202])]), issueInfo: family([201, 202]) });
  expect(inProgressOf(overview)).toEqual(okBlock([{
    issue: issueRef(200, PARENT_TITLE), progress: null, childrenTotal: 2, children: [idleChild(201, null), idleChild(202, 201)],
  }]));
  expect(overview.queued).toEqual(okBlock([]));
});

it.each([
  ["小单自己查不到", ok([info(200, PARENT_TITLE)]), null],
  ["小单知道父单号，父单自己查不到", ok([201, 202, 203].map((number) => info(number, titleOf(number), { parentNumber: 200 }))), titleOf],
])("补充 3：%s：各占一行，不猜；排着的那张留在排队", async (name, issueInfo, title) => {
  const overview = await buildOverview({
    openIssues: openOf([openIssue(201, [["coding", 10]]), openIssue(202, [["reviewing", 20]])]), groupQueues: ok([queueOf(202, [203])]), issueInfo,
  });
  expect(overview.inProgress, name).toEqual(okBlock([
    plainRow(201, ["coding", 10], title?.(201)), plainRow(202, ["reviewing", 20], title?.(202)),
  ]));
  expect(overview.queued).toEqual(okBlock([
    { issue: issueRef(203, title?.(203) ?? null), waitingFor: { type: "group_predecessor", number: 202 } },
  ]));
});

it("补充 4：排队的来源断了：大单和小单照列，没开工的写「不知道在等什么」，并写明缺了哪个", async () => {
  const gap = gapOf("terminals");
  const overview = await buildOverview({ openIssues: openOf([openIssue(201, [["coding", 10]])]), groupQueues: down(gap), issueInfo: family([201, 202]) });
  expect(inProgressOf(overview)).toEqual(okBlock([{
    issue: issueRef(200, PARENT_TITLE), progress: null, childrenTotal: 2, children: [doingChild(201, ["coding", 10]), idleChild(202, null)],
  }], [gap]));
});

it.each([
  ["三层", { 200: [210, 203], 210: [211, 212] }, 3, []],
  ["四层，最下面有一张早就关了", { 200: [210, 203], 210: [211, 220], 220: [212, 221] }, 4, [221]],
])("补充四第 1 条：%s：只有最上面那张一行，下面只列最下面的小单，中间几层不列也不算数；按最下面的小单排位置", async (name, parents, childrenTotal, closed) => {
  const overview = await buildOverview({
    openIssues: openOf([
      openIssue(200, [["breakdown", 0]]), openIssue(210, [["breakdown", 1]]), openIssue(301, [["coding", 5]]),
      openIssue(203, [["reviewing", 20]]), openIssue(211, [["coding", 10]]),
    ]),
    issueInfo: tree(parents, { closed }),
  });
  expect(inProgressOf(overview), name).toEqual(okBlock([
    plainRow(301, ["coding", 5]),
    {
      issue: issueRef(200, titleOf(200)), progress: null, childrenTotal,
      children: [doingChild(203, ["reviewing", 20]), doingChild(211, ["coding", 10]), idleChild(212, null)],
    },
  ]));
});

it("补充四第 1 条：最上面那张查不到：停在查得到的那一层", async () => {
  const overview = await buildOverview({
    openIssues: openOf([openIssue(211, [["coding", 10]]), openIssue(221, [["reviewing", 20]])]),
    issueInfo: tree({ 200: [210], 210: [211, 220], 220: [221] }, { missing: [200] }),
  });
  expect(inProgressOf(overview)).toEqual(okBlock([{
    issue: issueRef(210, titleOf(210)), progress: null, childrenTotal: 2, children: [doingChild(211, ["coding", 10]), doingChild(221, ["reviewing", 20])],
  }]));
});

it("补充四第 1 条：父子关系绕成圈：不卡死，圈里的单各自占一行，排着的那张留在排队", async () => {
  const overview = await buildOverview({
    openIssues: openOf([openIssue(201, [["coding", 10]]), openIssue(202, [["reviewing", 20]]), openIssue(204, [["judging", 30]])]),
    groupQueues: ok([queueOf(202, [203])]),
    issueInfo: tree({ 201: [202], 202: [203], 203: [201], 204: [204] }),
  });
  expect(overview.inProgress).toEqual(okBlock([
    plainRow(201, ["coding", 10], titleOf(201)), plainRow(202, ["reviewing", 20], titleOf(202)), plainRow(204, ["judging", 30], titleOf(204)),
  ]));
  expect(overview.queued).toEqual(okBlock([{ issue: issueRef(203, titleOf(203)), waitingFor: { type: "group_predecessor", number: 202 } }]));
});

it.each([
  ["两层：大单", { 200: [211] }, [200], 200],
  ["三层：大单和中间那层", { 200: [210], 210: [211] }, [200, 210], 210],
])("补充四第 2 条：%s自己也排在组里：在做已经有那一行，就不再列进排队", async (name, parents, queuedParents, predecessor) => {
  const overview = await buildOverview({
    openIssues: openOf([openIssue(211, [["coding", 10]])]), groupQueues: ok([queueOf(211, [...queuedParents, 301])]), issueInfo: tree(parents),
  });
  expect(overview.queued, name).toEqual(okBlock([{ issue: issueRef(301, null), waitingFor: { type: "group_predecessor", number: predecessor } }]));
  expect(numbersOf(overview.inProgress), name).toEqual([200]);
});

it.each([
  ["小单都做完了", [201, 202]],
  ["小单都还没开工也没排", []],
])("补充四第 2 条：%s，在做没有大单那一行：大单排着就照常列进排队", async (name, closed) => {
  const overview = await buildOverview({ groupQueues: ok([queueOf(101, [200])]), issueInfo: family([201, 202], closed) });
  expect(overview.inProgress, name).toEqual(okBlock([]));
  expect(overview.queued, name).toEqual(okBlock([{ issue: issueRef(200, PARENT_TITLE), waitingFor: { type: "group_predecessor", number: 101 } }]));
});

it("补充四第 5 条：大单下面没开工的小单，也跳过做完的，等前面最近一张没做完的", async () => {
  const overview = await buildOverview({
    openIssues: openOf([openIssue(201, [["coding", 10]])]), groupQueues: ok([queueOf(201, [202, 203])]), issueInfo: family([201, 202, 203], [202]),
  });
  expect(inProgressOf(overview)).toEqual(okBlock([{
    issue: issueRef(200, PARENT_TITLE), progress: null, childrenTotal: 3, children: [doingChild(201, ["coding", 10]), idleChild(203, 201)],
  }]));
});
