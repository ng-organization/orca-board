// #1002 验收测试（标准 2、3）：提醒规则状态机——三类状态与稳住窗长、冷启动基线、重复同一状态、稳住期内撤销，
// 以及已推防抖、连续干活 5 秒重置、看过重置、更要紧照推。
// 标准 1 见 alert-presence-1002.test.ts，标准 4 见 alert-payload-1002.test.ts；
// 共用的加载器、假数据、假时钟在 alert-rule-engine-1002-test-fixture.ts。
//
// ───────── 约定：三个模块工人动手前还不存在，测试按下面的路径和导出名在运行时加载；按此实现，测试一字不改即应全绿 ─────────
//
// apps/server/src/service/alert-presence-tracker.ts
//   createAlertPresenceTracker(options?) => {
//     reportPresence(input: { deviceId: DeviceId; visible: boolean; interactedAt?: …; nowMs: number }): void;
//     clearDevice(deviceId: DeviceId): void;
//     getSuppressionState(nowMs: number): { pushSuppressed: boolean; suppressUntilMs: number | null };
//   }
//   测试不传 options（用默认 120_000ms），不传 interactedAt（有效活跃时间 = 上报时的 nowMs）。
//
// apps/server/src/service/alert-rule-engine.ts
//   createAlertRuleEngine(options: {
//     presenceTracker: { getSuppressionState(nowMs: number): { pushSuppressed: boolean; suppressUntilMs: number | null } };
//     emitSseAlert(event: AlertTriggeredDraft): void;  // 每次触发都调（电脑端看板页面内提醒与角标）
//     sendWebPush(event: AlertTriggeredDraft): void;   // 同一次触发里，仅当 getSuppressionState(当时).pushSuppressed === false 才调
//   }) => {
//     onSnapshot(projects: readonly ProjectGroup[]): void;                            // 服务启动初始快照：只记基线
//     onAgentUpserted(input: { project: ProjectSummary; agent: AgentSummary }): void; // 同 agent_upserted 事件里的 project / agent
//     onAgentRemoved(agentId: AgentId): void;                                         // 终端移除 / 正常退出
//     onAgentMarkedRead(agentId: AgentId): void;                                      // 交办人看过
//   }
//   - AlertTriggeredDraft = Omit<AlertTriggeredEvent, "seq" | "serverTime">（带上 seq / serverTime 也认），
//     须通过 @orca-board/contract 的 AlertTriggeredEventSchema（strict，不多带字段）。
//   - sendWebPush 的参数要带 tag（传这次的事件，或据它构造的推送载荷都行）。
//   - 其余选项测试不传，全用默认：稳住 waiting 3000ms、new_reply 1500ms、error 1500ms，跨 AI 合并窗 3000ms，连续 working 重置 5000ms。
//   - 时间线：进入目标态 → 稳住满窗长 → 进合并窗（从窗内第一个稳住的 AI 起算 3000ms）→ 窗结束时发出。
//     所以单个 waiting 在进入后第 6000ms 发出，单个 new_reply / error 在第 4500ms 发出。
//   - 时钟：调用时取 Date.now() 和全局 setTimeout / clearTimeout，不在模块顶层缓存（测试每例重新装 vi.useFakeTimers()）。
//     各方法可同步，也可返回 Promise。测试先调一次 onSnapshot 再喂变更。
//
// apps/server/src/service/alert-payload-builder.ts
//   buildAlertPushPayload(event: AlertTriggeredDraft, options?: {
//     filterPrivateText?: (text: string, field: "projectName" | "agentName") => string | Promise<string>;
//   }) => AlertPushPayload | Promise<AlertPushPayload>
//   AlertPushPayload = { title?: string; body: string; tag: string; url: string; unreadCounts: AlertUnreadCounts }
//     title + body 只写谁、哪个项目、什么事（如「Claude · orca-board · 等你批准」「3 个 AI 有新回复 · orca-board 2、<另一项目> 1」）；
//     url 是站内跳转路径，含 agentId（可以 URL 编码），等你时带 focus 参数；项目名、AI 名先过 filterPrivateText 再拼进文案。
//   computeAlertUnreadCounts(agents: readonly AgentSummary[]) => AlertUnreadCounts
// ─────────────────────────────────────────────────────────────────────────────────────────────
import { expect, it } from "vitest";
import { advanceTo, agentEntry, setupAlertTest, startEngine, type AgentState } from "./alert-rule-engine-1002-test-fixture.ts";

