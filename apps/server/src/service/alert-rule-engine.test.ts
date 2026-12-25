// 提醒规则状态机：稳住窗长、离开就撤、已推上锁与重置、更要紧照推、重连快照。合并窗的行为在 alert-merge-buffer.test.ts。
import { ProjectSummarySchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  DEFAULT_ALERT_HOLD_MS,
  DEFAULT_ALERT_MERGE_WINDOW_MS,
  DEFAULT_ALERT_WORKING_RESET_MS,
  type AlertRuleEngine,
  type AlertSnapshotOptions,
  type AlertSnapshotReason,
} from "./alert-rule-engine.ts";
import {
  PROJECT_TODO, advanceTo, agentEntry, setupAlertClock, snapshotOf, startEngine, type AgentState,
} from "./alert-rule-engine-test-fixture.ts";

setupAlertClock();

const A = "m1:t1";
const B = "m1:t2";
const C = "m1:t3";
const REMOTE = "m2:t9";
const LATER = 120_000;

it("waiting 稳住 3000ms，再经 3000ms 合并窗，进入后第 6000ms 发出单条提醒", async () => {
  const h = startEngine({ baseline: [agentEntry(A, "idle", { name: "Claude" })] });
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval", { name: "Claude" }));
  await advanceTo(5_999);
  expect(h.alerts()).toHaveLength(0);
  await advanceTo(6_000);
  expect(h.alerts()).toHaveLength(1);
  expect(h.alerts()[0]).toMatchObject({ severity: "waiting", waitingKind: "approval", merged: false, agentCount: 1, tag: `agent:${A}` });
  expect(h.alerts()[0]?.items).toMatchObject([{ agentId: A, agentName: "Claude", projectName: "orca-board", waitingKind: "approval" }]);
  expect(h.pushTags()).toEqual([`agent:${A}`]);
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
});

it.each(["new_reply", "error"] as const)("%s 稳住 1500ms，进入后第 4500ms 发出", async (state) => {
  const h = startEngine({ baseline: [agentEntry(A, "working")] });
  h.engine.onAgentUpserted(agentEntry(A, state, { turnSeq: 2 }));
  await advanceTo(4_499);
  expect(h.alerts()).toHaveLength(0);
  await advanceTo(4_500);
  expect(h.alerts()).toHaveLength(1);
  expect(h.alerts()[0]).toMatchObject({ severity: state, waitingKind: null, merged: false, agentCount: 1, tag: `agent:${A}` });
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
});

it("idle、working、unreported 与 machineReachable: false 的远端 AI 都不触发", async () => {
  const h = startEngine({ baseline: [agentEntry(A, "idle"), agentEntry(REMOTE, "idle")] });
  let t = 0;
  for (const state of ["working", "unreported", "idle", "working", "idle"] as const) {
    h.engine.onAgentUpserted(agentEntry(A, state));
    t += 10_000;
    await advanceTo(t);
  }
  for (const state of ["waiting:approval", "error", "new_reply"] as const) {
    h.engine.onAgentUpserted(agentEntry(REMOTE, state, { unreachable: true, turnSeq: 2 }));
    t += 10_000;
    await advanceTo(t);
  }
  await advanceTo(t + LATER);
  expect(h.alerts()).toHaveLength(0);
  expect(h.pushTags()).toHaveLength(0);
});

it("初始快照里已处在三类状态的 AI 只记基线，之后重复同一状态（仅 activity 变化）也不触发", async () => {
  const baseline = [agentEntry(A, "waiting:approval"), agentEntry(B, "error"), agentEntry(C, "new_reply")];
  const h = startEngine({ baseline });
  await advanceTo(10_000);
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval", { activity: "still asking" }));
  h.engine.onAgentUpserted(agentEntry(B, "error", { activity: "still broken" }));
  h.engine.onAgentUpserted(agentEntry(C, "new_reply", { activity: "same turn" }));
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(0);
  expect(h.pushTags()).toHaveLength(0);
});

