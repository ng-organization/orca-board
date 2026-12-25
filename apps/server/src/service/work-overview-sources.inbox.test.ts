// 验收测试：#1419 进度总览接上往上报的「要你定」（含要操作、没记答复、升级前留下的旧条目、标签补来的、调度收件箱、读不出来、答复命令消掉）。
// 口径见 #1419 正文与交接留言、#1347 与 #1342 的接口口径留言；字段名（unrecorded、beforeUpdate）在报告中标明。
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { DISPATCH, GROUP_A, ISSUE_A, LEAD, OWNER, PROJECT as ASKS_PROJECT, runAsksCleanups, startAsksRig } from "../testing/work-group-asks-test-fixture.ts";
import { buildWorkOverview } from "./work-overview-build.ts";
import { createWorkOverviewSources } from "./work-overview-sources.ts";
import {
  HOUR_MS, INBOX_GAP, MINUTE_MS, OTHER_PROJECT, OTHER_REMOTE, OverviewWorld, PROJECT, REVIEW_LABEL, ago, down, labeled, oldIssue,
  type Loaded,
} from "./work-overview-sources-test-fixture.ts";
import type { WorkOverviewInput } from "./work-overview-types.ts";

const GROUP = "wg-101-abc123";
const OTHER_GROUP = "wg-202-def456";
const SAFE_REPORT_ID = /^report\/[A-Za-z0-9_-]+$/u;
const anySafeReportId: unknown = expect.stringMatching(SAFE_REPORT_ID);
const INBOX_DOC = (groupId: string): string => `oin-${groupId}`;
const ROSTER_DOC = (groupId: string): string => `owg-${groupId}`;

type Fields = Readonly<Record<string, unknown>>;

const AskItemSchema = z.looseObject({
  id: z.string(),
  kind: z.string(),
  unrecorded: z.boolean(),
  question: z.string().nullable(),
  issue: z.looseObject({ projectId: z.string(), projectName: z.string().nullable(), number: z.number(), title: z.string().nullable() }).nullable(),
  agentName: z.string().nullable(),
  since: z.string().nullable(),
  target: z.looseObject({ type: z.string() }).nullable(),
});
const LegacyItemSchema = z.looseObject({ id: z.string(), question: z.string(), since: z.string() });
const WaitingBlockSchema = z.looseObject({
  status: z.string(),
  gaps: z.array(z.looseObject({ source: z.string() })),
  items: z.array(AskItemSchema).optional(),
  beforeUpdate: z.array(LegacyItemSchema).optional(),
});
type WaitingBlock = z.infer<typeof WaitingBlockSchema>;

afterEach(runAsksCleanups);

function makeAsk(fields: Fields = {}): Fields {
  return {
    question: "左栏入口叫「总览」还是「进度」？",
    options: ["总览", "进度"],
    recommendation: "总览",
    reason: "和导航一致",
    optionEffects: [null, null],
    version: 1,
    since: ago(30 * MINUTE_MS),
    fromLead: true,
    issueNumber: 101,
    projectId: PROJECT,
    ...fields,
  };
}

function inboxEntry(id: string, fields: Fields = {}, ask: Fields | null = {}): Fields {
  const [, seq = "1"] = id.split("#");
  return {
    id,
    seq: Number(seq),
    time: ago(10 * MINUTE_MS),
    from: "m1:t_lead",
    role: "lead",
    kind: "decide",
    summary: "左栏入口叫「总览」还是「进度」？ -> 总览",
    links: [],
    read: false,
    ...(ask === null ? {} : { ask: makeAsk(ask) }),
    ...fields,
  };
}

const ANSWER = {
  at: ago(5 * MINUTE_MS),
  by: { kind: "owner", terminalId: null },
  text: "叫总览",
  via: "sent",
  deliveredTo: "m1:t_lead",
};

function putInbox(world: OverviewWorld, groupId: string, entries: readonly Fields[]): void {
  world.core.writeDocDirect(INBOX_DOC(groupId), { groupId, entries });
}

