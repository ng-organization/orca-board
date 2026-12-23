// 验收测试：组员报「做完」时带的单号「跟这一组有没有关系」怎么判（内存里跑，不起后台）。
// 入口是收上报的 runReportWorkGroupOp + #805 假 herdr-core；只看返回、owg-/oin- 文档、发给负责人的话和换单后的回收通知，
// 不看内部怎么判。读收件箱一律过 WorkGroupInboxDocSchema，写进去的内容超出契约就读不出来。
import {
  WorkGroupDocGroupIdSchema, WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, workGroupInboxDocName, workGroupRosterDocName,
  type ReportWorkGroupOutput, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore, toAddress } from "../testing/work-groups-805-core-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import type { WorkGroupResult } from "./work-group-access.ts";
import { runReportWorkGroupOp, type ReportAndWaitDeps } from "./work-group-report-ops.ts";

const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-4101-member");
const NOW = "2026-12-21T00:00:00.000Z";
const SHA = "a".repeat(64);
const LEAD = "m1:t1";
const MEMBER = "m1:t5";
const NEIGHBOR = "m1:t6";

const COMPLETED = 4100;
const HEAD = 4101;
const NEXT = 4102;
const LAST = 4103;
const WORKTREE_ISSUE = 4201;
const CLEANUP_ISSUE = 4202;
const SCRATCH_ISSUE = 4203;
const SESSION_ISSUE = 4204;
const OWN_TICKET = 4205;
const NEIGHBOR_TICKET = 4206;
const STRANGER = 4999;

const tearDowns: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (tearDowns.length > 0) await tearDowns.pop()?.();
});

interface World {
  readonly core: FakeWorkGroupCore;
  /** 换单以后的回收通知（onQueueAdvanced），记成「组号#单号」；没换单就不该有。 */
  readonly reaped: string[];
  readonly done: (from: string, seq: number, summary: string, issueNumber?: number) => Promise<WorkGroupResult<ReportWorkGroupOutput>>;
}

function rosterDoc(issueQueue: readonly number[]): unknown {
  return {
    groupId: GROUP_ID, projectId: "repo:abcdef0123456789", issueNumber: HEAD, issueQueue, completedIssues: [COMPLETED],
    leadTerminalId: LEAD, configVersion: SHA, createdAt: NOW, members: [],
    worktrees: [{ machineCode: "m1", branch: "feat/small", issueNumber: WORKTREE_ISSUE }, { machineCode: "m1", branch: "feat/untracked" }],
    pendingCleanupDirs: [{ machineCode: "m1", dirPath: "/tmp/fake-role", issueNumber: CLEANUP_ISSUE }],
    scratchDirs: [{ machineCode: "m1", path: "/tmp/fake-scratch", issueNumber: SCRATCH_ISSUE }],
    isolatedSessions: [{ machineCode: "m1", sessionName: "fake-session", issueNumber: SESSION_ISSUE }],
  };
}

function buildDeps(core: FakeWorkGroupCore, reaped: string[]): ReportAndWaitDeps {
  const herdrClient: HerdrClientPort = {
    ...core.client,
    setTerminalLabels: async (params) => {
      await core.setLabels(params.terminal, params.labels);
      const found = (await core.client.listTerminals(true)).terminals.find((t) => t.address === toAddress(params.terminal));
      if (found === undefined) throw new Error(`fake core has no terminal ${params.terminal}`);
      return found;
    },
  };
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const boardService = createBoardService({
    herdrClient, store, logger, eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1 }),
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  tearDowns.push(async () => {
    await boardService.stop();
    store.close();
  });
  return {
    ctx: { herdrClient, herdrDispatch: core.dispatch, boardService, store, configVersion: SHA, logger, nowIso: NOW },
    herdrClient, herdrDispatch: core.dispatch, waitListeners: new Map(), notifyWaiters: () => undefined,
    onQueueAdvanced: (groupId, completedIssue) => {
      reaped.push(`${groupId}#${String(completedIssue)}`);
      return Promise.resolve();
    },
  };
}

