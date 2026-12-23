// 验收测试：#1347 谁都不许消失：怎么算做完、小单信息缺了、大单和中间那层自己在做、正在做的那张不在流水账里、一张单排在两个组里，
// 以及来源给的先后变了结果不变。纯函数，手摆来源；口径见 #1347 第五条留言（第 1、2 条在 work-overview-build.test.ts，第 9 条在契约那份）。
import { expect, it } from "vitest";
import { z } from "zod";
import {
  OTHER_PROJECT, PROJECT, at, buildOverview, down, gapOf, info, mergedEntry, mergedOf, ok, openIssue, openOf, queueOf, reviewsOf, tree,
  type Fields, type Overview, type Sources,
} from "./work-overview-build-test-fixture.ts";

const IssueSchema = z.looseObject({ number: z.number(), projectId: z.string() });
const WaitingForSchema = z.looseObject({ type: z.string(), number: z.number().optional() });
const ProgressSchema = z.looseObject({ stage: z.string(), since: z.string().nullable() }).nullable();
const RowSchema = z.looseObject({
  issue: IssueSchema, progress: ProgressSchema, childrenTotal: z.number(),
  children: z.array(z.looseObject({ issue: IssueSchema, progress: ProgressSchema, waitingFor: WaitingForSchema.nullable() })),
});

const stepText = (progress: z.infer<typeof ProgressSchema>): string =>
  progress === null ? "没有步骤" : `${progress.stage}@${progress.since === null ? "?" : String((Date.parse(progress.since) - Date.parse(at(0))) / 60_000)}`;
const waitText = (waitingFor: z.infer<typeof WaitingForSchema> | null): string =>
  waitingFor === null ? "没写在等谁" : waitingFor.type === "unknown" ? "等?" : `等${String(waitingFor.number)}`;
const numberText = ({ projectId, number }: z.infer<typeof IssueSchema>): string => `${projectId === PROJECT ? "" : "乙"}${String(number)}`;

/** 在做：普通一行写「301 coding@5」；大单写「200(3)：201 coding@10，202 等201，203 等?」，括号里是小单总数。 */
function doing({ inProgress }: Overview): string[] | undefined {
  if (inProgress.items === undefined) return undefined;
  return z.array(RowSchema).parse(inProgress.items).map(({ issue, progress, children, childrenTotal }) =>
    progress !== null && children.length === 0 && childrenTotal === 0
      ? `${numberText(issue)} ${stepText(progress)}`
      : `${numberText(issue)}(${String(childrenTotal)})：${children.toSorted((a, b) => a.issue.number - b.issue.number)
        .map((child) => `${numberText(child.issue)} ${child.progress === null ? waitText(child.waitingFor) : stepText(child.progress)}`).join("，")}`);
}
/** 排队：「102 等101」；不知道在等谁写「102 等?」。 */
const lined = ({ queued }: Overview): string[] =>
  z.array(z.looseObject({ issue: IssueSchema, waitingFor: WaitingForSchema })).parse(queued.items).map((item) => `${numberText(item.issue)} ${waitText(item.waitingFor)}`);

type Open = Readonly<Record<number, readonly [stage: string, minute: number]>>;
const opened = (open: Open): Fields => openOf(Object.entries(open).map(([number, step]) => openIssue(Number(number), [step])));
const merged = (...numbers: readonly number[]): Fields => mergedOf(numbers.map((number) => mergedEntry(number, 40, number)));

type Row = readonly [name: string, sources: Sources, inProgress: readonly string[] | undefined, queued: readonly string[]];
const FAMILY = { 200: [201, 202] } as const;
/** 三层：200 带 210、203，210 带 211。 */
const LAYERS = { 200: [210, 203], 210: [211] } as const;

