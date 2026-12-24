// 没做完的单先用 SQL 挑一遍再算（#1351）：结果要跟全部读出来算的一样，做完的单再多也不多读。
import { afterEach, expect, it } from "vitest";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { getWorkJournal, type JournalEntry } from "../adapters/sqlite/sqlite-work-journal.ts";
import { computeIssueProgress } from "./work-journal-progress.ts";
import { listByIssue, listOpen } from "./work-journal-read.ts";

const PROJECT = "repo:0123456789abcdef";
const at = (minute: number): string => new Date(Date.UTC(2026, 11, 20, 8, minute)).toISOString();

let store: StoragePort | null = null;
afterEach(() => { store?.close(); store = null; });

function openStore(): StoragePort {
  store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  return store;
}

let count = 0;
/** 直接写表，不经「记一笔」：这里只看挑单，编号写法不要紧。 */
function insert(target: StoragePort, minute: number, kind: JournalEntry["kind"], issue: number | null, fields: Partial<JournalEntry> = {}): void {
  count += 1;
  getWorkJournal(target).insert({
    kind, id: `entry-${String(count)}`, occurredAt: at(minute), precision: "exact", recordedAt: at(minute), source: "live",
    projectId: PROJECT, repo: "acme/widgets", groupId: "wg-1-aaaaaa", issue, role: null, isLead: null, step: null, terminalId: null,
    agent: null, model: null, reportKind: null, prNumber: null, commit: null, note: null, ...fields,
  });
}

/** 一张没做完的单写成「单号 哪几步」。 */
const openLine = (issue: number, steps: readonly { readonly stage: string }[]): string => `${String(issue)} ${steps.map((step) => step.stage).sort().join("+")}`;

/** 不挑，全部读出来，一张一张算；带组时只看本组有记录的单，进度仍照这张单所有组的记录。 */
function openByFullRead(target: StoragePort, groupIds: readonly (string | undefined)[] = [undefined]): string[][] {
  const all = getWorkJournal(target).list({});
  const issues = [...new Set(all.flatMap((entry) => (entry.issue === null ? [] : [entry.issue])))].sort((left, right) => left - right);
  const computed = issues.map((issue) => {
    const own = all.filter((entry) => entry.issue === issue);
    const groups = new Set(own.map((entry) => entry.groupId));
    const disbands = all.filter((entry) => entry.kind === "group_disbanded" && groups.has(entry.groupId));
    return { issue, groups, progress: computeIssueProgress([...own, ...disbands]) };
  }).filter(({ progress }) => !progress.done && progress.steps.length > 0);
  return groupIds.map((groupId) => computed.filter(({ groups }) => groupId === undefined || groups.has(groupId))
    .map(({ issue, progress }) => openLine(issue, progress.steps)));
}

const openLines = (target: StoragePort, groupId?: string): string[] => listOpen(target, { groupId }).issues
  .toSorted((left, right) => left.issue - right.issue).map(({ issue, progress }) => openLine(issue, progress.steps));
const openIssues = (target: StoragePort, groupId?: string): number[] =>
  listOpen(target, { groupId }).issues.map(({ issue }) => issue).sort((left, right) => left - right);
const rowsRead = (target: StoragePort): number => getWorkJournal(target).listPossiblyOpen({}).flat().length;

function addFinished(target: StoragePort, from: number, to: number): void {
  for (let issue = from; issue < to; issue += 1) {
    // 只靠解散做完的单（余 2）自己一个组：做过它的组还开着的话，不算做完。
    const groupId = issue % 3 === 2 ? `wg-${String(issue)}-bbbbbb` : "wg-1-aaaaaa";
    insert(target, 1, "role_started", issue, { step: "implement", terminalId: "m1:w1", groupId });
    insert(target, 2, "handed_over", issue, { groupId });
    if (issue % 3 === 0) insert(target, 3, "merged", issue, { prNumber: issue });
    else if (issue % 3 === 1) insert(target, 3, "reported", issue, { reportKind: "done", isLead: true });
    else insert(target, 3, "group_disbanded", null, { groupId });
  }
}