/** 一组：负责人 t1、报告的组员 t5（orca.ticket = OWN_TICKET）、另一个组员 t6（orca.ticket = NEIGHBOR_TICKET）。 */
async function createWorld(issueQueue: readonly number[], roles: { readonly lead: string; readonly member: string } = { lead: "lead", member: "worker" }): Promise<World> {
  const core = new FakeWorkGroupCore("/tmp/fake-work");
  await core.addTerminal(LEAD, { "orca.role": roles.lead, "orca.ticket": String(HEAD), "orca.name": `lead #${String(HEAD)}` });
  await core.addTerminal(MEMBER, { group: GROUP_ID, "orca.role": roles.member, "orca.ticket": String(OWN_TICKET) });
  await core.addTerminal(NEIGHBOR, { group: GROUP_ID, "orca.role": "worker", "orca.ticket": String(NEIGHBOR_TICKET) });
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), rosterDoc(issueQueue));
  core.writeDocDirect(workGroupInboxDocName(GROUP_ID), { groupId: GROUP_ID, entries: [] });
  const reaped: string[] = [];
  const deps = buildDeps(core, reaped);
  return {
    core, reaped,
    done: (from, seq, summary, issueNumber) => runReportWorkGroupOp(deps, {
      groupId: GROUP_ID, from, seq,
      report: { kind: "done", summary, links: ["https://example.com/pr"], evidence: "checks green", ...(issueNumber !== undefined ? { issueNumber } : {}) },
    }),
  };
}

function roster(world: World): WorkGroupRosterDoc {
  return WorkGroupRosterDocSchema.parse(world.core.readDoc(workGroupRosterDocName(GROUP_ID)).value);
}

function summaries(world: World): string[] {
  return WorkGroupInboxDocSchema.parse(world.core.readDoc(workGroupInboxDocName(GROUP_ID)).value).entries.map((entry) => entry.summary);
}

/** 发给负责人的话，去掉里面的组号（组号本身带着单号，不能算「看得出是哪张」）。 */
function wakeTexts(world: World): string[] {
  return world.core.sendsTo(LEAD).map((send) => send.text.replaceAll(GROUP_ID, "<group>"));
}

function queueOf(world: World): unknown {
  const { issueNumber, issueQueue, completedIssues, pendingQueueAdvance } = roster(world);
  return { issueNumber, issueQueue, completedIssues, pendingQueueAdvance, reaped: [...world.reaped] };
}

function footprint(world: World): unknown {
  return { roster: roster(world), summaries: summaries(world), wakes: wakeTexts(world), reaped: [...world.reaped] };
}

function issueMention(issue: number): RegExp {
  return new RegExp(`(?<!\\d)${String(issue)}(?!\\d)`, "u");
}

function expectAccepted(res: WorkGroupResult<ReportWorkGroupOutput>, label: string): void {
  expect(res, `${label}: 应收下且不带换单结果`).toMatchObject({ ok: true, output: { deduplicated: false } });
  expect(JSON.stringify(res), `${label}: 返回里不应说换了单`).not.toContain("queueAdvanced");
}

function expectRefused(res: WorkGroupResult<ReportWorkGroupOutput>, carried: number): void {
  expect(res).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  const text = JSON.stringify(res).replaceAll(GROUP_ID, "<group>");
  expect(text, "报错要写明带的是哪张").toMatch(issueMention(carried));
  expect(text, "报错要写明本组是哪张").toMatch(issueMention(HEAD));
}

const QUEUE = [HEAD, NEXT, LAST] as const;
const RELATED: readonly { readonly source: string; readonly issue: number }[] = [
  { source: "本组正在办的（队列第一张）", issue: HEAD },
  { source: "还在排队的", issue: NEXT },
  { source: "已经做完的", issue: COMPLETED },
  { source: "worktrees[] 登记的小单", issue: WORKTREE_ISSUE },
  { source: "pendingCleanupDirs[] 登记的小单", issue: CLEANUP_ISSUE },
  { source: "scratchDirs[] 登记的小单", issue: SCRATCH_ISSUE },
  { source: "isolatedSessions[] 登记的小单", issue: SESSION_ISSUE },
  { source: "上报终端自己 orca.ticket 标签上的小单", issue: OWN_TICKET },
];