it("baselineOnly: true 只记基线并撤掉在途稳住期与合并窗；后续同状态不触发，baselineOnly: false 或真正新变化照常触发", async () => {
  const h = startEngine({ baseline: [] });
  h.engine.onAgentUpserted({ ...agentEntry(A, "waiting:approval"), baselineOnly: true });
  h.engine.onAgentUpserted({ ...agentEntry(B, "error"), baselineOnly: true });
  h.engine.onAgentUpserted({ ...agentEntry(C, "new_reply", { turnSeq: 1 }), baselineOnly: true });
  await advanceTo(10_000);
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval", { activity: "same waiting" }));
  h.engine.onAgentUpserted(agentEntry(B, "error", { activity: "same error" }));
  h.engine.onAgentUpserted(agentEntry(C, "new_reply", { turnSeq: 1, activity: "same reply" }));
  await advanceTo(20_000);
  expect(h.alerts()).toHaveLength(0);
  expect(h.pushTags()).toHaveLength(0);

  // 已进合并窗的 B 与还在稳住期的 A 收到 baselineOnly: true 时，在途提醒一并撤掉。
  h.engine.onAgentUpserted(agentEntry(B, "working"));
  await advanceTo(26_000);
  h.engine.onAgentUpserted(agentEntry(B, "error"));
  await advanceTo(28_000);
  h.engine.onAgentUpserted(agentEntry(A, "error"));
  await advanceTo(29_000);
  h.engine.onAgentUpserted({ ...agentEntry(B, "error"), baselineOnly: true });
  h.engine.onAgentUpserted({ ...agentEntry(A, "error"), baselineOnly: true });
  await advanceTo(40_000);
  expect(h.alerts()).toHaveLength(0);

  // baselineOnly: false 显式传入时不压制新变化。
  h.engine.onAgentUpserted({ ...agentEntry(REMOTE, "error"), baselineOnly: false });
  await advanceTo(LATER);
  expect(h.alerts()).toMatchObject([{ severity: "error", tag: `agent:${REMOTE}` }]);
  expect(h.pushTags()).toEqual([`agent:${REMOTE}`]);
});

it("稳住期内重复 upsert 同一状态不算新进入，不推迟、不重复触发", async () => {
  const h = startEngine({ baseline: [agentEntry(A, "idle")] });
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval"));
  await advanceTo(1_000);
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval", { activity: "tick 1" }));
  await advanceTo(2_000);
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval", { activity: "tick 2" }));
  await advanceTo(6_000);
  expect(h.alerts()).toHaveLength(1);
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval", { activity: "tick 3" }));
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
});

it.each<{ state: AgentState; how: string; atMs: number; leave: (engine: AlertRuleEngine) => void }>([
  { state: "waiting:approval", how: "转 idle", atMs: 2_999, leave: (engine) => { engine.onAgentUpserted(agentEntry(A, "idle", { turnSeq: 2 })); } },
  { state: "waiting:login", how: "终端被移除", atMs: 2_000, leave: (engine) => { engine.onAgentRemoved(A); } },
  { state: "new_reply", how: "转 working", atMs: 1_499, leave: (engine) => { engine.onAgentUpserted(agentEntry(A, "working", { turnSeq: 2 })); } },
  { state: "new_reply", how: "被看过", atMs: 1_000, leave: (engine) => { engine.onAgentMarkedRead(A); } },
  { state: "error", how: "终端被移除", atMs: 1_000, leave: (engine) => { engine.onAgentRemoved(A); } },
  { state: "error", how: "转 idle", atMs: 1_499, leave: (engine) => { engine.onAgentUpserted(agentEntry(A, "idle", { turnSeq: 2 })); } },
])("$state 稳住期内第 $atMs 毫秒$how，计时器撤销，之后绝不补发", async ({ state, atMs, leave }) => {
  const h = startEngine({ baseline: [agentEntry(A, "working")] });
  h.engine.onAgentUpserted(agentEntry(A, state, { turnSeq: 2 }));
  await advanceTo(atMs);
  leave(h.engine);
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(0);
  expect(h.pushTags()).toHaveLength(0);
});

it("离开后再进入，从再进入时刻重新稳住，旧计时器不会到点触发", async () => {
  const h = startEngine({ baseline: [agentEntry(A, "idle")] });
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval"));
  await advanceTo(2_000);
  h.engine.onAgentUpserted(agentEntry(A, "idle"));
  await advanceTo(2_500);
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval"));
  await advanceTo(6_000);
  expect(h.alerts()).toHaveLength(0);
  await advanceTo(8_500);
  expect(h.alerts()).toHaveLength(1);
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
});