it("几百张做完的、几张没做完的：结果跟全读一样，读到的行数不随做完的单增加", () => {
  const target = openStore();
  insert(target, 1, "role_started", 9001, { step: "implement", terminalId: "m1:w1" });
  insert(target, 1, "issue_switched", 9002);
  insert(target, 1, "merged", 9003, { prNumber: 9003 });
  insert(target, 5, "handed_over", 9003);
  addFinished(target, 1, 101);
  const before = rowsRead(target);
  addFinished(target, 101, 401);

  expect(openIssues(target)).toEqual([9001, 9002, 9003]);
  expect([openLines(target)]).toEqual(openByFullRead(target));
  expect(rowsRead(target)).toBe(before);
  expect(before).toBe(4);
});

type Step = readonly [JournalEntry["kind"], Partial<JournalEntry>];
const RANDOM_STEPS: readonly Step[] = [
  ["group_started", {}], ["issue_switched", {}], ["role_started", { step: "implement", terminalId: "m1:w1" }],
  ["role_started", { step: "review", terminalId: "m1:r1" }], ["role_started", { isLead: true }],
  ["role_ended", { step: "review", terminalId: "m1:r1" }], ["handed_over", {}],
  ["review_passed", { step: "review", terminalId: "m1:r1" }], ["review_rejected", { step: "review" }], ["judge_passed", { step: "judge" }],
  ["merge_requested", { prNumber: 1 }], ["merge_requested", { prNumber: 2 }], ["merge_ejected", { prNumber: 1 }],
  ["merge_timed_out", { prNumber: 1 }], ["merged", { prNumber: 1 }], ["pr_closed", { prNumber: 1 }],
  ["reported", { reportKind: "done", isLead: true }], ["reported", { reportKind: "stuck", isLead: true }], ["mistake", {}],
];
const ISSUES = 150;
const randomGroup = (index: number): string => `wg-${String(index)}-cccccc`;
const RANDOM_GROUPS = [...Array(8).keys()].map(randomGroup);

/** 几个组在很多单上的记录和一半组的解散，记下的先后整个打乱；发生时间、记下时间各随各的。 */
function insertShuffled(target: StoragePort, seed: number): void {
  let state = seed;
  const pick = (below: number): number => { state = (state * 48271) % 2147483647; return state % below; };
  const rows: (readonly [JournalEntry["kind"], number | null, Partial<JournalEntry>])[] = [];
  for (let issue = 1; issue <= ISSUES; issue += 1) {
    const [first, second] = [randomGroup(pick(8)), randomGroup(pick(8))];
    for (let index = pick(7); index >= 0; index -= 1) {
      const [kind, fields] = RANDOM_STEPS[pick(RANDOM_STEPS.length)] ?? ["mistake", {}];
      const unknownTime = pick(8) === 0 ? { occurredAt: null, precision: "unknown" as const } : {};
      rows.push([kind, issue, { ...fields, ...unknownTime, groupId: pick(2) === 0 ? first : second }]);
    }
  }
  for (const groupId of [...Array(RANDOM_GROUPS.length / 2).keys()].map((half) => randomGroup(half * 2))) rows.push(["group_disbanded", null, { groupId }]);
  const shuffled = rows.map((row) => ({ key: pick(1_000_000), row })).toSorted((left, right) => left.key - right.key);
  for (const { row: [kind, issue, fields] } of shuffled) insert(target, pick(6), kind, issue, { recordedAt: at(pick(6)), ...fields });
}

it("记录先后打乱的一百多张单（换组、同一时刻、查不到时间、解散都有）：逐组查和不带组查，跟全读的一张不差", () => {
  const target = openStore();
  insertShuffled(target, 1351);
  const scopes = [undefined, ...RANDOM_GROUPS];

  const expected = openByFullRead(target, scopes);

  expect(expected[0]?.length).toBeGreaterThan(30);
  expect(expected[0]?.length).toBeLessThan(ISSUES - 10);
  expect(scopes.map((groupId) => openLines(target, groupId))).toEqual(expected);
});

// 解散怎么算做完（#1351 口径补充六）：做过这张单的组全都解散着，才因为解散算做完。
const A = "wg-101-aaaaaa";
const B = "wg-101-bbbbbb";
const C = "wg-101-cccccc";
type Event = readonly [number, JournalEntry["kind"], Partial<JournalEntry>];
const by = (minute: number, kind: JournalEntry["kind"], groupId: string, fields: Partial<JournalEntry> = {}): Event =>
  [minute, kind, { groupId, ...fields }];
const worker = (minute: number, groupId: string, terminalId = "m1:w1"): Event => by(minute, "role_started", groupId, { step: "implement", terminalId });
const disbanded = (minute: number, groupId: string): Event => by(minute, "group_disbanded", groupId);
const lead: Partial<JournalEntry> = { isLead: true, role: "lead" };

