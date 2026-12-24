// 验收测试：#1351「走到哪、从几点、做没做完」怎么算。纯函数，手摆记录，不碰数据库。
// 待实现（同目录 work-journal-progress.ts）：computeIssueProgress(entries)，entries 是一张单的 JournalEntry[]，
// 连同本组「解散」那几笔（issue 为 null）。口径见 #1351 的留言。模块在运行时读取：没写时跑不过，但能过类型检查与 lint。
import { expect, it } from "vitest";
import { z } from "zod";

const PROGRESS_MODULE = "./work-journal-progress.ts";
const ISSUE = 102;
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);

/** 第几分钟 → ISO 时间。 */
const at = (minute: number): string => new Date(Date.UTC(2026, 11, 20, 8, minute)).toISOString();

interface Entry {
  readonly kind: string;
  readonly occurredAt: string | null;
  readonly recordedAt: string;
  readonly [field: string]: unknown;
}

let count = 0;

function entry(minute: number, kind: string, fields: Readonly<Record<string, unknown>> = {}): Entry {
  count += 1;
  return {
    kind, id: `entry-${String(count)}`, occurredAt: at(minute), precision: "exact", recordedAt: at(minute), source: "live",
    projectId: "repo:0123456789abcdef", repo: "acme/widgets", groupId: "wg-102-abc123", issue: ISSUE,
    role: null, step: null, terminalId: null, agent: null, model: null, prNumber: null, commit: null, note: null,
    reportKind: null, isLead: null, ...fields,
  };
}

const start = (minute: number, step: string | null, terminalId: string): Entry =>
  entry(minute, "role_started", { step, terminalId, role: step === null ? "lead" : "member", isLead: step === null });
const end = (minute: number, step: string, terminalId: string): Entry =>
  entry(minute, "role_ended", { step, terminalId, role: "member", isLead: false });
const handOver = (minute: number, terminalId = "m1:w1"): Entry =>
  entry(minute, "handed_over", { step: "implement", terminalId, role: "member", isLead: false });
const verdict = (minute: number, kind: string, terminalId: string | null, commit: string): Entry =>
  entry(minute, kind, { step: kind.startsWith("review") ? "review" : "judge", terminalId, role: "member", commit });
const pr = (minute: number, kind: string, prNumber = 7): Entry => entry(minute, kind, { prNumber });
const leadDone = (minute: number): Entry =>
  entry(minute, "reported", { reportKind: "done", isLead: true, role: "lead", terminalId: "m1:lead" });
const disband = (minute: number): Entry => entry(minute, "group_disbanded", { issue: null });

const ProgressSchema = z.object({
  done: z.boolean(),
  startedAt: z.string().nullable(),
  mergedAt: z.string().nullable(),
  rejections: z.object({ review: z.number(), judge: z.number() }),
  atLeast: z.boolean(),
  fixesAfterMerge: z.array(z.object({ prNumber: z.number(), mergedAt: z.string() })),
  steps: z.array(z.object({
    stage: z.string(), since: z.string().nullable(), precision: z.string(), terminalId: z.string().nullable(), endedAt: z.string().nullable(),
  })),
});
type Progress = z.infer<typeof ProgressSchema>;

async function progressOf(entries: readonly Entry[]): Promise<Progress> {
  const loaded: unknown = await import(PROGRESS_MODULE);
  const compute: unknown = Reflect.get(Object(loaded), "computeIssueProgress");
  if (typeof compute !== "function") throw new Error(`${PROGRESS_MODULE} 没有导出函数 computeIssueProgress`);
  return ProgressSchema.parse(Reflect.apply(compute, undefined, [entries]));
}

/** 一步写成「哪一步@第几分钟 终端 结束@第几分钟」，没有的不写。 */
async function stepsOf(entries: readonly Entry[]): Promise<string[]> {
  const minute = (iso: string | null): string => (iso === null ? "查不到" : String((Date.parse(iso) - Date.parse(at(0))) / 60_000));
  return (await progressOf(entries)).steps
    .map((step) => [
      `${step.stage}@${minute(step.since)}`,
      ...(step.terminalId === null ? [] : [step.terminalId]),
      ...(step.endedAt === null ? [] : [`结束@${minute(step.endedAt)}`]),
    ].join(" "))
    .sort();
}