function buildFrom(loaded: Loaded): WaitingBlock {
  const overview = buildWorkOverview(z.custom<WorkOverviewInput>().parse(loaded));
  return WaitingBlockSchema.parse(overview.waiting);
}

function worldWithGroup(agents: OverviewWorld["agents"] = [{ id: "m1:t_lead", name: "负责人", role: "lead", status: "idle", groupId: GROUP }]): OverviewWorld {
  const world = new OverviewWorld();
  world.agents = agents;
  world.setGroups([{ groupId: GROUP, issueNumber: 101, lead: "m1:t_lead" }]);
  world.github.setIssues([{ number: 101, title: "进度总览接上要你定" }]);
  return world;
}

it("报一条要你定：有现任对接去对接，没有对接去报的 AI；用 ask.since、ask.question，并脱敏家目录", async () => {
  const withLiaison = worldWithGroup([
    { id: "m1:t_lead", name: "负责人", role: "lead", status: "idle", groupId: GROUP },
    { id: "m1:t_liaison", name: "对接", role: "liaison", status: "idle" },
  ]);
  putInbox(withLiaison, GROUP, [inboxEntry("t_lead#1", { time: ago(5 * MINUTE_MS) }, { question: "删掉 /Users/alice/tmp 吗？", since: ago(45 * MINUTE_MS) })]);

  const waiting1 = buildFrom(await withLiaison.load());
  expect(waiting1.status).toBe("ok");
  expect(waiting1.gaps).toEqual([]);
  expect(waiting1.beforeUpdate).toEqual([]);
  expect(waiting1.items).toEqual([expect.objectContaining({
    id: anySafeReportId,
    kind: "answer",
    unrecorded: false,
    question: "删掉 ~/tmp 吗？",
    since: ago(45 * MINUTE_MS),
    issue: { projectId: PROJECT, projectName: "widgets", number: 101, title: "进度总览接上要你定" },
    target: { type: "agent", agentId: "m1:t_liaison" },
  })]);

  const withoutLiaison = worldWithGroup();
  putInbox(withoutLiaison, GROUP, [inboxEntry("t_lead#1")]);
  const waiting2 = buildFrom(await withoutLiaison.load());
  expect(waiting2.items).toEqual([expect.objectContaining({
    kind: "answer",
    unrecorded: false,
    target: { type: "agent", agentId: "m1:t_lead" },
  })]);
});

it("needs 是 act 的标 kind=act；只列负责人和调度收件箱的 decide，工人报的和 done/stuck 不列", async () => {
  const world = worldWithGroup();
  putInbox(world, GROUP, [
    inboxEntry("t_lead#1", {}, { needs: "act", steps: ["打开设置", "点确认"] }),
    inboxEntry("t_worker#1", { from: "m1:t_worker", role: "worker" }, { fromLead: false, question: "工人问负责人的" }),
    inboxEntry("t_lead#2", { kind: "done", summary: "做完了" }, null),
    inboxEntry("t_lead#3", { kind: "stuck", summary: "卡住了" }, null),
    inboxEntry("t_worker#2", { from: "m1:t_worker", role: "worker", summary: "工人旧条目" }, null),
  ]);
  putInbox(world, DISPATCH, [
    inboxEntry("t_dispatch#1", { from: "m1:t_dispatch", role: "dispatcher" }, { fromLead: false, question: "调度报的", issueNumber: null }),
    inboxEntry("t_dispatch#2", { from: "m1:t_dispatch", role: "dispatcher", kind: "done", summary: "调度完成" }, null),
  ]);

  const waiting = buildFrom(await world.load());
  expect(waiting.items?.map((item) => [item.question, item.kind, item.issue === null])).toEqual([
    ["左栏入口叫「总览」还是「进度」？", "act", false],
    ["调度报的", "answer", true],
  ]);
  expect(waiting.beforeUpdate).toEqual([]);
});