function add(target: StoragePort, ...events: readonly Event[]): StoragePort {
  for (const [minute, kind, fields] of events) insert(target, minute, kind, kind === "group_disbanded" ? null : 101, fields);
  return target;
}

/** 101 这张单：做没做完、走到哪，和在不在「没做完」里。 */
function stateOf(target: StoragePort, groupId?: string): unknown {
  const { progress } = listByIssue(target, { projectId: PROJECT, issue: 101, groupId });
  return { done: progress.done, stages: progress.steps.map((step) => step.stage), open: openIssues(target, groupId) };
}
const stillAt = (stage: string): unknown => ({ done: false, stages: [stage], open: [101] });
const DONE = { done: true, stages: [], open: [] };

it("甲组起了工人、乙组开组还没起人，解散甲组：仍没做完", () => {
  const target = add(openStore(), worker(1, A), by(2, "group_started", B), disbanded(3, A));
  expect(stateOf(target)).toEqual(stillAt("coding"));
});

it("甲组在写、乙组开了又解散：仍是写代码，带甲组查和不带组查都是", () => {
  const target = add(openStore(), worker(1, A), by(2, "group_started", B), disbanded(3, B));
  expect(stateOf(target)).toEqual(stillAt("coding"));
  expect(stateOf(target, A)).toEqual(stillAt("coding"));
});

it("旧组开单、新组接手起了工人，旧组最后报一句「卡住了」再解散：仍是写代码", () => {
  const stuck = by(4, "reported", A, { ...lead, reportKind: "stuck" });
  const target = add(openStore(), by(1, "group_started", A), by(2, "group_started", B), worker(3, B), stuck, disbanded(5, A));
  expect(stateOf(target)).toEqual(stillAt("coding"));
  expect(stateOf(target, B)).toEqual(stillAt("coding"));
});

it("两个做过的组都解散：做完；之后新组开组：回到「拆单」", () => {
  const target = add(openStore(), worker(1, A), worker(2, B), disbanded(3, A), disbanded(4, B));
  expect(stateOf(target)).toEqual(DONE);
  expect(stateOf(add(target, by(5, "group_started", C)))).toEqual(stillAt("breakdown"));
});

it("乙组的负责人起过就算做过：甲组解散、乙组还开着，仍没做完", () => {
  const target = add(openStore(), worker(1, A), by(2, "role_started", B, { ...lead, terminalId: "m1:l2" }), disbanded(3, A));
  expect(stateOf(target)).toEqual(stillAt("coding"));
});

// 乙组只记过下面这样一笔，不算做过这张单。
const NOT_WORK = [
  { label: "换单进来", record: by(2, "issue_switched", B), stage: "coding" },
  { label: "记了一笔结论", record: by(2, "review_passed", B, { step: "review", commit: "a".repeat(40) }), stage: "awaiting_judge" },
  { label: "往上报了一句", record: by(2, "reported", B, { ...lead, reportKind: "stuck" }), stage: "coding" },
  { label: "等合并超时", record: by(2, "merge_timed_out", B, { prNumber: 1 }), stage: "merging" },
];

it.each(NOT_WORK)("只$label 的乙组解散：甲组还开着，仍没做完", ({ record, stage }) => {
  expect(stateOf(add(openStore(), worker(1, A), record, disbanded(3, B)))).toEqual(stillAt(stage));
});

it.each(NOT_WORK)("只$label 的乙组开着也不挡：做过的甲组解散就做完", ({ record }) => {
  expect(stateOf(add(openStore(), worker(1, A), record, disbanded(3, A)))).toEqual(DONE);
});

it("单号写错记了一笔结论后解散（那张单没人做过）：做完", () => {
  const verdict = by(1, "review_passed", A, { step: "review", commit: "a".repeat(40) });
  expect(stateOf(add(openStore(), verdict, disbanded(2, A)))).toEqual(DONE);
});

it("没有做过的组时，在它上面有记录的组全解散了才算做完", () => {
  const verdict = by(1, "review_passed", A, { step: "review", commit: "a".repeat(40) });
  const target = add(openStore(), verdict, by(2, "issue_switched", B), disbanded(3, B));
  expect(stateOf(target)).toEqual(stillAt("awaiting_judge"));
  expect(stateOf(add(target, disbanded(4, A)))).toEqual(DONE);
});