/** 工人 w1 第 10 分钟开工，第 20 分钟交出。 */
const HANDED = [start(10, "implement", "m1:w1"), handOver(20)];

// 一张单从头走到合入：左边是记下的一笔，右边是记完这笔以后走到哪。表里每一行至少出现一次。
const FLOW: readonly (readonly [Entry, string])[] = [
  [entry(0, "group_started"), "breakdown@0"],
  [start(5, "write_tests", "m1:v1"), "write_tests@5 m1:v1"],
  [start(10, "implement", "m1:w1"), "coding@10 m1:w1"],
  [handOver(20), "awaiting_review@20"],
  [start(25, "review", "m1:r1"), "reviewing@25 m1:r1"],
  [verdict(30, "review_rejected", "m1:r1", C1), "coding@30 m1:w1"],
  [handOver(40), "awaiting_review@40"],
  [start(45, "review", "m1:r2"), "reviewing@45 m1:r2"],
  [verdict(50, "review_passed", "m1:r2", C2), "awaiting_judge@50"],
  [start(55, "judge", "m1:j1"), "judging@55 m1:j1"],
  [verdict(60, "judge_rejected", "m1:j1", C2), "coding@60 m1:w1"],
  [handOver(70), "awaiting_review@70"],
  [handOver(72), "awaiting_review@70"],
  [start(75, "review", "m1:r3"), "reviewing@75 m1:r3"],
  [verdict(80, "review_passed", "m1:r3", C3), "awaiting_judge@80"],
  [start(85, "judge", "m1:j2"), "judging@85 m1:j2"],
  [verdict(90, "judge_passed", "m1:j2", C3), "awaiting_merge@90"],
  [pr(95, "merge_requested"), "merging@95"],
  [pr(97, "merge_timed_out"), "merging@95"],
  [pr(99, "merge_ejected"), "ejected@99"],
  [pr(101, "merge_requested"), "merging@101"],
  [pr(103, "pr_closed"), "pr_closed@103"],
  [pr(110, "merge_requested"), "merging@110"],
];

it.each(FLOW.map(([last, expected], index) => ({ index, kind: last.kind, expected })))(
  "「走到哪」表：第 $index 笔 $kind 以后是 $expected",
  async ({ index, expected }) => {
    expect(await stepsOf(FLOW.slice(0, index + 1).map(([item]) => item))).toEqual([expected]);
  },
);

it("走完一张单：合入后做完、没有下一步；开工取开组那刻，审查、验收各打回一轮，被踢出不算打回", async () => {
  expect(await progressOf([...FLOW.map(([item]) => item), pr(120, "merged")])).toEqual({
    done: true, startedAt: at(0), mergedAt: at(120), rejections: { review: 1, judge: 1 }, atLeast: false, fixesAfterMerge: [], steps: [],
  });
});

it("规则 1：按发生时间排，不按记下的先后；时间一样才按记下的先后", async () => {
  const lateNote = { ...handOver(20), recordedAt: at(60) };
  const rejected = verdict(30, "review_rejected", null, C1);
  expect(await stepsOf([lateNote, rejected, start(10, "implement", "m1:w1")])).toEqual(["coding@30 m1:w1"]);

  const sameMoment = (handedNotedAt: number): Entry[] => [
    start(10, "implement", "m1:w1"), { ...handOver(30), recordedAt: at(handedNotedAt) }, { ...rejected, recordedAt: at(40) },
  ];
  expect(await stepsOf(sameMoment(41))).toEqual(["awaiting_review@30"]);
  expect(await stepsOf(sameMoment(39))).toEqual(["coding@30 m1:w1"]);
});

it("规则 1：查不到时刻的按记下时间排，几点写查不到；「不晚于」照原样带出来", async () => {
  const unknown = { ...pr(50, "merge_requested"), occurredAt: null, precision: "unknown" };
  expect((await progressOf([...HANDED, unknown, { ...handOver(15), recordedAt: at(70) }])).steps)
    .toEqual([{ stage: "merging", since: null, precision: "unknown", terminalId: null, endedAt: null }]);
  const [step] = (await progressOf([...HANDED, { ...pr(50, "merge_requested"), precision: "no_later_than" }])).steps;
  expect(step).toMatchObject({ since: at(50), precision: "no_later_than" });
});