const DONE: readonly Row[] = [
  ["第 3 条：合入以后又重新排队的（GitHub 上开着）：照列，后一张也等它",
    { openIssues: opened({ 101: ["coding", 10] }), mergedEntries: merged(301), groupQueues: ok([queueOf(101, [301, 302])]), issueInfo: ok([info(301, "重新排队的")]) },
    ["101 coding@10"], ["301 等101", "302 等301"]],
  ["第 3 条（补充七第 1 条改过）：小单合入了、GitHub 上没关，没排在哪个组里：算做完，不写成没开工",
    { openIssues: opened({ 201: ["coding", 10] }), mergedEntries: merged(202), issueInfo: tree(FAMILY) },
    ["200(2)：201 coding@10"], []],
  ["第 3 条（补充七第 1 条改过）：同上，小单全是这样：停在「拆单」的大单也不列",
    { openIssues: opened({ 200: ["breakdown", 0] }), mergedEntries: merged(201, 202), issueInfo: tree(FAMILY) }, [], []],
  ["第 3 条（补充七第 1 条改过）：同上，但又排进了组里：不算做完",
    { openIssues: opened({ 201: ["coding", 10] }), mergedEntries: merged(202), groupQueues: ok([queueOf(201, [202])]), issueInfo: tree(FAMILY) },
    ["200(2)：201 coding@10，202 等201"], []],
  ["第 3 条（补充七第 1 条改过）：同上，但它是哪个组正在做的那张：不算做完",
    { openIssues: opened({ 201: ["coding", 10] }), mergedEntries: merged(202), groupQueues: ok([queueOf(202, [])]), issueInfo: tree(FAMILY) },
    ["200(2)：201 coding@10，202 等?"], []],
  ["第 3 条（补充七第 1 条改过）：同上，排着的是别的项目的同号单：照样算做完",
    { openIssues: opened({ 201: ["coding", 10] }), mergedEntries: merged(202), groupQueues: ok([queueOf(null, [202], OTHER_PROJECT)]), issueInfo: tree(FAMILY) },
    ["200(2)：201 coding@10"], ["乙202 等?"]],
  ["第 4 条：小单的信息缺了：在做、排着、做完的照算，三样都不是的不列，只算进总数",
    {
      openIssues: opened({ 201: ["coding", 10], 202: ["reviewing", 20] }), mergedEntries: merged(204), groupQueues: ok([queueOf(201, [203])]),
      issueInfo: tree({ 200: [201, 202, 203, 204, 205, 206] }, { missing: [202, 203, 204, 205] }),
    },
    ["200(6)：201 coding@10，202 reviewing@20，203 等201，206 等?"], []],
];

const PARENT_OPEN: readonly Row[] = [
  ["第 5 条：大单在「拆单」，小单一张都没开工：列大单那一行",
    { openIssues: opened({ 200: ["breakdown", 0] }), issueInfo: tree(FAMILY) }, ["200(2)：201 等?，202 等?"], []],
  ["第 5 条：中间那层在「拆单」，小单都没开工：列最上面那一行",
    { openIssues: opened({ 210: ["breakdown", 0] }), issueInfo: tree(LAYERS, { closed: [203] }) }, ["200(2)：211 等?"], []],
  ["第 5 条：小单都做完了，停在「拆单」：不列",
    { openIssues: opened({ 200: ["breakdown", 0] }), issueInfo: tree(FAMILY, { closed: [201, 202] }) }, [], []],
  ["第 5 条：小单都做完了，大单在最后验收：自己当一张普通的单",
    { openIssues: opened({ 200: ["judging", 10] }), issueInfo: tree(FAMILY, { closed: [201, 202] }) }, ["200 judging@10"], []],
  ["第 5 条：中间那层在最后验收：列在上面的大单下面，不加进总数",
    { openIssues: opened({ 210: ["judging", 10] }), issueInfo: tree(LAYERS, { closed: [211] }) }, ["200(2)：203 等?，210 judging@10"], []],
  ["第 5 条：中间那层小单都做完、停在「拆单」：不列，别的小单照列",
    { openIssues: opened({ 203: ["coding", 20], 210: ["breakdown", 0] }), issueInfo: tree(LAYERS, { closed: [211] }) }, ["200(2)：203 coding@20"], []],
  ["第 12 条：小单做没做完查不到：当成还有没做完的，列大单那一行",
    { openIssues: opened({ 200: ["breakdown", 0] }), issueInfo: tree(FAMILY, { closed: [201], missing: [202] }) }, ["200(2)："], []],
];