it.each([
  { label: "合入", finished: by(2, "merged", A, { prNumber: 1 }) },
  { label: "负责人报做完", finished: by(2, "reported", A, { ...lead, reportKind: "done" }) },
])("甲组$label、组没散，乙组返修起了工人又解散：做完（早做完的组不挡返修）", ({ finished }) => {
  const target = add(openStore(), worker(1, A), finished, by(3, "group_started", B), worker(4, B));
  expect(stateOf(target)).toEqual(stillAt("coding"));
  expect(stateOf(add(target, disbanded(5, B)))).toEqual(DONE);
});

it("因解散做完以后 PR 才关掉：仍是做完；被踢出：回来", () => {
  const target = add(openStore(), worker(1, A), by(2, "merge_requested", A, { prNumber: 1 }), disbanded(3, A));
  expect(stateOf(add(target, by(4, "pr_closed", A, { prNumber: 1 })))).toEqual(DONE);
  expect(stateOf(add(target, by(5, "merge_ejected", A, { prNumber: 1 })))).toEqual(stillAt("ejected"));
});

it("带甲组查一张只有乙组记录的单：记录是空的，进度跟没有任何记录一样", () => {
  const target = add(openStore(), worker(1, B), by(2, "review_rejected", B, { step: "review", commit: "a".repeat(40) }));
  const seen = listByIssue(target, { projectId: PROJECT, issue: 101, groupId: A });
  expect(seen.entries).toEqual([]);
  expect(seen.progress).toEqual(listByIssue(target, { projectId: PROJECT, issue: 999, groupId: A }).progress);
  expect(openIssues(target, A)).toEqual([]);
});

it("带甲组查两组都做过的单：进度照两组的记录算，别组终端置空，组写甲组，记录原文只有本组的", () => {
  const target = add(openStore(),
    by(1, "group_started", A), worker(2, A), worker(3, B, "m1:w2"),
    by(4, "review_rejected", B, { step: "review", commit: "a".repeat(40) }), by(5, "handed_over", B, { terminalId: "m1:w2" }),
    by(6, "role_started", B, { step: "review", terminalId: "m1:r2" }));
  const issue = { projectId: PROJECT, issue: 101 };

  const whole = listByIssue(target, issue);
  const own = listByIssue(target, { ...issue, groupId: A });

  expect(whole.progress).toMatchObject({ rejections: { review: 1 }, steps: [{ stage: "reviewing", terminalId: "m1:r2" }] });
  expect(own.progress).toEqual({ ...whole.progress, steps: whole.progress.steps.map((step) => ({ ...step, terminalId: null })) });
  expect(own.entries.map((entry) => entry.groupId)).toEqual([A, A]);
  expect(listOpen(target, { groupId: A }).issues).toMatchObject([{ groupId: A, progress: own.progress }]);
  expect(listOpen(target, { groupId: B }).issues).toMatchObject([{ groupId: B, progress: { steps: [{ terminalId: "m1:r2" }] } }]);
});

it.each([
  { label: "写最近做过、还没解散的组（之后只记过结论的不算）", later: [by(3, "review_passed", B, { step: "review", commit: "a".repeat(40) })], groupId: A },
  { label: "最近做过的组解散了，写还开着的那个", later: [worker(3, B), disbanded(4, B)], groupId: A },
  {
    label: "做过的组都解散了，写最后做过的",
    later: [worker(3, B), disbanded(4, A), disbanded(5, B), by(6, "merge_ejected", A, { prNumber: 1 })], groupId: B,
  },
])("不带组查「没做完」的组：$label", ({ later, groupId }) => {
  const target = add(openStore(), worker(1, A), ...later);
  expect(listOpen(target, {}).issues).toMatchObject([{ issue: 101, groupId }]);
});

it("解散着按现在算：解散过的组又起了角色，另一个组解散不让单子做完", () => {
  const target = add(openStore(), worker(1, A), disbanded(2, A), worker(3, A), worker(4, B), disbanded(5, B));
  expect(stateOf(target)).toEqual(stillAt("coding"));
});

it("做过的组早散了、单子又送了合并：之后没做过的组解散，不让单子做完", () => {
  const request = by(3, "merge_requested", A, { prNumber: 1 });
  const target = add(openStore(), worker(1, A), disbanded(2, A), request, by(4, "issue_switched", B), disbanded(5, B));
  expect(stateOf(target)).toEqual(stillAt("merging"));
});