it("已读未答的照列，答过或被顶掉的消失；没记答复的一直挂着，排在等着回答的后面、要核对的前面", async () => {
  const world = worldWithGroup();
  world.setGroups([{ groupId: GROUP, issueNumber: 102, completedIssues: [101], lead: "m1:t_lead" }]);
  world.github.setIssues([
    { number: 101, title: "已做完的单" },
    { number: 102, title: "还在做的单" },
    { number: 103, title: "等核对的单", labels: [REVIEW_LABEL], timeline: [labeled(ago(3 * HOUR_MS))] },
  ]);
  putInbox(world, GROUP, [
    inboxEntry("t_lead#1", { read: true }, { question: "已读未答", issueNumber: 102, since: ago(20 * MINUTE_MS) }),
    inboxEntry("t_lead#2", { answer: ANSWER }, { question: "已答复", issueNumber: 102, since: ago(50 * MINUTE_MS) }),
    inboxEntry("t_lead#3", { supersededBy: "t_lead#1" }, { question: "被顶掉", issueNumber: 102, since: ago(60 * MINUTE_MS) }),
    inboxEntry("t_lead#4", {}, { question: "单做完但没记答复", issueNumber: 101, since: ago(2 * HOUR_MS) }),
    inboxEntry("t_lead#5", {}, { question: "要操作但没记答复", needs: "act", steps: ["核对"], issueNumber: 101, since: ago(90 * MINUTE_MS) }),
    inboxEntry("t_lead#6", { answer: ANSWER }, { question: "单做完但已答", issueNumber: 101, since: ago(4 * HOUR_MS) }),
  ]);

  const waiting = buildFrom(await world.load());
  expect(waiting.items?.map((item) => [item.question, item.kind, item.unrecorded])).toEqual([
    ["已读未答", "answer", false],
    ["单做完但没记答复", "answer", true],
    ["要操作但没记答复", "act", true],
    ["等核对的单", "review", false],
  ]);
});

it("升级前留下的旧条目合成 beforeUpdate，不进 items，用 summary 和 time；只有它们时 items 为空", async () => {
  const world = worldWithGroup();
  world.machines = [{ code: "m2", name: "box2", state: "connected" }];
  putInbox(world, GROUP, [
    inboxEntry("box2/t_lead#1", { from: "m2:t_lead", role: "lead", summary: "旧问题 /home/alice/a", time: ago(2 * HOUR_MS) }, null),
    inboxEntry("t_lead#2", { role: "lead", summary: "已补记的旧问题", time: ago(3 * HOUR_MS), answer: { ...ANSWER, via: "received", deliveredTo: null } }, null),
  ]);

  const waiting = buildFrom(await world.load());
  expect(waiting.status).toBe("ok");
  expect(waiting.items).toEqual([]);
  expect(waiting.beforeUpdate).toEqual([{
    id: anySafeReportId,
    question: "旧问题 ~/a",
    since: ago(2 * HOUR_MS),
  }]);
  expect(JSON.stringify(waiting.beforeUpdate)).not.toContain("box2");
});

it("断线期间只从标签补来的照列进 items，显示 summary，不猜单号，单子做完也不变成没记答复", async () => {
  const world = worldWithGroup();
  world.setGroups([{ groupId: GROUP, issueNumber: 101, completedIssues: [101], lead: "m1:t_lead" }]);
  putInbox(world, GROUP, [
    inboxEntry("t_lead#1", { recoveredFromLabel: true, summary: "从标签补来的那句话", time: ago(25 * MINUTE_MS) }, null),
    inboxEntry("t_worker#1", { from: "m1:t_worker", role: "worker", recoveredFromLabel: true, summary: "工人补来的" }, null),
  ]);

  const waiting = buildFrom(await world.load());
  expect(waiting.beforeUpdate).toEqual([]);
  expect(waiting.items).toEqual([expect.objectContaining({
    kind: "answer",
    unrecorded: false,
    question: "从标签补来的那句话",
    since: ago(25 * MINUTE_MS),
    issue: null,
  })]);
});

