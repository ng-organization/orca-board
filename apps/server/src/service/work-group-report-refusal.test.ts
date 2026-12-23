// 上报标签先到、正式的后到（或被拒、或一直没来）时，两份文档和叫醒各是什么样。
// 真后台的先后、重启由 testing/ 下的集成测试管；这里在内存假核心上直接调函数，等待时长当参数传。
import {
  ProjectIdSchema, WorkGroupDocGroupIdSchema, WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, workGroupInboxDocName, workGroupRosterDocName,
  type ReportPayload, type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { deliverWorkGroupReport, summarizeReportPayload, type DeliverReportOutcome } from "./work-group-inbox.ts";
import { reconcileSingleTerminalReport } from "./work-group-report-labels.ts";
import { runInReportLane } from "./work-group-report-lane.ts";
import { parseRefusedReportRef, withdrawRefusedReport } from "./work-group-report-refusal.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-101-refuse");
const LEAD = "m1:t1";
const NOW = "2026-12-22T00:00:00.000Z";
const CTX: MachineLookupContext = { byCode: new Map(), byName: new Map() };
const WAKE_DELAY_MS = 50;

afterEach(() => { vi.useRealTimers(); });

interface Rig {
  readonly core: FakeWorkGroupCore;
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  readonly warnings: string[];
}

/** 排着 #101、#102 两张单的组；负责人终端贴着组号。 */
async function queuedGroup(): Promise<Rig> {
  vi.useFakeTimers();
  const core = new FakeWorkGroupCore("/tmp/work-refusal");
  await core.addTerminal(LEAD, { group: GROUP_ID, "orca.role": "lead" });
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    groupId: GROUP_ID, projectId: ProjectIdSchema.parse("repo:abcdef0123456789"), issueNumber: 101, issueQueue: [101, 102],
    leadTerminalId: LEAD, configVersion: "a".repeat(64), createdAt: NOW, members: [], worktrees: [],
  });
  core.writeDocDirect(workGroupInboxDocName(GROUP_ID), { groupId: GROUP_ID, entries: [] });
  const client: HerdrClientPort = {
    ...core.client,
    setTerminalLabels: async (params) => {
      await core.setLabels(params.terminal, params.labels);
      const found = (await core.client.listTerminals(true)).terminals.find((t) => t.address === params.terminal);
      if (found === undefined) throw new Error("missing terminal");
      return found;
    },
  };
  return { core, client, dispatch: core.dispatch, warnings: [] };
}

/** 看到一次标签，连后台那段等待和叫醒一起等完。 */
async function seeLabel(rig: Rig, seq: number, closeSignal?: AbortSignal): Promise<void> {
  const { wakeSettled } = await reconcileSingleTerminalReport({
    logger: { warn: (event) => { rig.warnings.push(event); } },
    herdrClient: rig.client, herdrDispatch: rig.dispatch, address: "t1", machineCtx: CTX, nowIso: NOW,
    labels: { group: GROUP_ID, "orca.role": "lead", "orca.report": "done", "orca.report.seq": String(seq) },
    reportLabelWakeDelayMs: WAKE_DELAY_MS, ...(closeSignal !== undefined ? { closeSignal } : {}),
  });
  await wakeSettled;
}

function target(rig: Rig, seq: number) {
  return { herdrClient: rig.client, herdrDispatch: rig.dispatch, groupId: GROUP_ID, resolvedMember: resolveTerminalRef(LEAD, CTX), role: "lead", seq, machineCtx: CTX };
}

function formal(rig: Rig, seq: number, issue: number): Promise<DeliverReportOutcome> {
  const payload: ReportPayload = { kind: "done", summary: `Finished #${String(issue)}`, links: ["https://example.com/pr/1"], evidence: "green" };
  return deliverWorkGroupReport({ ...target(rig, seq), ...summarizeReportPayload(payload), fromRef: LEAD, recoveredFromLabel: false, nowIso: NOW });
}

async function withdraw(rig: Rig, seq: number): Promise<void> {
  await withdrawRefusedReport(target(rig, seq), (await rig.client.listTerminals(true)).terminals);
}

function inbox({ core }: Rig): readonly WorkGroupInboxEntry[] {
  return WorkGroupInboxDocSchema.parse(core.readDoc(workGroupInboxDocName(GROUP_ID)).value).entries;
}

function roster({ core }: Rig): WorkGroupRosterDoc {
  return WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(GROUP_ID)).value);
}

function wakes({ core }: Rig): string[] {
  return core.sendsTo(LEAD).map((send) => send.text);
}

