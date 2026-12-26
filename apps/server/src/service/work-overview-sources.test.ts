// 验收测试：#1418 第二段，进度总览的取数，不靠 GitHub 的几个来源。GitHub 那边在 work-overview-sources.github.test.ts。
// 口径见 #1347 留言里的取数表；看板、共享文档、提问是假的，流水账是真的内存数据库。
import { inspect } from "node:util";
import { WORK_GROUPS_INDEX_DOC_NAME, workGroupRosterDocName } from "@orca-board/contract";
import { expect, it } from "vitest";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import {
  HOUR_MS, JOURNAL_GAP, MINUTE_MS, OTHER_PROJECT, OverviewWorld, PROJECT, TERMINALS_GAP, ago, down, itemsOf, ok,
  type FakeAgent,
} from "./work-overview-sources-test-fixture.ts";

const GROUP = "wg-101-abc123";
const OTHER_GROUP = "wg-7-def456";
const UNREACHABLE = { code: "m2", name: "box2", state: "unreachable" } as const;

const waitingAgent = (agentId: string, fields: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> => ({
  agentId, agentName: "helper", waitingKind: "answer", question: null, since: ago(HOUR_MS), projectId: PROJECT, issueNumber: null, ...fields,
});
const byAgent = (items: readonly Readonly<Record<string, unknown>>[]): unknown[] =>
  items.toSorted((left, right) => String(left["agentId"]).localeCompare(String(right["agentId"])));

it("等你的 AI：只列等你的，起始时间用 statusSince，那句话从提问里取，单号从所在组的名册认", async () => {
  const world = new OverviewWorld();
  world.agents = [
    { id: "m1:t_member", name: "写取数的", statusSince: ago(3 * HOUR_MS), groupId: GROUP },
    { id: "m1:t_lead", waitingKind: "approval" },
    { id: "m1:t_alone", waitingKind: "login" },
    { id: "m1:t_busy", status: "working", groupId: GROUP },
  ];
  world.questions = { "m1:t_member": "接口先合还是等页面一起合？" };
  world.setGroups([
    { groupId: GROUP, issueNumber: 101, members: ["m1:t_member", "m1:t_busy"] },
    { groupId: OTHER_GROUP, issueNumber: 7, lead: "m1:t_lead" },
  ]);

  const { now, waitingAgents } = await world.load();

  expect(now).toBe(ago(0));
  expect({ ...waitingAgents, value: byAgent(itemsOf(waitingAgents)) }).toEqual(ok([
    waitingAgent("m1:t_alone", { waitingKind: "login" }),
    waitingAgent("m1:t_lead", { waitingKind: "approval", issueNumber: 7 }),
    waitingAgent("m1:t_member", { agentName: "写取数的", question: "接口先合还是等页面一起合？", since: ago(3 * HOUR_MS), issueNumber: 101 }),
  ]));
});

it("补充九第 4 条：一个 AI 有几条没答的，取最早的那条，跟卡片上是同一条；不拿别的 AI 的", async () => {
  const world = new OverviewWorld();
  world.agents = [{ id: "m1:t_a" }, { id: "m1:t_b" }];
  world.questions = { "m1:t_b": "另一个 AI 问的", "m1:t_a": ["先问的", "中间问的", "最后问的"] };
  expect(byAgent(itemsOf((await world.load()).waitingAgents))).toMatchObject([{ question: "先问的" }, { question: "另一个 AI 问的" }]);
});

it("等你的 AI：提问服务出错，AI 照列，那句话写 null", async () => {
  const world = new OverviewWorld();
  world.agents = [{ id: "m1:t_a" }];
  world.questionsError = new Error("boom");
  expect(itemsOf((await world.load()).waitingAgents)).toEqual([waitingAgent("m1:t_a")]);
});

it("等你的 AI：有机器没连上，那台上的照列，另带一个终端的缺口", async () => {
  const world = new OverviewWorld();
  world.machines = [UNREACHABLE, { code: "m3", name: "box3", state: "connected" }];
  world.agents = [{ id: "m1:t_a" }, { id: "m2:t_b" }];
  const { waitingAgents } = await world.load();
  expect({ ...waitingAgents, value: byAgent(itemsOf(waitingAgents)) }).toEqual(ok([waitingAgent("m1:t_a"), waitingAgent("m2:t_b")], TERMINALS_GAP));
});

it("看板整个取不到：等你的 AI 和项目写断了，流水账照常，GitHub 那两个不许当成齐的", async () => {
  const world = new OverviewWorld();
  world.boardError = new Error("boom");
  world.startWork(101);
  const { waitingAgents, projects, openIssues, reviewIssues } = await world.load();
  expect([waitingAgents, projects]).toEqual([down(TERMINALS_GAP), down(TERMINALS_GAP)]);
  expect(openIssues).toMatchObject({ ok: true, value: { issues: [{ issue: 101 }] }, gaps: [] });
  expect(reviewIssues.gaps, "不知道有哪些项目，就不知道漏没漏").not.toEqual([]);
});

it("终端连接断了、看板还留着旧样子：等你的 AI 和项目都要带终端的缺口", async () => {
  const world = new OverviewWorld();
  world.agents = [{ id: "m1:t_a" }];
  world.connected = false;
  const { waitingAgents, projects, groupQueues } = await world.load();
  expect(waitingAgents.gaps).toEqual([TERMINALS_GAP]);
  expect(projects.gaps).toEqual([TERMINALS_GAP]);
  expect(groupQueues).toEqual(down(TERMINALS_GAP));
});

it("收件箱接上后：没有工作组且调度收件箱为空时返回空列表且无缺口", async () => {
  expect((await new OverviewWorld().load()).openReports).toEqual(ok([]));
});

it.each([
  { mergedHours: 24, expected: [12, 11] },
  { mergedHours: 1, expected: [12] },
  { mergedHours: 72, expected: [13, 12, 11] },
])("刚做完：只取合入的，从现在往前 $mergedHours 小时", async ({ mergedHours, expected }) => {
  const world = new OverviewWorld();
  world.mergedHours = mergedHours;
  world.record("merged", 11, ago(23 * HOUR_MS), { prNumber: 911 });
  world.record("merged", 12, ago(30 * MINUTE_MS), { prNumber: 912 });
  world.record("merged", 13, ago(25 * HOUR_MS), { prNumber: 913 });
  world.record("handed_over", 14, ago(30 * MINUTE_MS));
  const { mergedEntries } = await world.load();
  expect(mergedEntries).toMatchObject({ ok: true, value: { unrecordedCount: 0 }, gaps: [] });
  const entries: unknown = Reflect.get(Object(mergedEntries.value), "entries");
  expect(entries).toHaveLength(expected.length);
  expect(entries).toEqual(expect.arrayContaining(expected.map((issue): unknown => expect.objectContaining({ kind: "merged", issue, prNumber: 900 + issue }))));
});

it("刚做完：几点合入没查到的单照样在，时间是 null", async () => {
  const world = new OverviewWorld();
  world.record("merged", 11, null, { prNumber: 911, recordedAt: ago(2 * HOUR_MS) });
  expect((await world.load()).mergedEntries).toMatchObject({ ok: true, value: { entries: [{ issue: 11, occurredAt: null, precision: "unknown" }] } });
});

it("流水账：在做的来自没做完的单，没记上的笔数两边都带着", async () => {
  const world = new OverviewWorld();
  world.startWork(101);
  world.startWork(7, OTHER_PROJECT);
  world.record("merged", 11, ago(HOUR_MS), { prNumber: 911 });
  world.leaveUnrecorded(101);
  world.leaveUnrecorded(102);

  const { openIssues, mergedEntries } = await world.load();

  expect(openIssues).toMatchObject({ ok: true, value: { unrecordedCount: 2 }, gaps: [] });
  expect(Reflect.get(Object(openIssues.value), "issues")).toEqual(expect.arrayContaining([
    expect.objectContaining({ projectId: PROJECT, issue: 101 }), expect.objectContaining({ projectId: OTHER_PROJECT, issue: 7 }),
  ]));
  expect(mergedEntries).toMatchObject({ ok: true, value: { unrecordedCount: 2 } });
});

it("流水账读不出来：在做、刚做完写断了，别的来源照常", async () => {
  const world = new OverviewWorld();
  world.agents = [{ id: "m1:t_a" }];
  world.setGroups([{ groupId: GROUP, issueNumber: 101 }]);
  world.store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  world.store.close();
  const { openIssues, mergedEntries, waitingAgents, groupQueues } = await world.load();
  expect([openIssues, mergedEntries]).toEqual([down(JOURNAL_GAP), down(JOURNAL_GAP)]);
  expect([waitingAgents, groupQueues]).toMatchObject([{ ok: true, gaps: [] }, { ok: true, gaps: [] }]);
});

const QUEUE = { projectId: PROJECT, currentIssue: 101, queuedIssues: [103, 102] };
const OTHER_QUEUE = { projectId: OTHER_PROJECT, currentIssue: 7, queuedIssues: [] };

function worldWithGroups(): OverviewWorld {
  const world = new OverviewWorld();
  world.setGroups([
    { groupId: GROUP, issueNumber: 101, issueQueue: [101, 103, 102] },
    { groupId: OTHER_GROUP, issueNumber: 7, projectId: OTHER_PROJECT },
  ]);
  return world;
}

it("各组排着的单：照名册的先后，去掉正在做的那张；解散了的组不列，也不算缺", async () => {
  const world = worldWithGroups();
  world.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP, OTHER_GROUP, "wg-9-zzz999"] });
  const { groupQueues } = await world.load();
  expect({ ...groupQueues, value: itemsOf(groupQueues).toSorted((left, right) => left.projectId.localeCompare(right.projectId)) }).toEqual(ok([QUEUE, OTHER_QUEUE]));
});