it("规则 1：表里没有的类型、没有步骤的起角色，都不改走到哪，也不算开工", async () => {
  const others = [
    start(21, null, "m1:lead"), entry(22, "lead_relaunched"), entry(23, "rework_reason"), entry(24, "mistake"),
    entry(25, "reported", { reportKind: "stuck", isLead: true }), entry(26, "report_label_only", { reportKind: "done", isLead: true }),
    entry(27, "reported", { reportKind: "done", isLead: false }),
  ];
  expect(await stepsOf([...HANDED, ...others])).toEqual(["awaiting_review@20"]);
  expect((await progressOf([start(3, null, "m1:lead"), entry(6, "issue_switched"), ...HANDED])).startedAt).toBe(at(6));
});

it("规则 2：换到这张单时还没有别的事才算拆单；先起了工人、交出，后来才换过来，仍是等审查，开工是起工人那刻", async () => {
  expect(await stepsOf([entry(5, "issue_switched")])).toEqual(["breakdown@5"]);
  const progress = await progressOf([...HANDED, entry(30, "issue_switched")]);
  expect(progress).toMatchObject({ done: false, startedAt: at(10), steps: [{ stage: "awaiting_review", since: at(20) }] });
});

it("开工查不到的写 null，不拿别的时刻顶", async () => {
  expect((await progressOf([handOver(20)])).startedAt).toBeNull();
});

const TWO_REVIEWS = [...HANDED, start(25, "review", "m1:r1"), start(26, "review", "m1:r2")];

it("规则 3：工人改完又交出，上一轮的审查才对旧提交打回：仍是等审查，打回照记", async () => {
  const entries = [...TWO_REVIEWS, verdict(30, "review_rejected", "m1:r1", C1), handOver(40), verdict(45, "review_rejected", "m1:r2", C2)];
  expect(await stepsOf(entries)).toEqual(["awaiting_review@40"]);
  expect((await progressOf(entries)).rejections).toEqual({ review: 2, judge: 0 });
});

it("规则 3：又起了工人就是新一轮，之前起的审查后来过了也不改走到哪", async () => {
  const entries = [...HANDED, start(25, "review", "m1:r1"), start(30, "implement", "m1:w2")];
  expect(await stepsOf(entries)).toEqual(["coding@30 m1:w2"]);
  expect(await stepsOf([...entries, verdict(35, "review_passed", "m1:r1", C1)])).toEqual(["coding@30 m1:w2"]);
});

it("规则 3：上一轮的审查没给结论就结束，下一轮不再返回它", async () => {
  const entries = [
    ...TWO_REVIEWS, end(28, "review", "m1:r1"), verdict(30, "review_rejected", "m1:r2", C1), handOver(40), start(45, "review", "m1:r3"),
  ];
  expect(await stepsOf(entries)).toEqual(["reviewing@45 m1:r3"]);
});

it("规则 4：同一轮里甲打回、乙后过同一个提交，仍是写代码；从打回那刻算，之后再起工人不重置", async () => {
  const rejected = [...TWO_REVIEWS, verdict(30, "review_rejected", "m1:r1", C1), verdict(35, "review_passed", "m1:r2", C1)];
  expect(await stepsOf(rejected)).toEqual(["coding@30 m1:w1"]);
  expect(await stepsOf([...rejected, start(38, "implement", "m1:w2")])).toEqual(["coding@30 m1:w2"]);
});

it.each([
  { step: "review", next: "awaiting_judge" },
  { step: "judge", next: "awaiting_merge" },
])("规则 4：没有起角色记录的「过」，提交在 $step 这一步已经被打回过，就只照记，不改走到哪", async ({ step, next }) => {
  const after = (commit: string, rejecter: string | null, passer: string | null): Promise<string[]> =>
    stepsOf([...HANDED, verdict(30, `${step}_rejected`, rejecter, commit), verdict(35, `${step}_passed`, passer, commit)]);
  expect(await after(C1, null, null)).toEqual(["coding@30 m1:w1"]);
  expect(await after(C1, "m1:s1", "m1:s2")).toEqual(["coding@30 m1:w1"]);
  expect(await after("none", null, null), "没有提交的不管").toEqual([`${next}@35`]);
  expect(await stepsOf([...HANDED, verdict(30, `${step}_rejected`, null, C1), verdict(35, `${step}_passed`, null, C2)])).toEqual([`${next}@35`]);
});