it("调度收件箱的条目：没有单号时 issue 为 null；有 projectId 时去对应项目对接，没有时去报的 AI", async () => {
  const world = worldWithGroup([
    { id: "m1:t_dispatch", name: "调度", role: "dispatcher", status: "idle" },
    { id: "m1:t_liaison", name: "对接", role: "liaison", status: "idle", projectId: PROJECT },
  ]);
  world.projects = [{ id: PROJECT, name: "widgets" }, { id: OTHER_PROJECT, name: "gadgets" }];
  world.github.setIssues([{ number: 12, title: "小工具的 12 号单" }], "github.com/acme/gadgets");
  putInbox(world, DISPATCH, [
    inboxEntry("t_dispatch#1", { from: "m1:t_dispatch", role: "dispatcher" }, { fromLead: false, projectId: PROJECT, issueNumber: null, question: "有项目的无单问题", since: ago(40 * MINUTE_MS) }),
    inboxEntry("t_dispatch#2", { from: "m1:t_dispatch", role: "dispatcher" }, { fromLead: false, projectId: null, issueNumber: null, question: "无项目的无单问题", since: ago(30 * MINUTE_MS) }),
    inboxEntry("t_dispatch#3", { from: "m1:t_dispatch", role: "dispatcher" }, { fromLead: false, projectId: OTHER_PROJECT, issueNumber: 12, question: "别的项目的单", since: ago(20 * MINUTE_MS) }),
  ]);

  const waiting = buildFrom(await world.load());
  expect(waiting.items?.map((item) => [item.question, item.issue?.number ?? null, item.issue?.projectId ?? null, item.target])).toEqual([
    ["有项目的无单问题", null, null, { type: "agent", agentId: "m1:t_liaison" }],
    ["无项目的无单问题", null, null, { type: "agent", agentId: "m1:t_dispatch" }],
    ["别的项目的单", 12, OTHER_PROJECT, { type: "agent", agentId: "m1:t_dispatch" }],
  ]);
});

it("条目编号带机器名和斜杠时换成合规又不变、不撞车、不泄机器名的 report/ 编号", async () => {
  const world = worldWithGroup();
  world.machines = [{ code: "m2", name: "box2", state: "connected" }];
  world.setGroups([
    { groupId: GROUP, issueNumber: 101, lead: "m1:t_lead" },
    { groupId: OTHER_GROUP, issueNumber: 202, lead: "m1:t_lead" },
  ]);
  putInbox(world, GROUP, [
    inboxEntry("box2/t_lead#3", { from: "m2:t_lead" }, { question: "A" }),
    inboxEntry("box2/t_lead#4", { from: "m2:t_lead" }, { question: "B" }),
  ]);
  putInbox(world, OTHER_GROUP, [inboxEntry("box2/t_lead#3", { from: "m2:t_lead" }, { question: "C" })]);
  putInbox(world, DISPATCH, [inboxEntry("box2/t_lead#3", { from: "m2:t_lead", role: "dispatcher" }, { fromLead: false, question: "D", issueNumber: null })]);

  const first = buildFrom(await world.load()).items?.map((item) => item.id) ?? [];
  const second = buildFrom(await world.load()).items?.map((item) => item.id) ?? [];
  expect(first).toHaveLength(4);
  expect(new Set(first).size).toBe(4);
  expect(first).toEqual(second);
  for (const id of first) {
    expect(id).toMatch(SAFE_REPORT_ID);
    expect(id).not.toContain("box2");
  }
});