it.each([
  { label: "做完了、队列空了：没有正在做的", completedIssues: [101], issueQueue: [], currentIssue: null, queuedIssues: [] },
  { label: "做完了、后面还排着别的：没有正在做的，后面的照列", completedIssues: [101], issueQueue: [103], currentIssue: null, queuedIssues: [103] },
  { label: "做完了又重新排进来：照样是正在做的", completedIssues: [101], issueQueue: [101, 103], currentIssue: 101, queuedIssues: [103] },
  { label: "做完的是别的单：不受影响", completedIssues: [99], issueQueue: [], currentIssue: 101, queuedIssues: [] },
])("补充九第 3 条：名册停在 101 上，$label", async ({ completedIssues, issueQueue, currentIssue, queuedIssues }) => {
  const world = new OverviewWorld();
  world.setGroups([{ groupId: GROUP, issueNumber: 101, completedIssues, issueQueue }]);
  expect((await world.load()).groupQueues).toEqual(ok([{ projectId: PROJECT, currentIssue, queuedIssues }]));
});

it("各组排着的单：名册的目录读不出来是整个断了", async () => {
  const world = worldWithGroups();
  world.docErrors.set(WORK_GROUPS_INDEX_DOC_NAME, new Error("boom"));
  expect((await world.load()).groupQueues).toEqual(down(TERMINALS_GAP));
});

