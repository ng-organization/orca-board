// 验收测试：#1347 四块放在一起：排队、刚做完、逐个断开来源、真的没有、两个项目同号。纯函数，手摆来源。
// 「等你定」「在做」的细则在旁边两份里测；口径见 #1347 的正文和四条留言。
import { expect, it } from "vitest";
import {
  OTHER_PROJECT, PROJECT, at, buildOverview, down, gapOf, info, issueRef, mergedEntry, mergedOf, numbersOf, ok, okBlock, openIssue, openOf, progressOf,
  queueOf, reviewsOf,
  type Fields, type Sources,
} from "./work-overview-build-test-fixture.ts";

const TITLE = "看板：进度总览（work overview），等你定的、在做的一页看完";
const queuedRow = (number: number, predecessor: number | null, title: string | null = null, projectId = PROJECT): Fields => ({
  issue: issueRef(number, title, projectId), waitingFor: predecessor === null ? { type: "unknown" } : { type: "group_predecessor", number: predecessor },
});
const mergedRow = (number: number, minute: number | null, prNumber: number | null, title: string | null = null, projectId = PROJECT): Fields =>
  ({ issue: issueRef(number, title, projectId), prNumber, mergedAt: minute === null ? null : at(minute) });
const BLOCKS = ["waiting", "inProgress", "queued", "justMerged"] as const;

/** 四块各至少一条，「等你定」三个来源各一条。 */
const SCENE: Sources = {
  waitingAgents: ok([{
    agentId: "m1:t_1", agentName: "工人", waitingKind: "approval", question: "可以跑 `pnpm install` 吗？", since: at(5), projectId: PROJECT, issueNumber: 101,
  }]),
  openReports: ok([{
    id: "wg-101-abc123/m1:t_9#1", agentId: "m1:t_9", agentName: "负责人", question: "先做哪张？", reportedAt: at(6), projectId: PROJECT, issueNumber: 101,
  }]),
  reviewIssues: reviewsOf([{ projectId: PROJECT, number: 104, labeledAt: at(1) }]),
  openIssues: openOf([openIssue(101, [["coding", 10]])]),
  groupQueues: ok([queueOf(101, [102])]),
  mergedEntries: mergedOf([mergedEntry(103, 30, 1303)]),
  issueInfo: ok([101, 102, 103, 104].map((number) => info(number, `${TITLE}（${String(number)}）`))),
};

it("真的没有：四块都是「查到了、零条」，几点查的照传进来的写", async () => {
  const empty = okBlock([]);
  expect(await buildOverview({ now: at(77) })).toEqual({ generatedAt: at(77), waiting: empty, inProgress: empty, queued: empty, justMerged: empty });
});

it("规则 5：排队的等紧挨着的前一张做完，前面没有的写「不知道」；已经在做的不再列，后一张仍等它", async () => {
  const overview = await buildOverview({
    openIssues: openOf([openIssue(101, [["coding", 10]]), openIssue(103, [["coding", 20]])]),
    groupQueues: ok([queueOf(101, [102, 103, 104]), queueOf(null, [105])]),
    issueInfo: ok([info(102, TITLE)]),
  });
  expect(overview.queued).toMatchObject({ status: "ok", gaps: [], unrecordedCount: 0 });
  expect(overview.queued.items).toHaveLength(3);
  expect(overview.queued.items).toEqual(expect.arrayContaining([queuedRow(102, 101, TITLE), queuedRow(104, 103), queuedRow(105, null)]));
});

it("规则 4：刚做完按合入时间，新的在前；同一张单几笔只留最近一笔；PR 号、合入时间查不到写 null", async () => {
  const overview = await buildOverview({
    mergedEntries: mergedOf([mergedEntry(101, 10, 1301), mergedEntry(102, 50, 1302), mergedEntry(103, 30, null), mergedEntry(102, 20, 1299)]),
    issueInfo: ok([info(102, TITLE, { closed: true })]),
  });
  expect(overview.justMerged).toEqual(okBlock([mergedRow(102, 50, 1302, TITLE), mergedRow(103, 30, null), mergedRow(101, 10, 1301)]));

  const unknownTime = await buildOverview({ mergedEntries: mergedOf([mergedEntry(104, null, 1304)]) });
  expect(unknownTime.justMerged).toEqual(okBlock([mergedRow(104, null, 1304)]));
});