setupAlertTest("engine");

const A = "m1:t1";
const B = "m1:t2";
const C = "m1:t3";
const REMOTE = "m2:t9";
const LATER = 120_000;

it("标准 2：waiting 稳住 3000ms，再经 3000ms 合并窗，进入后第 6000ms 发出单条提醒", async () => {
  const h = await startEngine({ baseline: [agentEntry(A, "idle", { name: "Claude" })] });
  await h.upsert(agentEntry(A, "waiting:approval", { name: "Claude" }));
  await advanceTo(5_999);
  expect(h.alerts()).toHaveLength(0);
  await advanceTo(6_000);
  expect(h.alerts()).toHaveLength(1);
  expect(h.alerts()[0]).toMatchObject({ severity: "waiting", waitingKind: "approval", merged: false, agentCount: 1, tag: `agent:${A}` });
  expect(h.pushTags()).toEqual([`agent:${A}`]);
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
});

it.each(["new_reply", "error"] as const)("标准 2：%s 稳住 1500ms，进入后第 4500ms 发出", async (state) => {
  const h = await startEngine({ baseline: [agentEntry(A, "working")] });
  await h.upsert(agentEntry(A, state, { turnSeq: 2 }));
  await advanceTo(4_499);
  expect(h.alerts()).toHaveLength(0);
  await advanceTo(4_500);
  expect(h.alerts()).toHaveLength(1);
  expect(h.alerts()[0]).toMatchObject({ severity: state, waitingKind: null, merged: false, agentCount: 1, tag: `agent:${A}` });
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
});


it("标准 2：idle、working、unreported 与 machineReachable: false 的远端 AI 都不触发", async () => {
  const h = await startEngine({ baseline: [agentEntry(A, "idle"), agentEntry(REMOTE, "idle")] });
  let t = 0;
  for (const state of ["working", "unreported", "idle", "working", "idle"] as const) {
    await h.upsert(agentEntry(A, state));
    t += 10_000;
    await advanceTo(t);
  }
  for (const state of ["waiting:approval", "error", "new_reply"] as const) {
    await h.upsert(agentEntry(REMOTE, state, { unreachable: true, turnSeq: 2 }));
    t += 10_000;
    await advanceTo(t);
  }
  await advanceTo(t + LATER);
  expect(h.alerts()).toHaveLength(0);
  expect(h.pushTags()).toHaveLength(0);
});

it("标准 2：初始快照里已处在三类状态的 AI 只记基线，之后重复同一状态（仅 activity 变化）也不触发", async () => {
  const baseline = [agentEntry(A, "waiting:approval"), agentEntry(B, "error"), agentEntry(C, "new_reply")];
  const h = await startEngine({ baseline });
  await advanceTo(10_000);
  await h.upsert(agentEntry(A, "waiting:approval", { activity: "still asking" }));
  await h.upsert(agentEntry(B, "error", { activity: "still broken" }));
  await h.upsert(agentEntry(C, "new_reply", { activity: "same turn" }));
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(0);
  expect(h.pushTags()).toHaveLength(0);
});

it("标准 2：稳住期内重复 upsert 同一状态不算新进入，不推迟、不重复触发", async () => {
  const h = await startEngine({ baseline: [agentEntry(A, "idle")] });
  await h.upsert(agentEntry(A, "waiting:approval"));
  await advanceTo(1_000);
  await h.upsert(agentEntry(A, "waiting:approval", { activity: "tick 1" }));
  await advanceTo(2_000);
  await h.upsert(agentEntry(A, "waiting:approval", { activity: "tick 2" }));
  await advanceTo(6_000);
  expect(h.alerts()).toHaveLength(1);
  await h.upsert(agentEntry(A, "waiting:approval", { activity: "tick 3" }));
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
});

type Leave = "to idle" | "to working" | "removed" | "marked read";
const LEAVE_CASES: readonly (readonly [AgentState, Leave, number])[] = [
  ["waiting:approval", "to idle", 2_999],
  ["waiting:login", "removed", 2_000],
  ["new_reply", "to working", 1_499],
  ["new_reply", "marked read", 1_000],
  ["error", "removed", 1_000],
  ["error", "to idle", 1_499],
];