it.each([
  { label: "读的时候报错", spoil: (world: OverviewWorld) => { world.docErrors.set(workGroupRosterDocName(OTHER_GROUP), new Error("boom")); } },
  { label: "内容不成样子", spoil: (world: OverviewWorld) => { world.core.writeDocDirect(workGroupRosterDocName(OTHER_GROUP), { groupId: OTHER_GROUP }); } },
])("各组排着的单：只有一份名册$label，别的照列，带缺口", async ({ spoil }) => {
  const world = worldWithGroups();
  spoil(world);
  expect((await world.load()).groupQueues).toEqual(ok([QUEUE], TERMINALS_GAP));
});

const LIAISONS: readonly FakeAgent[] = [
  { id: "m1:t_old", role: "liaison", status: "idle", createdMs: 1_000 },
  { id: "m1:t_new", role: "liaison", status: "working", createdMs: 3_000 },
  { id: "m1:t_mid", role: "liaison", status: "idle", createdMs: 2_000 },
  { id: "m1:t_worker", role: "worker", status: "idle", createdMs: 9_000 },
  { id: "m1:t_elsewhere", role: "liaison", status: "idle", createdMs: 9_000, projectId: OTHER_PROJECT },
];
it.each([
  { label: "几个对接取最晚起的，不拿别的角色、别的项目的顶", agents: LIAISONS, expected: "m1:t_new" },
  { label: "最晚起的那个已经关了，取还开着的", agents: LIAISONS.map((agent) => (agent.id === "m1:t_new" ? { ...agent, status: "error" as const } : agent)), expected: "m1:t_mid" },
  { label: "没有对接就是 null", agents: LIAISONS.slice(3), expected: null },
])("项目：$label", async ({ agents, expected }) => {
  const world = new OverviewWorld();
  world.projects = [{ id: PROJECT, name: "widgets" }, { id: OTHER_PROJECT, name: "gadgets" }];
  world.agents = agents;
  const { projects } = await world.load();
  expect(projects).toEqual(ok(expect.arrayContaining([
    { projectId: PROJECT, projectName: "widgets", liaisonAgentId: expected },
    { projectId: OTHER_PROJECT, projectName: "gadgets", liaisonAgentId: "m1:t_elsewhere" },
  ])));
});