it("只有标签：等的时候不叫醒也不推进序号，到点叫一次；同一个标签看到几次都只叫一次", async () => {
  const rig = await queuedGroup();
  const sightings = [seeLabel(rig, 1), seeLabel(rig, 1)];
  await vi.advanceTimersByTimeAsync(0);
  expect(inbox(rig)).toMatchObject([{ seq: 1, recoveredFromLabel: true }]);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS - 1);
  expect(wakes(rig)).toEqual([]);
  expect(roster(rig).members).toEqual([]);

  await vi.advanceTimersByTimeAsync(1);
  await Promise.all(sightings);
  await seeLabel(rig, 1);
  expect(wakes(rig)).toHaveLength(1);
  expect(roster(rig)).toMatchObject({ issueQueue: [101, 102], members: [{ deliveredReportSeq: 1 }] });
});

it.each([{ when: "等叫醒的时候", woken: false }, { when: "已经按占位叫醒过", woken: true }])("$when正式的到了：换一次单，占位换成正式那句", async ({ woken }) => {
  const rig = await queuedGroup();
  const seen = seeLabel(rig, 1);
  if (woken) {
    await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
    await seen;
  }
  expect(await formal(rig, 1, 101)).toMatchObject({ ok: true, deduplicated: false, queueAdvanced: { completedIssue: 101, nextIssue: 102 } });
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await seen;
  expect(await formal(rig, 1, 101)).toEqual({ ok: true, deduplicated: true, deliveredReportSeq: 1 });
  expect(inbox(rig)).toMatchObject([{ summary: "Finished #101", recoveredFromLabel: false }]);
  expect(roster(rig)).toMatchObject({ issueQueue: [102], completedIssues: [101] });
  expect(wakes(rig)).toHaveLength(woken ? 2 : 1);
});