const CURRENT: readonly Row[] = [
  ["第 6 条：正在做的那张不在流水账里，没有大单：列进排队，不知道在等谁",
    { groupQueues: ok([queueOf(101, [102])]) }, [], ["101 等?", "102 等101"]],
  ["第 6 条：正在做的那张不在流水账里，有大单：列在大单下面",
    { groupQueues: ok([queueOf(201, [])]), issueInfo: tree(FAMILY) }, ["200(2)：201 等?，202 等?"], []],
  ["第 6 条：正在做的那张做完了：不列",
    { groupQueues: ok([queueOf(302, [])]), issueInfo: tree({}, { closed: [302] }) }, [], []],
  ["第 6 条：流水账断了：正在做的那张不列",
    { openIssues: down(gapOf("journal")), groupQueues: ok([queueOf(101, [102])]) }, undefined, ["102 等101"]],
  ["第 11 条：中间那层排着，小单都做完了：列在大单下面，不加进总数",
    { openIssues: opened({ 203: ["coding", 10] }), groupQueues: ok([queueOf(203, [210])]), issueInfo: tree(LAYERS, { closed: [211] }) },
    ["200(2)：203 coding@10，210 等203"], []],
  ["第 11 条：同上，大单那一行本来没有：因它列出来",
    { openIssues: opened({ 101: ["coding", 10] }), groupQueues: ok([queueOf(101, [210])]), issueInfo: tree(LAYERS, { closed: [203, 211] }) },
    ["101 coding@10", "200(2)：210 等101"], []],
  ["第 11 条：中间那层是正在做的、不在流水账里，小单都做完了：列在大单下面",
    { groupQueues: ok([queueOf(210, [])]), issueInfo: tree(LAYERS, { closed: [203, 211] }) }, ["200(2)：210 等?"], []],
  ["第 11 条：中间那层是正在做的、不在流水账里，小单还没做完：列大单和小单，它自己不列",
    { groupQueues: ok([queueOf(210, [])]), issueInfo: tree(LAYERS) }, ["200(2)：203 等?，211 等?"], []],
  ["第 11 条：中间那层只是排着，小单都没开工：照旧列进排队",
    { openIssues: opened({ 101: ["coding", 10] }), groupQueues: ok([queueOf(101, [210])]), issueInfo: tree(LAYERS) }, ["101 coding@10"], ["210 等101"]],
];

const TWO_OPEN = { 101: ["coding", 10], 103: ["coding", 20] } as const;
const TWO_ROWS = ["101 coding@10", "103 coding@20"];
const QUEUE_ORDER: readonly Row[] = [
  ["第 10 条：组里照组里的先后，不按单号；正在做的那张在最前；组之间按项目、列出来的第一张的单号",
    {
      openIssues: opened(TWO_OPEN), issueInfo: tree({}, { closed: [102] }),
      groupQueues: ok([queueOf(null, [1], OTHER_PROJECT), queueOf(109, [104]), queueOf(103, [108, 106]), queueOf(101, [102, 105])]),
    },
    TWO_ROWS, ["105 等101", "108 等103", "106 等108", "109 等?", "104 等109", "乙1 等?"]],
  ["第 10 条：同一张单在两个组里：留在定下等谁的那一组的位置",
    { openIssues: opened(TWO_OPEN), groupQueues: ok([queueOf(101, [106, 105]), queueOf(103, [105, 107])]) }, TWO_ROWS, ["105 等103", "107 等105", "106 等101"]],
];