it("家目录：项目名、单名、那句话、AI 的名字都先换掉再出去", async () => {
  const world = new OverviewWorld();
  world.projects = [{ id: PROJECT, name: "/Users/alice/widgets" }];
  world.agents = [{ id: "m1:t_a", name: "/home/alice/app" }];
  world.questions = { "m1:t_a": "要不要删 /Users/alice/tmp？" };
  world.github.setIssues([{ number: 101, title: "清掉 /root/cache 里的旧文件" }]);
  const { projects, waitingAgents, issueInfo } = await world.load();
  expect(projects).toMatchObject({ value: [{ projectName: "~/widgets" }] });
  expect(waitingAgents).toMatchObject({ value: [{ agentName: "~/app", question: "要不要删 ~/tmp？" }] });
  expect(issueInfo).toMatchObject({ value: [{ title: "清掉 ~/cache 里的旧文件" }] });
});

it.each([
  { label: "看板", spoil: (world: OverviewWorld, error: Error) => { world.boardError = error; } },
  { label: "名册", spoil: (world: OverviewWorld, error: Error) => { world.docErrors.set(WORK_GROUPS_INDEX_DOC_NAME, error); } },
  { label: "一份名册", spoil: (world: OverviewWorld, error: Error) => { world.setGroups([{ groupId: GROUP, issueNumber: 101 }]); world.docErrors.set(workGroupRosterDocName(GROUP), error); } },
  { label: "查仓库地址", spoil: (world: OverviewWorld, error: Error) => { world.remotes = { [PROJECT]: error }; } },
])("$label 出错：记一条日志，里面没有路径和机器名", async ({ spoil }) => {
  const world = new OverviewWorld();
  world.machines = [{ code: "m2", name: "box2", state: "connected" }];
  spoil(world, new Error("connect box2 failed: /Users/alice/.herdr/core.sock"));
  await world.load();
  const text = inspect(world.logged, { depth: null });
  expect(world.logged).not.toEqual([]);
  expect(text).not.toMatch(/box2|alice|\/Users\//u);
});

const READONLY_APPROVAL_REASONS = [
  "status", "mismatch", "subagent", "unreadable", "too-long",
  "pending", "home-path", "screen-unavailable", "unreachable", "record-unavailable",
] as const;

it("等你的 AI：手起只读批准卡的内部原因代号不当问题正文返回，正常说明与 hook 卡照旧", async () => {
  const world = new OverviewWorld();
  const idFor = (code: string): string => `m1:t_${code.replaceAll("-", "_")}`;
  world.agents = [
    ...READONLY_APPROVAL_REASONS.map((code) => ({ id: idFor(code), waitingKind: "approval" as const })),
    { id: "m1:t_normal", waitingKind: "approval" },
    { id: "m1:t_hook", waitingKind: "approval" },
  ];
  world.approvals = {
    ...Object.fromEntries(READONLY_APPROVAL_REASONS.map((code, idx) => [idFor(code), { summary: code, toolName: idx === 0 ? "permission" : "Bash" }])),
    "m1:t_normal": { summary: "准备执行发布前检查" },
    "m1:t_hook": { source: "hook", answerableOnBoard: true, summary: "pending" },
  };

  const { waitingAgents } = await world.load();
  const byId = new Map(itemsOf(waitingAgents).map((item) => [String(item["agentId"]), item["question"]]));
  for (const code of READONLY_APPROVAL_REASONS) {
    expect(byId.get(idFor(code)), code).toBeNull();
  }
  expect(byId.get("m1:t_normal")).toBe("准备执行发布前检查");
  expect(byId.get("m1:t_hook")).toBe("pending");
});

it("等你的 AI：画面没读到的只读批准卡，那句话是 AI 问的原话", async () => {
  const world = new OverviewWorld();
  world.agents = [{ id: "m1:t_unread", waitingKind: "approval" }];
  world.approvals = { "m1:t_unread": { summary: "screen-unavailable", toolName: "permission", inputPreview: "可以跑发布前检查吗？" } };

  const { waitingAgents } = await world.load();
  expect(itemsOf(waitingAgents).map((item) => item["question"])).toEqual(["可以跑发布前检查吗？"]);
});

it("等你的 AI：画面没读到的选择题，后台给的是只读批准卡，那句话还是 AI 问的原话", async () => {
  const world = new OverviewWorld();
  world.agents = [{ id: "m1:t_unread_choice", waitingKind: "answer" }];
  world.approvals = { "m1:t_unread_choice": { summary: "screen-unavailable", toolName: "question", inputPreview: "answer: 可以继续吗？ (先停下 · 继续)" } };

  const { waitingAgents } = await world.load();
  expect(itemsOf(waitingAgents).map((item) => item["question"])).toEqual(["answer: 可以继续吗？ (先停下 · 继续)"]);
});