it.each([
  { label: "某个组收件箱读出错", spoil: (world: OverviewWorld) => { world.docErrors.set(INBOX_DOC(OTHER_GROUP), new Error("boom")); } },
  { label: "某个组收件箱格式不对", spoil: (world: OverviewWorld) => { world.core.writeDocDirect(INBOX_DOC(OTHER_GROUP), { groupId: OTHER_GROUP, entries: "bad" }); } },
  { label: "某个组花名册读出错", spoil: (world: OverviewWorld) => { world.docErrors.set(ROSTER_DOC(OTHER_GROUP), new Error("boom")); } },
  { label: "调度收件箱读出错", spoil: (world: OverviewWorld) => { world.docErrors.set(INBOX_DOC(DISPATCH), new Error("boom")); } },
])("收件箱部分读不出来（$label）：别的来源和可读收件箱照列，并带 inbox 缺口", async ({ spoil }) => {
  const world = worldWithGroup([
    { id: "m1:t_lead", name: "负责人", role: "lead", status: "idle", groupId: GROUP },
    { id: "m1:t_wait", name: "工人", role: "worker", status: "waiting", waitingKind: "answer", groupId: GROUP },
  ]);
  world.setGroups([
    { groupId: GROUP, issueNumber: 101, lead: "m1:t_lead" },
    { groupId: OTHER_GROUP, issueNumber: 202, lead: "m1:t_lead" },
  ]);
  world.github.setIssues([{ number: 101, title: "等核对", labels: [REVIEW_LABEL], timeline: [labeled(ago(HOUR_MS))] }]);
  putInbox(world, GROUP, [inboxEntry("t_lead#1", {}, { question: "可读组的提问" })]);
  spoil(world);

  const loaded = await world.load();
  expect(loaded.openReports.gaps).toEqual([INBOX_GAP]);
  const waiting = buildFrom(loaded);
  expect(waiting.status).toBe("ok");
  expect(waiting.gaps).toEqual([INBOX_GAP]);
  expect(waiting.items?.map((item) => item.question)).toEqual(expect.arrayContaining(["可读组的提问", "等核对"]));
});

it("所有收件箱都读不出来：openReports 判为断了（不返回空），另外两类也断时 waiting 为 unavailable", async () => {
  const world = new OverviewWorld();
  world.boardError = new Error("board down");
  world.docErrors.set("owg-index", new Error("index down"));
  world.docErrors.set(INBOX_DOC(DISPATCH), new Error("dispatch down"));
  world.remotes = { [PROJECT]: new Error("github down") };

  const loaded = await world.load();
  expect(loaded.openReports).toEqual(down(INBOX_GAP));
  const waiting = buildFrom({
    ...loaded,
    waitingAgents: { ok: false, gaps: [{ source: "terminals", projectId: null, githubReason: null }] },
    reviewIssues: { ok: false, gaps: [{ source: "github", projectId: PROJECT, githubReason: "failed" }] },
  });
  expect(waiting.status).toBe("unavailable");
  expect(waiting.gaps).toEqual(expect.arrayContaining([INBOX_GAP]));
});