it("开组只让「因为解散才算做完」的单回来：合入、负责人报做完的，开组以后仍是做完", async () => {
  for (const finished of [[DONE_BY.合入], [DONE_BY.负责人报做完], [DONE_BY.合入, disband(55)]]) {
    expect(await progressOf([...HANDED, ...finished, entry(60, "group_started")])).toMatchObject({ done: true, steps: [] });
  }
});

it("规则 5：审查正在看，工人又报一次做完，仍是审查；几个没给结论就返回几条，审查和验收各写各的", async () => {
  expect(await stepsOf([...HANDED, start(25, "review", "m1:r1"), handOver(30)])).toEqual(["reviewing@25 m1:r1"]);
  expect((await progressOf(TWO_REVIEWS)).steps.map((step) => step.terminalId).sort()).toEqual(["m1:r1", "m1:r2"]);
  const passedOne = [...TWO_REVIEWS, verdict(30, "review_passed", "m1:r1", C1), start(32, "judge", "m1:j1")];
  expect(await stepsOf(passedOne)).toEqual(["judging@32 m1:j1", "reviewing@26 m1:r2"]);
});

it("规则 5：同一轮验收先过、审查后过，算等合并；还有审查没给结论就送了合并，算合并中", async () => {
  const early = [...HANDED, start(25, "review", "m1:r1"), start(26, "judge", "m1:j1"), verdict(30, "judge_passed", "m1:j1", C1)];
  expect(await stepsOf(early)).toEqual(["reviewing@25 m1:r1"]);
  expect(await stepsOf([...early, verdict(35, "review_passed", "m1:r1", C1)])).toEqual(["awaiting_merge@35"]);
  expect(await stepsOf([...early, pr(40, "merge_requested")])).toEqual(["merging@40"]);
});

it("补记的结论没有对应的起角色：按它自己的发生时间归到当时那一轮", async () => {
  expect(await stepsOf([...HANDED, verdict(30, "review_passed", null, C1)])).toEqual(["awaiting_judge@30"]);
  const rejected = [...HANDED, verdict(30, "review_rejected", null, C1)];
  expect(await stepsOf(rejected)).toEqual(["coding@30 m1:w1"]);
  expect(await stepsOf([...rejected, handOver(40), verdict(45, "review_passed", null, C2)])).toEqual(["awaiting_judge@45"]);
});

it("规则 6：没交出、没给结论就结束，仍写原来那一步，并写几点结束", async () => {
  expect(await stepsOf([start(5, "write_tests", "m1:v1"), end(8, "write_tests", "m1:v1")])).toEqual(["write_tests@5 m1:v1 结束@8"]);
  expect(await stepsOf([start(10, "implement", "m1:w1"), end(15, "implement", "m1:w1")])).toEqual(["coding@10 m1:w1 结束@15"]);
  expect(await stepsOf([...HANDED, start(25, "review", "m1:r1"), end(28, "review", "m1:r1")])).toEqual(["reviewing@25 m1:r1 结束@28"]);
  const judged = [...HANDED, verdict(30, "review_passed", null, C1), start(35, "judge", "m1:j1"), end(38, "judge", "m1:j1")];
  expect(await stepsOf(judged)).toEqual(["judging@35 m1:j1 结束@38"]);
});

it("规则 6：同一步后来又起了一个，只看后起的；打回以前就结束的工人不写结束", async () => {
  expect(await stepsOf([start(10, "implement", "m1:w1"), end(15, "implement", "m1:w1"), start(16, "implement", "m1:w2")]))
    .toEqual(["coding@10 m1:w2"]);
  const replaced = [...HANDED, start(25, "review", "m1:r1"), end(28, "review", "m1:r1"), start(29, "review", "m1:r2")];
  expect((await progressOf(replaced)).steps).toMatchObject([{ stage: "reviewing", terminalId: "m1:r2", endedAt: null }]);
  expect(await stepsOf([...replaced, verdict(33, "review_passed", "m1:r2", C1)])).toEqual(["awaiting_judge@33"]);

  const goneBefore = [...HANDED, end(22, "implement", "m1:w1"), verdict(30, "review_rejected", null, C1)];
  expect(await stepsOf(goneBefore)).toEqual(["coding@30 m1:w1"]);
});