it("new_reply 状态没变但 turnSeq 前进，算新进入，要发", async () => {
  const h = startEngine({ baseline: [agentEntry(A, "new_reply", { turnSeq: 1 })] });
  h.engine.onAgentUpserted(agentEntry(A, "new_reply", { turnSeq: 2 }));
  await advanceTo(5_000);
  expect(h.alerts()).toMatchObject([{ severity: "new_reply" }]);
});

async function pushedWaiting(): Promise<ReturnType<typeof startEngine>> {
  const h = startEngine({ baseline: [agentEntry(A, "idle")] });
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval"));
  await advanceTo(6_000);
  expect(h.alerts()).toHaveLength(1);
  return h;
}

it("已推 waiting 后 working 不足 5 秒、或闪一下 idle，再回 waiting 都不重推", async () => {
  const h = await pushedWaiting();
  h.engine.onAgentUpserted(agentEntry(A, "working"));
  await advanceTo(10_000);
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval"));
  await advanceTo(30_000);
  h.engine.onAgentUpserted(agentEntry(A, "idle"));
  await advanceTo(30_200);
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval"));
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
  expect(h.pushTags()).toHaveLength(1);
});

it("已推 waiting 后变成 new_reply（更低一级）不重推", async () => {
  const h = await pushedWaiting();
  await advanceTo(7_000);
  h.engine.onAgentUpserted(agentEntry(A, "new_reply", { turnSeq: 2 }));
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
});

it("连续 working 满 5000ms 后再进入 waiting，重新推", async () => {
  const h = await pushedWaiting();
  h.engine.onAgentUpserted(agentEntry(A, "working"));
  await advanceTo(11_100);
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval"));
  await advanceTo(17_100);
  expect(h.alerts()).toHaveLength(2);
  expect(h.alerts()[1]).toMatchObject({ severity: "waiting", tag: `agent:${A}` });
  expect(h.pushTags()).toEqual([`agent:${A}`, `agent:${A}`]);
});

it("交办人看过（onAgentMarkedRead）后，闪 idle 再进入 waiting 重新推", async () => {
  const h = await pushedWaiting();
  await advanceTo(6_500);
  h.engine.onAgentMarkedRead(A);
  h.engine.onAgentUpserted(agentEntry(A, "idle"));
  await advanceTo(6_700);
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval"));
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(2);
  expect(h.pushTags()).toHaveLength(2);
});

it.each(["waiting:answer", "error"] as const)("已推 new_reply 未重置时进入 %s，稳住后照推，tag 仍是同一个 agent:<agentId>", async (urgent) => {
  const h = startEngine({ baseline: [agentEntry(A, "working")] });
  h.engine.onAgentUpserted(agentEntry(A, "new_reply", { turnSeq: 2 }));
  await advanceTo(4_500);
  expect(h.alerts()).toHaveLength(1);
  h.engine.onAgentUpserted(agentEntry(A, "working", { turnSeq: 2 }));
  await advanceTo(5_000);
  h.engine.onAgentUpserted(agentEntry(A, urgent, { turnSeq: 2 }));
  await advanceTo(LATER);
  const alerts = h.alerts();
  expect(alerts).toHaveLength(2);
  expect(alerts[1]).toMatchObject({ severity: urgent === "error" ? "error" : "waiting", merged: false, tag: alerts[0]?.tag });
  expect(alerts[1]?.tag).toBe(`agent:${A}`);
  expect(h.pushTags()).toHaveLength(2);
});

it("默认稳住 3 秒 / 1.5 秒、合并窗 3 秒、连续 working 5 秒重置", () => {
  expect(DEFAULT_ALERT_HOLD_MS).toEqual({ waiting: 3_000, error: 1_500, new_reply: 1_500 });
  expect(DEFAULT_ALERT_MERGE_WINDOW_MS).toBe(3_000);
  expect(DEFAULT_ALERT_WORKING_RESET_MS).toBe(5_000);
});

it("传了自定义窗长就按它算：稳住 200 加合并窗 300 发出，working 满 500 重置", async () => {
  const h = startEngine({
    baseline: [agentEntry(A, "idle")], holdMs: { waiting: 200, error: 100, new_reply: 100 }, mergeWindowMs: 300, workingResetMs: 500,
  });
  h.engine.onAgentUpserted(agentEntry(A, "waiting:login"));
  await advanceTo(499);
  expect(h.alerts()).toHaveLength(0);
  await advanceTo(500);
  expect(h.alerts()).toHaveLength(1);
  h.engine.onAgentUpserted(agentEntry(A, "working"));
  await advanceTo(1_000);
  h.engine.onAgentUpserted(agentEntry(A, "waiting:login"));
  await advanceTo(1_500);
  expect(h.alerts()).toHaveLength(2);
});