it.each(LEAVE_CASES)("标准 2：%s 稳住期内 %s（第 %dms），计时器撤销，之后绝不发出滞后提醒", async (state, leave, atMs) => {
  const h = await startEngine({ baseline: [agentEntry(A, "working")] });
  await h.upsert(agentEntry(A, state, { turnSeq: 2 }));
  await advanceTo(atMs);
  if (leave === "to idle") await h.upsert(agentEntry(A, "idle", { turnSeq: 2 }));
  if (leave === "to working") await h.upsert(agentEntry(A, "working", { turnSeq: 2 }));
  if (leave === "removed") await h.remove(A);
  if (leave === "marked read") await h.markRead(A);
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(0);
  expect(h.pushTags()).toHaveLength(0);
});

it("标准 2：离开后再进入，从再进入时刻重新稳住，旧计时器不会到点触发", async () => {
  const h = await startEngine({ baseline: [agentEntry(A, "idle")] });
  await h.upsert(agentEntry(A, "waiting:approval"));
  await advanceTo(2_000);
  await h.upsert(agentEntry(A, "idle"));
  await advanceTo(2_500);
  await h.upsert(agentEntry(A, "waiting:approval"));
  await advanceTo(6_000);
  expect(h.alerts()).toHaveLength(0);
  await advanceTo(8_500);
  expect(h.alerts()).toHaveLength(1);
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
});

async function pushedWaiting(): Promise<Awaited<ReturnType<typeof startEngine>>> {
  const h = await startEngine({ baseline: [agentEntry(A, "idle")] });
  await h.upsert(agentEntry(A, "waiting:approval"));
  await advanceTo(6_000);
  expect(h.alerts()).toHaveLength(1);
  return h;
}

it("标准 3：已推 waiting 后 working 不足 5 秒、或闪一下 idle，再回 waiting 都不重推", async () => {
  const h = await pushedWaiting();
  await h.upsert(agentEntry(A, "working"));
  await advanceTo(10_000);
  await h.upsert(agentEntry(A, "waiting:approval"));
  await advanceTo(30_000);
  await h.upsert(agentEntry(A, "idle"));
  await advanceTo(30_200);
  await h.upsert(agentEntry(A, "waiting:approval"));
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
  expect(h.pushTags()).toHaveLength(1);
});

it("标准 3：已推 waiting 后变成 new_reply（更低一级）不重推", async () => {
  const h = await pushedWaiting();
  await advanceTo(7_000);
  await h.upsert(agentEntry(A, "new_reply", { turnSeq: 2 }));
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(1);
});

it("标准 3：连续 working 满 5000ms 后再进入 waiting，重新推", async () => {
  const h = await pushedWaiting();
  await h.upsert(agentEntry(A, "working"));
  await advanceTo(11_100);
  await h.upsert(agentEntry(A, "waiting:approval"));
  await advanceTo(17_100);
  expect(h.alerts()).toHaveLength(2);
  expect(h.alerts()[1]).toMatchObject({ severity: "waiting", tag: `agent:${A}` });
  expect(h.pushTags()).toEqual([`agent:${A}`, `agent:${A}`]);
});

it("标准 3：交办人看过（onAgentMarkedRead）后，闪 idle 再进入 waiting 重新推", async () => {
  const h = await pushedWaiting();
  await advanceTo(6_500);
  await h.markRead(A);
  await h.upsert(agentEntry(A, "idle"));
  await advanceTo(6_700);
  await h.upsert(agentEntry(A, "waiting:approval"));
  await advanceTo(LATER);
  expect(h.alerts()).toHaveLength(2);
  expect(h.pushTags()).toHaveLength(2);
});

it.each(["waiting:answer", "error"] as const)("标准 3：已推 new_reply 未重置时进入 %s，稳住后照推，tag 仍是同一个 agent:<agentId>", async (urgent) => {
  const h = await startEngine({ baseline: [agentEntry(A, "working")] });
  await h.upsert(agentEntry(A, "new_reply", { turnSeq: 2 }));
  await advanceTo(4_500);
  expect(h.alerts()).toHaveLength(1);
  await h.upsert(agentEntry(A, "working", { turnSeq: 2 }));
  await advanceTo(5_000);
  await h.upsert(agentEntry(A, urgent, { turnSeq: 2 }));
  await advanceTo(LATER);
  const alerts = h.alerts();
  expect(alerts).toHaveLength(2);
  expect(alerts[1]).toMatchObject({ severity: urgent === "error" ? "error" : "waiting", merged: false, tag: alerts[0]?.tag });
  expect(alerts[1]?.tag).toBe(`agent:${A}`);
  expect(h.pushTags()).toHaveLength(2);
});