it("接真的上报和答复服务：未到点（只 acceptAnswer）仍在；deliverAnswer 后消掉；旧条目 --received 后从 beforeUpdate 消掉", async () => {
  const rig = await startAsksRig();
  const deps = rig.serviceDeps();
  const sources = createWorkOverviewSources({
    ...deps,
    githubRefreshSeconds: 60,
    mergedHours: 24,
    projectResolver: { resolveProject: () => Promise.resolve({ kind: "local", id: PROJECT, machineCode: "m1", name: "widgets" }), lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined },
    questionService: z.custom<Parameters<typeof createWorkOverviewSources>[0]["questionService"]>().parse({
      listQuestions: () => Promise.resolve({ serverTime: rig.nowIso, totalCount: 0, questions: [], groups: [] }),
    }),
    githubCli: {
      readJson: () => Promise.resolve({ ok: true, data: [] }),
      readApi: () => Promise.resolve({ ok: true, data: [] }),
    },
  });
  const loadWaiting = async (): Promise<WaitingBlock> => WaitingBlockSchema.parse(buildWorkOverview(await sources.load()).waiting);

  const reported = await rig.report(GROUP_A, "m1:t1", 1, {
    kind: "decide",
    question: "先合接口还是先合页面？",
    options: ["先合接口", "一起合"],
    recommendation: "先合接口",
    reason: "页面依赖接口",
  });
  expect(reported.ok).toBe(true);
  const entryId = reported.ok ? reported.output.entryId ?? "t1#1" : "t1#1";

  const beforeAnswer = await loadWaiting();
  expect(beforeAnswer.items).toEqual([expect.objectContaining({
    kind: "answer",
    unrecorded: false,
    question: "先合接口还是先合页面？",
    target: { type: "agent", agentId: "m1:t8" },
  })]);

  const accepted = await rig.accept(OWNER, { entryId, text: "先合接口" });
  expect((await loadWaiting()).items, "只 accept 未 deliver（#1537 撤回期）仍算没答").toHaveLength(1);

  expect((await rig.deliver(accepted)).ok).toBe(true);
  expect((await loadWaiting()).items, "答完后不再出现").toEqual([]);

  const reportedAct = await rig.report(GROUP_A, "m1:t1", 2, {
    kind: "decide",
    question: "请打开控制台点一下发布",
    options: ["已打开", "稍后"],
    recommendation: "已打开",
    reason: "需要人工确认",
    needs: "act",
    steps: ["打开控制台"],
  });
  expect(reportedAct.ok).toBe(true);
  const actEntryId = reportedAct.ok ? reportedAct.output.entryId ?? "t1#2" : "t1#2";
  rig.putRoster(GROUP_A, { completedIssues: [ISSUE_A] });

  const whileUnrecorded = await loadWaiting();
  expect(whileUnrecorded.items).toEqual([expect.objectContaining({ kind: "act", unrecorded: true, question: "请打开控制台点一下发布" })]);

  expect((await rig.answer(OWNER, { entryId: actEntryId, text: "已点完" })).ok).toBe(true);
  expect((await loadWaiting()).items).toEqual([]);

  rig.putInbox(GROUP_A, [
    ...rig.inbox(GROUP_A),
    { id: "t1#9", seq: 9, time: rig.nowIso, from: "t1", role: "lead", kind: "decide", summary: "旧问题待补记", links: [], read: false },
  ]);
  expect((await loadWaiting()).beforeUpdate).toEqual([expect.objectContaining({ question: "旧问题待补记" })]);

  expect((await rig.answer(LEAD, { entryId: "t1#9", text: "当时已在终端答过", received: true })).ok).toBe(true);
  expect((await loadWaiting()).beforeUpdate).toEqual([]);
  expect(ASKS_PROJECT).toBe(PROJECT);
});

// 单子报做完以后还挂着的「没记答复」，它的单早就关了、不在任何列表里；调度点名的单，项目里也可能没有别的来源提到。
it("只有收件箱提到的单也去问单名：做完很久没记答复的，和别处没提到的项目里的", async () => {
  const world = worldWithGroup();
  world.setGroups([{ groupId: GROUP, issueNumber: 102, completedIssues: [101], lead: "m1:t_lead" }]);
  world.github.setIssues([oldIssue(101, { title: "很久以前做完的单" }), { number: 102, title: "还在做的单" }]);
  world.github.setIssues([{ number: 12, title: "别的项目的单" }], OTHER_REMOTE);
  putInbox(world, GROUP, [inboxEntry("t_lead#1", {}, { issueNumber: 101, since: ago(2 * HOUR_MS) })]);
  putInbox(world, DISPATCH, [
    inboxEntry("t_dispatch#1", { from: "m1:t_dispatch", role: "dispatcher" }, { fromLead: false, projectId: OTHER_PROJECT, issueNumber: 12, since: ago(HOUR_MS) }),
  ]);

  const waiting = buildFrom(await world.load());
  expect(waiting.items?.map((item) => [item.issue?.number, item.issue?.title])).toEqual([
    [12, "别的项目的单"],
    [101, "很久以前做完的单"],
  ]);
});
