// 验收测试：#1347「等你定」怎么归类、排序、写点开去哪。纯函数，手摆来源；口径见 #1347 的正文和五条留言。
import { expect, it } from "vitest";
import { z } from "zod";
import {
  LIAISON, OTHER_PROJECT, PROJECT, at, buildOverview, down, gapOf, info, issueRef, ok, okBlock, openOf, reviewsOf,
  type Fields, type Overview, type Sources,
} from "./work-overview-build-test-fixture.ts";

const TITLES = {
  101: "看板：进度总览，等你定的、在做的、排队的、刚做完的一页看完",
  102: "修 `use-issues-list.ts`：切项目以后，列表还是上一个项目的",
  103: "iPhone 真机核对：从主屏幕打开，四个数贴顶时不被状态栏挡住",
} as const;
const ISSUE_INFO = ok([info(101, TITLES[101]), info(102, TITLES[102]), info(103, TITLES[103])]);
const agentTarget = (agentId: string): Fields => ({ type: "agent", agentId });
const issueTarget = (number: number, projectId = PROJECT): Fields => ({ type: "issue", projectId, number });

const waitingAgent = (agentId: string, minute: number, fields: Fields = {}): Fields => ({
  agentId, agentName: `工人 ${agentId}`, waitingKind: "answer", question: "迁移要不要先做？（推荐：先不做）", since: at(minute), projectId: PROJECT, issueNumber: 101, ...fields,
});
const report = (fields: Fields = {}): Fields => ({
  id: "wg-101-abc123_3", agentId: "m1:t_9", agentName: "负责人 claude", question: "左栏入口叫「总览」还是「进度」？", reportedAt: at(5),
  projectId: PROJECT, issueNumber: 101, ...fields,
});
const review = (number: number, minute: number | null, projectId = PROJECT): Fields =>
  ({ projectId, number, labeledAt: minute === null ? null : at(minute) });

const idsOf = (overview: Overview): string[] =>
  z.array(z.looseObject({ id: z.string().min(1) })).parse(overview.waiting.items).map((item) => item.id);
/** 「等你定」整块，条目去掉 `id`（`id` 单独测）。 */
function waitingWithoutIds({ waiting }: Overview): unknown {
  return { ...waiting, items: waiting.items?.map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => key !== "id"))) };
}

/** 三个来源各有几条；等核对的那张标得最早，也得排在卡着 AI 的后面。 */
const THREE_SOURCES: Sources = {
  waitingAgents: ok([
    waitingAgent("m1:t_1", 30),
    waitingAgent("m1:t_2", 10, { waitingKind: "approval", question: null, issueNumber: 102 }),
    waitingAgent("m1:t_3", 20, { waitingKind: "login", question: null, issueNumber: null }),
  ]),
  openReports: ok([report()]),
  reviewIssues: reviewsOf([review(102, null), review(101, 2), review(103, 1)]),
  issueInfo: ISSUE_INFO,
};
const REPORT_ROW = {
  kind: "answer", unrecorded: false, question: "左栏入口叫「总览」还是「进度」？", issue: issueRef(101, TITLES[101]), agentName: "负责人 claude", since: at(5), target: agentTarget(LIAISON),
};
const AGENT_ROWS = [
  { kind: "approval", unrecorded: false, question: TITLES[102], issue: issueRef(102, TITLES[102]), agentName: "工人 m1:t_2", since: at(10), target: agentTarget("m1:t_2") },
  { kind: "login", unrecorded: false, question: null, issue: null, agentName: "工人 m1:t_3", since: at(20), target: agentTarget("m1:t_3") },
  {
    kind: "answer", unrecorded: false, question: "迁移要不要先做？（推荐：先不做）", issue: issueRef(101, TITLES[101]), agentName: "工人 m1:t_1", since: at(30), target: agentTarget("m1:t_1"),
  },
];
const reviewRow = (number: 101 | 102 | 103, since: string | null): Fields =>
  ({ kind: "review", unrecorded: false, question: TITLES[number], issue: issueRef(number, TITLES[number]), agentName: null, since, target: issueTarget(number) });
const REVIEW_ROWS = [reviewRow(103, at(1)), reviewRow(101, at(2)), reviewRow(102, null)];

it("规则 1、2：三类各写对类别、那句话、起始时间、点开去哪；卡着 AI 的在前，等核对的在后，同类里久的在前，时间查不到的最后", async () => {
  const overview = await buildOverview(THREE_SOURCES);
  expect(waitingWithoutIds(overview)).toEqual({ ...okBlock([REPORT_ROW, ...AGENT_ROWS, ...REVIEW_ROWS]), beforeUpdate: [] });
});

const TERMINALS_GAP = gapOf("terminals");
const INBOX_GAP = gapOf("inbox");
const GITHUB_GAP = gapOf("github", PROJECT, "timeout");