it("规则 8：流水账有 2 笔没记上：在做、刚做完照列，两块都写 2 笔；等你定、排队不靠它，写 0", async () => {
  const overview = await buildOverview({ ...SCENE, openIssues: openOf([openIssue(101, [["coding", 10]])], 2), mergedEntries: mergedOf([mergedEntry(103, 30, 1303)], 2) });
  expect(BLOCKS.map((block) => [block, overview[block].items?.length, overview[block]["unrecordedCount"]])).toEqual([
    ["waiting", 3, 0], ["inProgress", 1, 2], ["queued", 1, 0], ["justMerged", 1, 2],
  ]);
});

const JOURNAL = gapOf("journal");
const TERMINALS = gapOf("terminals");
const INBOX = gapOf("inbox");
const GITHUB = gapOf("github", PROJECT, "not_logged_in");

// 每行：断了什么、哪几块受影响（ok 是照列加原因，unavailable 是整块查不到），没写的跟没断时一模一样。
it.each([
  ["流水账", { openIssues: down(JOURNAL), mergedEntries: down(JOURNAL) }, JOURNAL, { inProgress: "unavailable", queued: "ok", justMerged: "unavailable" }],
  ["各组排着的单", { groupQueues: down(TERMINALS) }, TERMINALS, { queued: "unavailable", inProgress: "ok" }],
  ["终端连接", { waitingAgents: down(TERMINALS) }, TERMINALS, { waiting: "ok" }],
  ["收件箱", { openReports: down(INBOX) }, INBOX, { waiting: "ok" }],
  ["GitHub 上等核对的", { reviewIssues: down(GITHUB) }, GITHUB, { waiting: "ok" }],
])("逐个断开：%s断了，只有用到它的写「查不到」加原因，别的照常", async (name, broken, gap, affected) => {
  const normal = await buildOverview(SCENE);
  const overview = await buildOverview({ ...SCENE, ...broken });
  const touched = new Map<string, string>(Object.entries(affected));

  expect(BLOCKS.map((block) => normal[block].items?.length)).toEqual([3, 1, 1, 1]);
  // 受影响的块比状态、缺的来源、还有没有条目；没受影响的整块比。
  const actual = BLOCKS.map((block) => {
    const { status, gaps, items } = overview[block];
    return touched.has(block) ? { block, status, gaps, hasItems: items !== undefined } : { block, ...overview[block] };
  });
  expect(actual, name).toEqual(BLOCKS.map((block) => {
    const status = touched.get(block);
    return status === undefined ? { block, ...normal[block] } : { block, status, gaps: [gap], hasItems: status === "ok" };
  }));
});

it("规则 7：GitHub 整个断了：在做、排队、刚做完照列，单名写 null，不算缺来源", async () => {
  const { waiting, inProgress, queued, justMerged } = await buildOverview({ ...SCENE, reviewIssues: down(GITHUB), issueInfo: down(GITHUB) });
  expect(waiting).toMatchObject({ status: "ok", gaps: [GITHUB] });
  expect(inProgress).toEqual(okBlock([{ issue: issueRef(101, null), progress: progressOf(["coding", 10]), children: [], childrenTotal: 0 }]));
  expect(queued).toEqual(okBlock([queuedRow(102, 101)]));
  expect(justMerged).toEqual(okBlock([mergedRow(103, 30, 1303)]));
});

it("补充 4：流水账断了：排队把各组排着的全列，有大单的小单也在，不会两边都看不到", async () => {
  const { queued } = await buildOverview({
    openIssues: down(JOURNAL), groupQueues: ok([queueOf(201, [202, 301])]),
    issueInfo: ok([info(200, "大单", { childNumbers: [201, 202] }), info(201, "小单一", { parentNumber: 200 }), info(202, "小单二", { parentNumber: 200 })]),
  });
  expect(queued).toEqual(okBlock([queuedRow(202, 201, "小单二"), queuedRow(301, 202)], [JOURNAL]));
});

/** 大单 200 带 201、202；201、302 关了，202、303 刚合入，都还挂在组里。 */
const LEFTOVERS: Sources = {
  mergedEntries: mergedOf([mergedEntry(202, 40, 1402), mergedEntry(303, 50, 1403)]),
  issueInfo: ok([
    info(200, "大单", { childNumbers: [201, 202] }), info(201, "关了的小单", { parentNumber: 200, closed: true }), info(202, "合入的小单", { parentNumber: 200 }),
    info(302, "关了的单", { closed: true }), info(304, "关了又在做的", { closed: true }),
  ]),
};