const DONE_BY = { 合入: pr(50, "merged"), 负责人报做完: leadDone(50), 组解散: disband(50) } as const;

it.each(Object.entries(DONE_BY).map(([label, item]) => ({ label, item })))("规则 7：$label 算做完；换单、晚到的结论、没有步骤的起角色不让它回来", async ({ item }) => {
  const entries = [...TWO_REVIEWS, item];
  const done = { done: true, steps: [], mergedAt: item.kind === "merged" ? at(50) : null };
  expect(await progressOf(entries)).toMatchObject(done);
  const late = [entry(55, "issue_switched"), verdict(56, "review_passed", "m1:r1", C1), verdict(57, "review_rejected", "m1:r2", C1), start(58, null, "m1:lead")];
  expect(await progressOf([...entries, ...late])).toMatchObject(done);
});

it("规则 7：同一个 PR 合入以后又有一笔送合并，仍是做完；另一个 PR 的送合并让它回来", async () => {
  const merged = [...HANDED, pr(40, "merge_requested"), pr(50, "merged")];
  expect(await progressOf([...merged, pr(55, "merge_requested")])).toMatchObject({ done: true, steps: [] });
  expect(await progressOf([...merged, pr(55, "merge_requested", 8)]))
    .toMatchObject({ done: false, mergedAt: at(50), steps: [{ stage: "merging", since: at(55) }] });
});

it.each([
  { label: "又起角色", item: start(60, "implement", "m1:w2"), step: "coding@60 m1:w2" },
  { label: "交出", item: handOver(60), step: "awaiting_review@60" },
  { label: "送合并", item: pr(60, "merge_requested"), step: "merging@60" },
  { label: "被踢出", item: pr(60, "merge_ejected"), step: "ejected@60" },
  { label: "PR 关闭", item: pr(60, "pr_closed"), step: "pr_closed@60" },
])("规则 7：负责人报做完以后$label，算回没做完", async ({ item, step }) => {
  const entries = [...HANDED, verdict(30, "review_passed", null, C1), leadDone(50), item];
  expect((await progressOf(entries)).done).toBe(false);
  expect(await stepsOf(entries)).toEqual([step]);
});

it("规则 8：第一次合入以后再合入叫返修，另外列；合入时间仍是第一次的", async () => {
  const entries = [...HANDED, pr(50, "merged"), start(60, "implement", "m1:w2"), handOver(70, "m1:w2"), pr(75, "merge_requested", 8), pr(80, "merged", 8)];
  expect(await progressOf(entries)).toMatchObject({
    done: true, mergedAt: at(50), fixesAfterMerge: [{ prNumber: 8, mergedAt: at(80) }], steps: [],
  });
});

it("规则 9：审查或验收结束了又没有结论才写「至少」；还在看、给过结论、别的角色结束都不写", async () => {
  const reviewing = [...HANDED, end(22, "implement", "m1:w1"), start(25, "review", "m1:r1")];
  const atLeast = async (...more: readonly Entry[]): Promise<boolean> => (await progressOf([...reviewing, ...more])).atLeast;
  expect(await atLeast()).toBe(false);
  expect(await atLeast(verdict(28, "review_passed", "m1:r1", C1), end(30, "review", "m1:r1"))).toBe(false);
  expect(await atLeast(end(30, "review", "m1:r1"))).toBe(true);
  expect(await atLeast(start(31, "judge", "m1:j1"), end(33, "judge", "m1:j1"))).toBe(true);
});

it("打回几轮：同一步同一个提交只算一轮，审查和验收分开数；没有提交的设计稿被两个审查打回，算两轮", async () => {
  const entries = [
    ...TWO_REVIEWS, verdict(30, "review_rejected", "m1:r1", C1), verdict(31, "review_rejected", "m1:r2", C1), verdict(32, "judge_rejected", null, C1),
  ];
  expect((await progressOf(entries)).rejections).toEqual({ review: 1, judge: 1 });
  const design = [...TWO_REVIEWS, verdict(30, "review_rejected", "m1:r1", "none"), verdict(31, "review_rejected", "m1:r2", "none")];
  expect((await progressOf(design)).rejections).toEqual({ review: 2, judge: 0 });
});
