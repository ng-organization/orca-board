// 组员报「做完」的几处边角：换了负责人以后旧的那位、单号写在最前面、组员被拒时撤占位。内存里跑，直接调收件那几个函数。
import { workGroupRosterDocName } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { DeliverReportOutcome } from "./work-group-inbox.ts";
import { reconcileSingleTerminalReport } from "./work-group-report-labels.ts";
import { deliverOrWithdrawReport } from "./work-group-report-refusal.ts";
import { CTX, GROUP_ID, LEAD, NOW, WAKE_DELAY_MS, inbox, queuedGroup, roster, target, type Rig } from "./work-group-report-test-fixture.ts";
import { resolveTerminalRef } from "./work-group-terminal-address.ts";

const NEW_LEAD = "m1:t2";
const MEMBER = "m1:t5";

afterEach(() => { vi.useRealTimers(); });

async function done(rig: Rig, from: string, seq: number, issue: number, summary = "all merged", dispatch: HerdrDispatchPort = rig.dispatch): Promise<DeliverReportOutcome> {
  const listed = (await rig.client.listTerminals(true)).terminals;
  return deliverOrWithdrawReport({
    ...target(rig, seq), herdrDispatch: dispatch, resolvedMember: resolveTerminalRef(from, CTX), role: "worker", fromRef: from, kind: "done", summary,
    links: ["https://example.com/pr/1"], recoveredFromLabel: false, nowIso: NOW, reportIssueNumber: issue, listedTerminals: listed,
  }, listed);
}

function changeLead(rig: Rig): void {
  rig.core.writeDocDirect(workGroupRosterDocName(GROUP_ID), { ...roster(rig), leadTerminalId: NEW_LEAD });
}

it("换了负责人以后：旧的那位报第一张收下但不换单，话送给新的那位；新的报才换", async () => {
  const rig = await queuedGroup();
  await rig.core.addTerminal(NEW_LEAD, { group: GROUP_ID, "orca.role": "lead" });
  changeLead(rig);

  const old = await done(rig, LEAD, 1, 101);
  expect(old).toMatchObject({ ok: true, deduplicated: false });
  expect(old).not.toHaveProperty("queueAdvanced");
  expect(roster(rig)).toMatchObject({ issueNumber: 101, issueQueue: [101, 102], completedIssues: [] });
  expect(rig.core.sendsTo(LEAD)).toEqual([]);
  expect(rig.core.sendsTo(NEW_LEAD)).toHaveLength(1);

  expect(await done(rig, NEW_LEAD, 1, 101)).toMatchObject({ ok: true, queueAdvanced: { completedIssue: 101, nextIssue: 102 } });
});

it("组员带的单号写在最前面：收件箱总结以它开头，叫醒的话在「第几号：」后面紧跟着它，写满 2000 字也一样", async () => {
  const rig = await queuedGroup();
  await rig.core.addTerminal(MEMBER, { group: GROUP_ID, "orca.role": "worker", "orca.ticket": "4321" });
  await done(rig, MEMBER, 1, 4321, "part finished");
  await done(rig, MEMBER, 2, 4321, "x".repeat(2000));
  expect(inbox(rig).map((entry) => entry.summary)).toEqual(["#4321 part finished", `#4321 ${"x".repeat(1994)}`]);
  const texts = rig.core.sendsTo(LEAD).map((send) => send.text);
  expect(texts).toEqual([expect.stringContaining("done #1: #4321 part finished"), expect.stringContaining("done #2: #4321 xxx")]);
});

it("组员带不相干的单号被拒：先看到标签放的占位撤掉，到点不叫醒负责人", async () => {
  const rig = await queuedGroup();
  await rig.core.addTerminal(MEMBER, { group: GROUP_ID, "orca.role": "worker", "orca.ticket": "4321", "orca.report": "done", "orca.report.seq": "1" });
  const seen = reconcileSingleTerminalReport({
    logger: { warn: () => undefined }, herdrClient: rig.client, herdrDispatch: rig.dispatch, address: "t5", machineCtx: CTX, nowIso: NOW,
    labels: { group: GROUP_ID, "orca.role": "worker", "orca.report": "done", "orca.report.seq": "1" }, reportLabelWakeDelayMs: WAKE_DELAY_MS,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(inbox(rig)).toMatchObject([{ seq: 1, recoveredFromLabel: true }]);

  const refused = await done(rig, MEMBER, 1, 999);
  expect(refused).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await (await seen).wakeSettled;
  expect(inbox(rig)).toEqual([]);
  expect(rig.core.sendsTo(LEAD)).toEqual([]);
});
