// 上报标签与正式上报的内存夹具：假 herdr-core 上排着两张单的组，直接调收件那几个函数，等待时长当参数传，时钟是假的。
import {
  ProjectIdSchema, WorkGroupDocGroupIdSchema, WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, workGroupInboxDocName, workGroupRosterDocName,
  type ReportPayload, type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { expect, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { summarizeReportPayload, type DeliverReportOutcome, type ReportTarget } from "./work-group-inbox.ts";
import { reconcileSingleTerminalReport } from "./work-group-report-labels.ts";
import { deliverOrWithdrawReport, withdrawRefusedReport } from "./work-group-report-refusal.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

export const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-101-refuse");
export const LEAD = "m1:t1";
export const NOW = "2026-12-22T00:00:00.000Z";
export const CTX: MachineLookupContext = { byCode: new Map(), byName: new Map() };
export const WAKE_DELAY_MS = 50;

export interface Rig {
  readonly core: FakeWorkGroupCore;
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  readonly warnings: string[];
}

/** 排着 #101、#102 两张单的组；负责人终端贴着组号。 */
export async function queuedGroup(): Promise<Rig> {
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
export async function seeLabel(rig: Rig, seq: number, closeSignal?: AbortSignal): Promise<void> {
  const { wakeSettled } = await reconcileSingleTerminalReport({
    logger: { warn: (event) => { rig.warnings.push(event); } },
    herdrClient: rig.client, herdrDispatch: rig.dispatch, address: "t1", machineCtx: CTX, nowIso: NOW,
    labels: { group: GROUP_ID, "orca.role": "lead", "orca.report": "done", "orca.report.seq": String(seq) },
    reportLabelWakeDelayMs: WAKE_DELAY_MS, ...(closeSignal !== undefined ? { closeSignal } : {}),
  });
  await wakeSettled;
}

export function target(rig: Rig, seq: number): ReportTarget {
  return { herdrClient: rig.client, herdrDispatch: rig.dispatch, groupId: GROUP_ID, resolvedMember: resolveTerminalRef(LEAD, CTX), role: "lead", seq, machineCtx: CTX };
}

export async function formal(rig: Rig, seq: number, issue: number): Promise<DeliverReportOutcome> {
  const payload: ReportPayload = { kind: "done", summary: `Finished #${String(issue)}`, links: ["https://example.com/pr/1"], evidence: "green" };
  const params = { ...target(rig, seq), ...summarizeReportPayload(payload), fromRef: LEAD, recoveredFromLabel: false, nowIso: NOW };
  return deliverOrWithdrawReport(params, (await rig.client.listTerminals(true)).terminals);
}

export async function withdraw(rig: Rig, seq: number): Promise<void> {
  await withdrawRefusedReport(target(rig, seq), (await rig.client.listTerminals(true)).terminals);
}

export function inbox({ core }: Rig): readonly WorkGroupInboxEntry[] {
  return WorkGroupInboxDocSchema.parse(core.readDoc(workGroupInboxDocName(GROUP_ID)).value).entries;
}

export function roster({ core }: Rig): WorkGroupRosterDoc {
  return WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(GROUP_ID)).value);
}

export function wakes({ core }: Rig): string[] {
  return core.sendsTo(LEAD).map((send) => send.text);
}

/** 换单写进了组文档，正式那句还没进收件箱，后台就断了。 */
export async function cutAfterAdvance(rig: Rig): Promise<void> {
  const dying: HerdrDispatchPort = {
    ...rig.dispatch,
    setDoc: (params) => (params.name === workGroupInboxDocName(GROUP_ID) || rig.dispatch.setDoc === undefined
      ? Promise.reject(new Error("backend gone")) : rig.dispatch.setDoc(params)),
  };
  await expect(formal({ ...rig, dispatch: dying }, 1, 101)).rejects.toThrow("backend gone");
  expect(roster(rig)).toMatchObject({ issueQueue: [102], pendingQueueAdvance: { seq: 1 } });
}