it("正式的被拒：撤掉占位、到点不叫醒、再看到标签不补回来；同一个序号改对了照常换单", async () => {
  const rig = await queuedGroup();
  const seen = seeLabel(rig, 1);
  expect(await formal(rig, 1, 999)).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  await withdraw(rig, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await seen;
  await seeLabel(rig, 1);
  expect(inbox(rig)).toEqual([]);
  expect(wakes(rig)).toEqual([]);

  expect(await formal(rig, 1, 101)).toMatchObject({ ok: true, deduplicated: false });
  expect(inbox(rig)).toMatchObject([{ summary: "Finished #101" }]);
  expect(roster(rig).issueQueue).toEqual([102]);
  expect(wakes(rig)).toHaveLength(1);
});

it("被拒时终端上贴着这个序号、后台还没看到：记住被拒过，标签晚到也不放占位", async () => {
  const rig = await queuedGroup();
  await rig.core.setLabels(LEAD, { "orca.report": "done", "orca.report.seq": "1" });
  await withdraw(rig, 1);
  await seeLabel(rig, 1);
  expect(inbox(rig)).toEqual([]);
  expect(wakes(rig)).toEqual([]);
});

it("没贴过这个序号的标签就被拒：两份文档原样不动；已经收下的正式那条也不动", async () => {
  const rig = await queuedGroup();
  await rig.core.setLabels(LEAD, { "orca.report": "done", "orca.report.seq": "7" });
  await withdraw(rig, 1);
  expect(rig.core.docSets).toEqual([]);

  await formal(rig, 7, 101);
  const before = rig.core.docSets.length;
  await withdraw(rig, 7);
  expect(rig.core.docSets).toHaveLength(before);
});

it("等的时候后台关了：不叫醒、不推进序号；重启后再看到标签重新等，最后叫一次", async () => {
  const rig = await queuedGroup();
  const closing = new AbortController();
  const old = seeLabel(rig, 1, closing.signal);
  await vi.advanceTimersByTimeAsync(0);
  expect(inbox(rig)).toMatchObject([{ seq: 1, recoveredFromLabel: true }]);
  closing.abort();
  await old;
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS * 2);
  await seeLabel(rig, 1, closing.signal);
  expect(wakes(rig)).toEqual([]);

  const revived = seeLabel(rig, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await revived;
  expect(wakes(rig)).toHaveLength(1);
  expect(inbox(rig)).toHaveLength(1);
});

/** 换单写进了组文档，正式那句还没进收件箱，后台就断了。 */
async function cutAfterAdvance(rig: Rig): Promise<void> {
  const dying: HerdrDispatchPort = {
    ...rig.dispatch,
    setDoc: (params) => (params.name === workGroupInboxDocName(GROUP_ID) || rig.dispatch.setDoc === undefined
      ? Promise.reject(new Error("backend gone")) : rig.dispatch.setDoc(params)),
  };
  await expect(formal({ ...rig, dispatch: dying }, 1, 101)).rejects.toThrow("backend gone");
  expect(roster(rig)).toMatchObject({ issueQueue: [102], pendingQueueAdvance: { seq: 1 } });
}

it("换到一半断了，标签先叫醒过负责人：叫它接着做下一张，换单记录留着，正式的重发照样收下、不再换", async () => {
  const rig = await queuedGroup();
  await cutAfterAdvance(rig);
  const seen = seeLabel(rig, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await seen;
  expect(wakes(rig)).toEqual([expect.stringContaining("Please continue with #102")]);
  expect(roster(rig).pendingQueueAdvance).toBeDefined();

  expect(await formal(rig, 1, 101)).toMatchObject({ ok: true, deduplicated: false });
  expect(inbox(rig)).toMatchObject([{ summary: "Finished #101" }]);
  expect(roster(rig)).toMatchObject({ issueQueue: [102], completedIssues: [101] });
  expect(roster(rig).pendingQueueAdvance).toBeUndefined();
});

it("换到一半断了、正式的一直没重发：叫醒过以后，下一张单照常能报完", async () => {
  const rig = await queuedGroup();
  await cutAfterAdvance(rig);
  expect(await formal(rig, 2, 102), "还没跟负责人说过，先拦着").toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
  const seen = seeLabel(rig, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await seen;
  expect(await formal(rig, 2, 102)).toMatchObject({ ok: true, queueAdvanced: { completedIssue: 102, nextIssue: null } });
  expect(roster(rig)).toMatchObject({ issueQueue: [], completedIssues: [101, 102] });
});

it("正式那句已进、叫醒那一步失败：不算办完，中间夹一条被拒的也不算，同一个序号重发会接着叫", async () => {
  const rig = await queuedGroup();
  const dispatch: HerdrDispatchPort = { ...rig.dispatch, sendToTerminal: () => Promise.reject(new Error("send boom")) };
  const stuck = { ...target(rig, 1), kind: "stuck" as const, summary: "build: token", links: [], fromRef: LEAD, recoveredFromLabel: false, nowIso: NOW };
  await expect(deliverWorkGroupReport({ ...stuck, herdrDispatch: dispatch })).rejects.toThrow("send boom");
  await rig.core.setLabels(LEAD, { "orca.report": "stuck", "orca.report.seq": "1" });
  await withdraw(rig, 1);
  expect(await deliverWorkGroupReport(stuck)).toMatchObject({ ok: true, deduplicated: false });
  expect(wakes(rig)).toHaveLength(1);
  expect(inbox(rig)).toHaveLength(1);
});

it("同一个人排队时，前一条失败不挡后一条", async () => {
  const lane = target(await queuedGroup(), 1);
  const failed = runInReportLane(lane, () => Promise.reject(new Error("first failed")));
  const next = runInReportLane(lane, () => Promise.resolve("ran"));
  await expect(failed).rejects.toThrow("first failed");
  await expect(next).resolves.toBe("ran");
});

it("字段不齐的上报：组号、来源、序号认得出才给撤占位用", () => {
  expect(parseRefusedReportRef({ groupId: GROUP_ID, from: LEAD, seq: 1, report: { kind: "done" } })).toEqual({ groupId: GROUP_ID, from: LEAD, seq: 1 });
  expect(parseRefusedReportRef({ groupId: GROUP_ID, from: LEAD, seq: "x", report: {} })).toBeNull();
  expect(parseRefusedReportRef(null)).toBeNull();
});

it("一个人的上报卡在叫醒负责人上：另一个人的照样报完", async () => {
  const rig = await queuedGroup();
  const sending = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const blocked: HerdrDispatchPort = {
    ...rig.dispatch,
    sendToTerminal: async (params) => {
      sending.resolve(undefined);
      await release.promise;
      return rig.dispatch.sendToTerminal(params);
    },
  };
  const first = formal({ ...rig, dispatch: blocked }, 1, 101);
  await sending.promise;

  const member = { ...target(rig, 1), resolvedMember: resolveTerminalRef("m1:t5", CTX), role: "worker", fromRef: "m1:t5" };
  expect(await deliverWorkGroupReport({ ...member, kind: "stuck", summary: "build: token", links: [], recoveredFromLabel: false, nowIso: NOW }))
    .toMatchObject({ ok: true, deduplicated: false });

  release.resolve(undefined);
  expect(await first).toMatchObject({ ok: true, queueAdvanced: { nextIssue: 102 } });
  expect(inbox(rig).map((entry) => entry.from)).toEqual([LEAD, "m1:t5"]);
  expect(roster(rig).members.map((m) => m.deliveredReportSeq)).toEqual([1, 1]);
});

it("标签到点叫醒失败：记一条告警、不往外抛，也不算叫过，再看到标签会重新叫", async () => {
  const rig = await queuedGroup();
  const failing: Rig = { ...rig, dispatch: { ...rig.dispatch, sendToTerminal: () => Promise.reject(new Error("send boom")) } };
  const seen = seeLabel(failing, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await seen;
  expect(rig.warnings).toEqual(["work_group_report_label_wake_failed"]);

  const again = seeLabel(rig, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await again;
  expect(wakes(rig)).toHaveLength(1);
});