/** 第 7 条：同一张单排在两个组里，只列一次；两组哪个先给都一样。 */
const IN_TWO_GROUPS = ([
  ["等单号小的那张", [queueOf(101, [105]), queueOf(103, [105])], "105 等101"],
  ["一边不知道在等谁，取知道的那边", [queueOf(103, [105]), queueOf(null, [105])], "105 等103"],
] as const).flatMap(([name, queues, expected]) => [queues, queues.toReversed()].map((groups, index): Row =>
  [`第 7 条：同一张单排在两个组里：${name}（${index === 0 ? "正着给" : "反着给"}）`, { openIssues: opened(TWO_OPEN), groupQueues: ok(groups) }, TWO_ROWS, [expected]]));

it.each([...DONE, ...PARENT_OPEN, ...CURRENT, ...QUEUE_ORDER, ...IN_TWO_GROUPS])("补充五%s", async (name, sources, inProgress, queued) => {
  const overview = await buildOverview(sources);
  expect({ inProgress: doing(overview), queued: lined(overview) }, name).toEqual({ inProgress, queued });
});

it("补充五第 8 条：时间一样、查不到时间的，等你定按 id 排，其余按项目、单号排；来源给的先后全反过来，结果不变", async () => {
  const waiting = (agentId: string): Fields =>
    ({ agentId, agentName: null, waitingKind: "answer", question: "选哪个？", since: at(5), projectId: PROJECT, issueNumber: null });
  const report = (id: string): Fields => ({ id, agentId: "m1:t_9", agentName: null, question: "先做哪张？", reportedAt: at(5), projectId: null, issueNumber: null });
  const both = [PROJECT, OTHER_PROJECT];
  const build = (flip: <Item>(items: readonly Item[]) => readonly Item[]): Promise<Overview> => buildOverview({
    waitingAgents: ok(flip([waiting("m1:t_1"), waiting("m1:t_2")])),
    openReports: ok(flip([report("wg-1_1"), report("wg-1_2")])),
    reviewIssues: reviewsOf(flip(both.flatMap((projectId) => [{ projectId, number: 11, labeledAt: null }, { projectId, number: 12, labeledAt: null }]))),
    openIssues: openOf(flip(both.flatMap((projectId) => [
      openIssue(9, [["coding", 10]], projectId), openIssue(10, [["coding", 10]], projectId), openIssue(19, [["coding", null]], projectId), openIssue(20, [["coding", null]], projectId),
    ])).concat(openIssue(201, [["coding", 10]]))),
    mergedEntries: mergedOf(flip(both.flatMap((projectId) => [29, 30].flatMap((number) => [mergedEntry(number, 40, 1, projectId), mergedEntry(number + 10, null, 1, projectId)])))),
    groupQueues: ok(flip([queueOf(null, [51, 50]), queueOf(null, [52]), queueOf(null, [49], OTHER_PROJECT)])),
    issueInfo: tree({ 200: flip([201, 202, 203]) }),
  });
  const overview = await build((items) => items);

  expect(overview.waiting.items?.map((item) => item["id"])).toEqual([
    "agent/m1:t_1", "agent/m1:t_2", "report/wg-1_1", "report/wg-1_2",
    `review/${PROJECT}#11`, `review/${PROJECT}#12`, `review/${OTHER_PROJECT}#11`, `review/${OTHER_PROJECT}#12`,
  ]);
  expect(doing(overview)).toEqual([
    "9 coding@10", "10 coding@10", "200(3)：201 coding@10，202 等?，203 等?", "乙9 coding@10", "乙10 coding@10", "19 coding@?", "20 coding@?", "乙19 coding@?", "乙20 coding@?",
  ]);
  expect(z.array(z.looseObject({ issue: IssueSchema })).parse(overview.justMerged.items).map(({ issue }) => numberText(issue)))
    .toEqual(["29", "30", "乙29", "乙30", "39", "40", "乙39", "乙40"]);
  expect(lined(overview)).toEqual(["51 等?", "50 等51", "52 等?", "乙49 等?"]);
  expect(await build((items) => items.toReversed())).toEqual(overview);
});