it.each([
  ["终端连接", { waitingAgents: down(TERMINALS_GAP) }, [REPORT_ROW, ...REVIEW_ROWS], [TERMINALS_GAP]],
  ["收件箱", { openReports: down(INBOX_GAP) }, [...AGENT_ROWS, ...REVIEW_ROWS], [INBOX_GAP]],
  ["GitHub 上等核对的", { reviewIssues: down(GITHUB_GAP) }, [REPORT_ROW, ...AGENT_ROWS], [GITHUB_GAP]],
  ["终端连接和收件箱", { waitingAgents: down(TERMINALS_GAP), openReports: down(INBOX_GAP) }, REVIEW_ROWS, [TERMINALS_GAP, INBOX_GAP]],
])("规则 6：%s断了，查得到的照列，写明缺的是哪个、为什么（总数标「至少」靠它）", async (name, broken, rows, gaps) => {
  const { gaps: actualGaps, ...block } = z.looseObject({ gaps: z.array(z.unknown()) }).parse(waitingWithoutIds(await buildOverview({ ...THREE_SOURCES, ...broken })));
  expect(block, name).toEqual({ status: "ok", items: rows, beforeUpdate: [], unrecordedCount: 0 });
  expect(new Set(actualGaps)).toEqual(new Set(gaps));
});

it("规则 6：一个项目的 GitHub 查不到，别的项目等核对的照列；三个来源全断才写「查不到」", async () => {
  const gap = gapOf("github", OTHER_PROJECT, "no_access");
  const partly = await buildOverview({ reviewIssues: reviewsOf([review(103, 1)], [gap]), issueInfo: ISSUE_INFO });
  expect(waitingWithoutIds(partly)).toEqual({ ...okBlock([reviewRow(103, at(1))], [gap]), beforeUpdate: [] });

  const { waiting } = await buildOverview({ waitingAgents: down(TERMINALS_GAP), openReports: down(INBOX_GAP), reviewIssues: down(GITHUB_GAP) });
  expect({ ...waiting, gaps: new Set(waiting.gaps) }).toEqual({ status: "unavailable", gaps: new Set([TERMINALS_GAP, INBOX_GAP, GITHUB_GAP]) });
});

const UNKNOWN_PROJECT = "repo:aaaaaaaaaaaaaaaa";

it.each([
  ["有现任对接：去对接的对话", {}, agentTarget(LIAISON)],
  ["有对接，报的 AI 不知道是谁：还是去对接", { agentId: null, agentName: null }, agentTarget(LIAISON)],
  ["没有对接：去报的那个 AI", { projectId: OTHER_PROJECT }, agentTarget("m1:t_9")],
  ["不知道是哪个项目：去报的那个 AI", { projectId: null, issueNumber: null }, agentTarget("m1:t_9")],
  ["没有对接、不知道谁报的：去工单详情", { projectId: OTHER_PROJECT, agentId: null }, issueTarget(101, OTHER_PROJECT)],
  ["没有对接、不知道谁报的、也没有单号：写 null", { projectId: OTHER_PROJECT, agentId: null, issueNumber: null }, null],
])("规则 2：往上报的「要你定」，%s", async (name, fields, target) => {
  const { waiting } = await buildOverview({ openReports: ok([report(fields)]) });
  expect(waiting.items, name).toEqual([expect.objectContaining({ kind: "answer", since: at(5), target })]);
});

it("规则 7：单名、项目名查不到时照列，写 null，不拿项目编号顶替", async () => {
  const { waiting } = await buildOverview({
    waitingAgents: ok([waitingAgent("m1:t_2", 10, { question: null, issueNumber: 102, projectId: UNKNOWN_PROJECT })]),
    reviewIssues: reviewsOf([review(103, 1)]),
    issueInfo: down(gapOf("github", null, "gh_not_found")),
  });
  expect(waiting.items).toEqual([
    expect.objectContaining({ question: null, issue: { projectId: UNKNOWN_PROJECT, projectName: null, number: 102, title: null } }),
    expect.objectContaining({ question: null, issue: issueRef(103, null), target: issueTarget(103) }),
  ]);
});

it("规则 2：同一个 AI 报了「要你定」又停在提问上，两条都列；每条 id 都不同，换了先后、单名、时刻也不变", async () => {
  const waitingAgents = [waitingAgent("m1:t_9", 40), waitingAgent("m1:t_1", 50)];
  const reports = [report({ projectId: OTHER_PROJECT }), report({ projectId: OTHER_PROJECT, id: "wg-101-abc123_4", reportedAt: at(6) })];
  const reviews = [review(101, 1), review(101, 2, OTHER_PROJECT)];
  const first = await buildOverview({ waitingAgents: ok(waitingAgents), openReports: ok(reports), reviewIssues: reviewsOf(reviews), issueInfo: ISSUE_INFO });
  const again = await buildOverview({
    now: at(900), waitingAgents: ok(waitingAgents.toReversed()), openReports: ok(reports.toReversed()), reviewIssues: reviewsOf(reviews.toReversed()),
    issueInfo: ok([info(101, "改过的单名（renamed）")]), openIssues: openOf([], 3),
  });

  expect(first.waiting.items?.filter((item) => JSON.stringify(item["target"]) === JSON.stringify(agentTarget("m1:t_9")))).toHaveLength(3);
  expect(new Set(idsOf(first)).size).toBe(6);
  expect(idsOf(again)).toEqual(idsOf(first));
});