it("补充四第 3 条：关了的、刚合入的还挂在组里：不列进排队，有没有大单都一样；关了又在做的照旧算在做", async () => {
  const { inProgress, queued } = await buildOverview({
    ...LEFTOVERS, openIssues: openOf([openIssue(304, [["coding", 10]])]), groupQueues: ok([queueOf(101, [301, 201, 202, 302, 303, 304])]),
  });
  expect(inProgress).toEqual(okBlock([{ issue: issueRef(304, "关了又在做的"), progress: progressOf(["coding", 10]), children: [], childrenTotal: 0 }]));
  expect(queued).toEqual(okBlock([queuedRow(301, 101)]));
});

it("补充四第 4 条：流水账断了：大单、小单照旧全列进排队，查得到已经关了的、刚合入的不列", async () => {
  const { queued } = await buildOverview({
    ...LEFTOVERS, openIssues: down(JOURNAL), groupQueues: ok([queueOf(101, [301, 200, 203, 201, 202, 302, 303])]),
  });
  expect(queued).toEqual(okBlock([queuedRow(301, 101), queuedRow(200, 301, "大单"), queuedRow(203, 200)], [JOURNAL]));
});

it.each([
  ["跳过做完的，等前面最近一张没做完的", { openIssues: openOf([]) }, queueOf(101, [302, 305, 303, 306]), [queuedRow(305, 101), queuedRow(306, 305)]],
  ["关了、还在做的不算做完，照旧等它", { openIssues: openOf([openIssue(304, [["coding", 10]])]) }, queueOf(101, [304, 305]), [queuedRow(305, 304)]],
  ["正在做的那张也做完了，前面没有别的：写「不知道」", { openIssues: openOf([]) }, queueOf(303, [302, 305]), [queuedRow(305, null)]],
  ["流水账断了也一样", { openIssues: down(JOURNAL) }, queueOf(302, [303, 305, 302, 306]), [queuedRow(305, null), queuedRow(306, 305)]],
])("补充四第 5 条：排在做完的单后面：%s", async (name, openIssues, queue, rows) => {
  const { queued } = await buildOverview({ ...LEFTOVERS, ...openIssues, groupQueues: ok([queue]) });
  expect(queued.items, name).toEqual(rows);
});

/** 两个项目的大单、小单、排着的、合入的全都同号，只有内容不同。 */
it("两个项目有同号的单，不混：单名、步骤、大单小单、排队去重、合入去重都分项目", async () => {
  const other = { projectId: OTHER_PROJECT };
  const { inProgress, queued, justMerged } = await buildOverview({
    openIssues: openOf([openIssue(201, [["coding", 10]]), openIssue(201, [["judging", 20]], OTHER_PROJECT), openIssue(301, [["coding", 30]])]),
    groupQueues: ok([queueOf(null, [301], OTHER_PROJECT)]),
    mergedEntries: mergedOf([mergedEntry(202, 40, 1), mergedEntry(202, 50, 2, OTHER_PROJECT)]),
    issueInfo: ok([
      info(200, "甲的大单", { childNumbers: [201, 202] }), info(201, "甲的小单", { parentNumber: 200 }), info(202, "甲合入的", { parentNumber: 200, closed: true }),
      info(200, "乙的大单", { childNumbers: [201], ...other }), info(201, "乙的小单", { parentNumber: 200, ...other }), info(202, "乙合入的", { ...other, closed: true }),
      info(301, "甲在做的"), info(301, "乙排着的", other),
    ]),
  });
  const parentRow = (title: string, childTitle: string, step: Parameters<typeof progressOf>[0], childrenTotal: number, projectId: string): Fields => ({
    issue: issueRef(200, title, projectId), progress: null, childrenTotal,
    children: [{ issue: issueRef(201, childTitle, projectId), progress: progressOf(step), waitingFor: null }],
  });
  expect(inProgress).toEqual(okBlock([
    parentRow("甲的大单", "甲的小单", ["coding", 10], 2, PROJECT), parentRow("乙的大单", "乙的小单", ["judging", 20], 1, OTHER_PROJECT),
    { issue: issueRef(301, "甲在做的"), progress: progressOf(["coding", 30]), children: [], childrenTotal: 0 },
  ]));
  expect(queued).toEqual(okBlock([queuedRow(301, null, "乙排着的", OTHER_PROJECT)]));
  expect(numbersOf(justMerged)).toEqual([202, 202]);
  expect(justMerged.items).toEqual([mergedRow(202, 50, 2, "乙合入的", OTHER_PROJECT), mergedRow(202, 40, 1, "甲合入的")]);
});