it("close() 撤掉稳住期和合并窗里压着的，之后不发", async () => {
  const h = startEngine({ baseline: [agentEntry(A, "idle"), agentEntry(B, "idle")] });
  h.engine.onAgentUpserted(agentEntry(A, "error"));
  h.engine.onAgentUpserted(agentEntry(B, "waiting:login"));
  await advanceTo(2_000);
  h.engine.close();
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(0);
  expect(h.pushTags()).toHaveLength(0);
});

function sendSnapshot(engine: AlertRuleEngine, reason: AlertSnapshotReason, entries: Parameters<typeof snapshotOf>[0]): void {
  engine.onSnapshot(snapshotOf(entries), { reason });
}

it("显式传 reason: initial 的快照当基线：已在等的不发，之后新进入的照发", async () => {
  const h = startEngine();
  sendSnapshot(h.engine, "initial", [agentEntry(A, "waiting:approval"), agentEntry(B, "idle")]);
  await advanceTo(10_000);
  expect(h.alerts()).toHaveLength(0);
  h.engine.onAgentUpserted(agentEntry(B, "waiting:approval"));
  await advanceTo(LATER);
  expect(h.alerts()).toMatchObject([{ tag: `agent:${B}` }]);
});

it.each<{ what: string; options: AlertSnapshotOptions | undefined }>([
  { what: "reason: resync", options: { reason: "resync" } },
  { what: "第二次快照不传 reason", options: undefined },
])("重连快照（$what）：已推过、状态没变的不重推", async ({ options }) => {
  const h = startEngine({ baseline: [agentEntry(A, "idle"), agentEntry(B, "idle")] });
  h.engine.onAgentUpserted(agentEntry(A, "waiting:approval"));
  h.engine.onAgentUpserted(agentEntry(B, "error"));
  await advanceTo(6_000);
  expect(h.alerts()).toMatchObject([{ agentCount: 2 }]);
  h.engine.onSnapshot(snapshotOf([agentEntry(A, "waiting:approval"), agentEntry(B, "error")]), options);
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
});

it.each(["waiting:approval", "error", "new_reply"] as const)("重连快照：基线里就是 %s、从没推过、状态没变的，不当成新进入", async (state) => {
  const h = startEngine({ baseline: [agentEntry(A, state)] });
  await advanceTo(10_000);
  sendSnapshot(h.engine, "resync", [agentEntry(A, state)]);
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(0);
  expect(h.pushTags()).toHaveLength(0);
});

it("重连快照：变回 idle 的和没了的撤掉压着的提醒，新冒出来就在 error 的照推", async () => {
  const h = startEngine({ baseline: [agentEntry(A, "idle"), agentEntry(B, "idle")] });
  h.engine.onAgentUpserted(agentEntry(A, "waiting:login"));
  h.engine.onAgentUpserted(agentEntry(B, "waiting:login"));
  await advanceTo(3_500);
  sendSnapshot(h.engine, "resync", [agentEntry(A, "idle"), agentEntry(C, "error", { project: PROJECT_TODO })]);
  await advanceTo(LATER);
  expect(h.alerts()).toMatchObject([
    { severity: "error", tag: `agent:${C}`, merged: false, unreadCounts: { total: 1, waiting: 0, error: 1, newReply: 0 } },
  ]);
});

it("重连快照里的本机项目：AI 新出错照推，提醒写本机项目的编号和名字", async () => {
  const project = ProjectSummarySchema.parse({ kind: "local", id: "local:m1:0123456789abcdef", machineCode: "m1", name: "scratch-notes" });
  const h = startEngine({ baseline: [agentEntry(A, "idle", { project })] });
  sendSnapshot(h.engine, "resync", [agentEntry(A, "error", { project })]);
  await advanceTo(LATER);
  expect(h.alerts()).toMatchObject([{ severity: "error", items: [{ agentId: A, projectId: project.id, projectName: "scratch-notes" }] }]);
});