describe.each([
  { group: "排着队的组", issueQueue: QUEUE },
  { group: "没排队的组", issueQueue: [] },
])("标准「工人带自己的小单号报得进去，负责人看得到是哪张」：$group", ({ issueQueue }) => {
  it.each(RELATED.filter(({ issue }) => issueQueue.length > 0 || issue !== NEXT))(
    "工人带$source 的单号报做完：收下、不换单，收件箱和叫醒负责人的话里都有这个单号",
    async ({ source, issue }) => {
      const world = await createWorld(issueQueue);
      const before = queueOf(world);

      expectAccepted(await world.done(MEMBER, 1, "part finished", issue), source);

      expect(queueOf(world), "当前单、队列、已做完和回收通知都不动").toEqual(before);
      expect(summaries(world)).toHaveLength(1);
      expect(summaries(world)[0], "收件箱里看得出是哪张").toMatch(issueMention(issue));
      expect(summaries(world)[0], "原来的话还在").toContain("part finished");
      expect(wakeTexts(world)).toHaveLength(1);
      expect(wakeTexts(world)[0], "叫醒的话里看得出是哪张").toMatch(issueMention(issue));
    },
  );
});

it("标准「看得到是哪张小单」：总结写满 2000 字时小单号也不会被截掉，收件箱条目仍合契约", async () => {
  const world = await createWorld(QUEUE);

  expectAccepted(await world.done(MEMBER, 1, "x".repeat(2000), WORKTREE_ISSUE), "写满的总结");

  expect(summaries(world)[0]).toMatch(issueMention(WORKTREE_ISSUE));
  expect(wakeTexts(world)[0]).toMatch(issueMention(WORKTREE_ISSUE));
});

it.each([
  { group: "排着队的组", issueQueue: QUEUE },
  { group: "没排队的组", issueQueue: [] },
])("标准「没关系的照旧拒收并说清楚」：$group 里工人带自己的小单收下，带不相干的单号、别的组员标签上的单号都拒收，写明带的和本组的，什么都不动", async ({ issueQueue }) => {
  const world = await createWorld(issueQueue);
  expectAccepted(await world.done(MEMBER, 1, "part finished", OWN_TICKET), "自己的小单");
  const settled = footprint(world);

  expectRefused(await world.done(MEMBER, 2, "part finished", STRANGER), STRANGER);
  expectRefused(await world.done(MEMBER, 2, "part finished", NEIGHBOR_TICKET), NEIGHBOR_TICKET);

  expect(footprint(world), "拒收后文档、叫醒都原样").toEqual(settled);
  expectAccepted(await world.done(MEMBER, 2, "part finished", OWN_TICKET), "拒收后同一序号改对了重报");
});

it("标准「工人带什么单号都不换」：带队列第一张不换；不带单号、只在总结里写 #号（第一张、不相干的、好几张）照旧收下也不换", async () => {
  const world = await createWorld(QUEUE);
  const before = queueOf(world);
  const texts = ["part finished", `finished #${String(HEAD)}`, `finished #${String(STRANGER)}`, `finished #${String(HEAD)} and #${String(NEXT)}`];

  expectAccepted(await world.done(MEMBER, 1, "part finished", HEAD), "带队列第一张");
  for (const [index, text] of texts.entries()) expectAccepted(await world.done(MEMBER, index + 2, text), text);

  expect(queueOf(world)).toEqual(before);
  expect(summaries(world)).toHaveLength(texts.length + 1);
  expect(wakeTexts(world)).toHaveLength(texts.length + 1);
});

it("标准「换单只认负责人」：看 leadTerminalId 不看角色标签——标着 lead 的组员报第一张不换；标着 worker 的负责人带组员的小单号、排队中的单号都拒收，报对才换一次", async () => {
  const world = await createWorld(QUEUE, { lead: "worker", member: "lead" });
  const before = queueOf(world);
  expectAccepted(await world.done(MEMBER, 1, "part finished", HEAD), "标着 lead 的组员");
  expect(queueOf(world)).toEqual(before);

  for (const wrong of [WORKTREE_ISSUE, COMPLETED, NEXT, OWN_TICKET]) expectRefused(await world.done(LEAD, 1, "all merged", wrong), wrong);
  expect(queueOf(world), "负责人报错单号不换").toEqual(before);

  expect(await world.done(LEAD, 1, "all merged", HEAD)).toMatchObject({ ok: true, output: { queueAdvanced: { completedIssue: HEAD, nextIssue: NEXT } } });
  const advanced = { issueNumber: NEXT, issueQueue: [NEXT, LAST], completedIssues: [COMPLETED, HEAD], pendingQueueAdvance: undefined, reaped: [`${GROUP_ID}#${String(HEAD)}`] };
  expect(queueOf(world)).toEqual(advanced);
  expect(await world.done(LEAD, 1, "all merged", HEAD)).toMatchObject({ ok: true, output: { deduplicated: true } });
  expect(queueOf(world), "同一条重发不再换").toEqual(advanced);
});
