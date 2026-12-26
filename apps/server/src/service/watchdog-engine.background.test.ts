import { AgentIdSchema, type AgentWaitingOn } from "@orca-board/contract";
import { expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ProcessTreeCpuProbe, TreeProcess } from "../adapters/process-cpu-probe.ts";
import { CLAUDE_TRUST, claudeBashApproval } from "../testing/watchdog-screens-1168-test-fixture.ts";
import { BoardActivityTracker } from "./board-activity-tracker.ts";
import { inspectTerminals, type WatchdogTerminalSnapshot } from "./watchdog-engine.ts";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 22, 12);
const STALL_MINUTES = 20;

function terminalAt(patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: "t1", parent: null, labels: {}, argv: ["claude"], cwd: "/work/repo", state: "live", title: "", turn: 0, reported: true,
    created_ms: NOW - 60 * MIN, status_ms: NOW - 25 * MIN, pid: 100, status: { state: "working", app: "claude-code" }, ...patch,
  };
}

const snapshotOf = (terminal: HerdrTerminal, patch: Partial<WatchdogTerminalSnapshot> = {}): WatchdogTerminalSnapshot =>
  ({ terminal, aiProgram: "claude", lastActivityAtMs: null, waitingOn: null, activityUnread: false, onThisMachine: true, ...patch });

interface Setup {
  readonly screen?: string;
  readonly cpuActive?: boolean;
  readonly backgroundWaitMinutes?: number;
  readonly processes?: readonly TreeProcess[];
}

async function judge(snapshot: WatchdogTerminalSnapshot, setup: Setup = {}, nowMs = NOW) {
  const cpu: ProcessTreeCpuProbe = {
    sample: (roots) => Promise.resolve(roots.map(() => ({ active: setup.cpuActive ?? false, summary: "measured", processes: setup.processes ?? [] }))),
  };
  const readScreen = () => Promise.resolve(setup.screen ?? "working on it");
  const [judgement] = await inspectTerminals({ snapshots: [snapshot], probes: { readScreen, cpu, screenDeadline: new AbortController().signal }, stallMinutes: STALL_MINUTES, nowMs,
    backgroundWaitMinutes: setup.backgroundWaitMinutes ?? 60,
  });
  if (judgement === undefined) throw new Error("no judgement");
  return judgement;
}

const SINCE = new Date(NOW - 30 * MIN).toISOString();

const HOUR_CASES = [{ minutes: 59, verdict: "healthy", actionKind: "none" }, { minutes: 60, verdict: "stuck", actionKind: "escalate_parent" }] as const;
const silentFor = (minutes: number, patch: Partial<HerdrTerminal> = {}, snapshot: Partial<WatchdogTerminalSnapshot> = {}) =>
  snapshotOf(terminalAt(patch), { lastActivityAtMs: NOW - minutes * MIN, ...snapshot });
const WAIT_LOOP: readonly TreeProcess[] = [{ pid: 101, ppid: 100, argv: ["orca-heavy", "pnpm", "test"] }];
const BACKGROUND_TASK = { b1x: { state: "working", app: "claude-code", title: "等检查跑完" } } as const;

it("#1168 命令一直在跑、CPU 一直在用却一直没有新输出：59 分钟不算，满 60 分钟算卡住，叫上级，证据写明在等什么、多久了", async () => {
  for (const { minutes, verdict, actionKind } of HOUR_CASES) {
    const expected = { verdict, actionKind, reasonKind: verdict === "stuck" ? "silent_timeout" : null };
    expect(await judge(silentFor(minutes), { cpuActive: true }), "只有 CPU 在用").toMatchObject({ ...expected, evidence: { silentMinutes: minutes, cpuActive: true } });
    expect(await judge(silentFor(minutes), { cpuActive: true, processes: WAIT_LOOP }), "等待命令空转")
      .toMatchObject({ ...expected, evidence: { silentMinutes: minutes, waitingOn: { kind: "command", command: "orca-heavy" } } });
    expect(await judge(silentFor(minutes, { records: BACKGROUND_TASK })), "herdr 报有后台任务")
      .toMatchObject({ ...expected, evidence: { silentMinutes: minutes, waitingOn: { kind: "background", tasks: ["等检查跑完"] } } });
  }
});

it("#1168 对接自己的后台等候满 60 分钟叫醒对接自己，不推手机；对接别的卡住照旧推给交办人", async () => {
  const liaison = { labels: { "orca.role": "liaison" } };
  expect(await judge(silentFor(59, liaison), { processes: WAIT_LOOP })).toMatchObject({ verdict: "healthy", actionKind: "none" });
  expect(await judge(silentFor(60, liaison), { processes: WAIT_LOOP })).toMatchObject({ reasonKind: "silent_timeout", actionKind: "wake_self" });
  expect(await judge(silentFor(60, { ...liaison, records: BACKGROUND_TASK }))).toMatchObject({ actionKind: "wake_self" });
  expect(await judge(silentFor(60, liaison)), "什么都没在跑的静默").toMatchObject({ reasonKind: "silent_timeout", actionKind: "push_owner" });
  expect(await judge(silentFor(60, liaison), { cpuActive: true, screen: claudeBashApproval("ls") })).toMatchObject({ reasonKind: "approval_prompt", actionKind: "push_owner" });
});

it("#1168 等手下、等合并队列、等 Gemini 槽位不套一小时上限，同时有命令在跑也一样", async () => {
  const waits: AgentWaitingOn[] = [
    { kind: "children", names: ["wk"], count: 1, since: SINCE },
    { kind: "children", names: ["gemini"], count: 1, since: SINCE },
    { kind: "merge_queue", prNumber: 7, position: 2, since: SINCE },
  ];
  for (const waitingOn of waits) {
    for (const setup of [{}, { cpuActive: true, processes: WAIT_LOOP }]) {
      expect(await judge(silentFor(90, { records: BACKGROUND_TASK }, { waitingOn }), setup)).toMatchObject({ verdict: "healthy", evidence: { waitingOn } });
    }
  }
});

it("#1168 上限可以由调用方给；别的电脑上量不到 CPU 时，后台任务记录一样能解释静默", async () => {
  const remote = silentFor(45, { address: "box/t1", records: BACKGROUND_TASK }, { onThisMachine: false });
  expect((await judge(remote)).verdict).toBe("healthy");
  expect((await judge(remote, { backgroundWaitMinutes: 45 })).verdict).toBe("stuck");
  expect((await judge(silentFor(45, { address: "box/t1" }, { onThisMachine: false }))).verdict, "没有记录的 45 分钟判健康").toBe("healthy");
  expect((await judge(silentFor(60, { address: "box/t1" }, { onThisMachine: false }))).verdict, "没有记录的满 60 分钟判卡住").toBe("stuck");
});

it("量得到 CPU 的（本机）没在跑东西时照旧 20 分钟算卡住", async () => {
  expect((await judge(silentFor(19))).verdict).toBe("healthy");
  expect((await judge(silentFor(20))).verdict).toBe("stuck");
});

it("别的电脑上出错、意外退出、停在弹框和问题上的照旧马上算", async () => {
  expect(await judge(silentFor(1, { address: "box/t-err", status: { state: "error", app: "claude-code" } }, { onThisMachine: false })))
    .toMatchObject({ verdict: "stuck", reasonKind: "terminal_error" });
  expect(await judge(silentFor(1, { address: "box/t-exit", state: "finished", exit_code: 1, status: null }, { onThisMachine: false })))
    .toMatchObject({ verdict: "stuck", reasonKind: "unexpected_exit" });
  expect(await judge(silentFor(1, { address: "box/t-prompt" }, { onThisMachine: false }), { screen: claudeBashApproval("ls") }))
    .toMatchObject({ verdict: "stuck", reasonKind: "approval_prompt" });
  expect(await judge(silentFor(1, { address: "box/t-trust", created_ms: NOW - MIN }, { onThisMachine: false }), { screen: CLAUDE_TRUST }))
    .toMatchObject({ verdict: "stuck", reasonKind: "trust_prompt" });
});

it("#1168 只认 Claude 报的、还在 working 的后台记录；别的状态、别的程序报的不当成有命令在跑", async () => {
  const withRecord = (record: { readonly state: "working" | "done"; readonly app?: string }) => judge(silentFor(30, { records: { b1x: record } }));
  expect((await withRecord({ state: "working", app: "claude-code" })).evidence.waitingOn, "没写说明就用编号").toEqual({ kind: "background", tasks: ["b1x"] });
  expect((await withRecord({ state: "done", app: "claude-code" })).verdict).toBe("stuck");
  expect((await withRecord({ state: "working", app: "other-tool" })).verdict).toBe("stuck");
  expect((await withRecord({ state: "working" })).verdict).toBe("stuck");
});

it("#1168 对话还没读完第一次时，旧时间证明不了静默，不判无输出；直接卡住的照判", async () => {
  const unread = silentFor(300, {}, { lastActivityAtMs: null, activityUnread: true });
  expect(await judge(unread)).toMatchObject({ verdict: "healthy", actionKind: "none" });
  expect(await judge(unread, { screen: claudeBashApproval("ls") })).toMatchObject({ verdict: "stuck", reasonKind: "approval_prompt" });
});

it("#1168 同一件事只叫一次：没有新输出、处置也没变时反复查，编号不变，CPU 忽忙忽闲也不变；有新输出后再卡住才换编号", async () => {
  const stuck = silentFor(60);
  const first = await judge(stuck, { cpuActive: true });
  const calls = new Set<string | null>();
  for (const laterMinutes of [0, 5, 30, 90]) {
    for (const cpuActive of [true, false]) {
      const again = await judge(stuck, { cpuActive }, NOW + laterMinutes * MIN);
      expect(again).toMatchObject({ verdict: "stuck", actionKind: "escalate_parent" });
      calls.add(again.eventKey);
    }
  }
  expect([...calls]).toEqual([first.eventKey]);
  const spokeAgain = snapshotOf(terminalAt(), { lastActivityAtMs: NOW + 10 * MIN });
  expect(await judge(spokeAgain, { cpuActive: true }, NOW + 30 * MIN), "恢复后").toMatchObject({ verdict: "healthy", eventKey: null });
  const next = await judge(spokeAgain, { cpuActive: true }, NOW + 70 * MIN);
  expect(next.verdict).toBe("stuck");
  expect(next.eventKey).not.toBe(first.eventKey);
});

it("#1168 处置中途升级算另一件事，编号要换：对接先叫自己、命令没了改推手机；信任框自动确认没用改叫上级", async () => {
  const liaison = silentFor(60, { labels: { "orca.role": "liaison" } });
  const wake = await judge(liaison, { processes: WAIT_LOOP });
  const wakeAgain = await judge(liaison, { processes: WAIT_LOOP }, NOW + 4 * MIN);
  const push = await judge(liaison, {}, NOW + 5 * MIN);
  expect([wake.actionKind, wakeAgain.actionKind, push.actionKind]).toEqual(["wake_self", "wake_self", "push_owner"]);
  expect(wakeAgain.eventKey, "同一处置反复查").toBe(wake.eventKey);
  expect(push.eventKey).not.toBe(wake.eventKey);

  const dialog = silentFor(1, { created_ms: NOW - MIN });
  const confirm = await judge(dialog, { screen: CLAUDE_TRUST });
  const escalate = await judge(dialog, { screen: CLAUDE_TRUST }, NOW + 5 * MIN);
  expect([confirm.actionKind, escalate.actionKind]).toEqual(["auto_trust_confirm", "escalate_parent"]);
  expect(escalate.eventKey).not.toBe(confirm.eventKey);
});

it("#1168 已结束的终端：看板的动静时间过期后，编号还是同一个；没有结束时间才退回原来的时间", async () => {
  const crashed = (finished_ms: number | null, lastActivityAtMs: number | null) =>
    judge(snapshotOf(terminalAt({ state: "finished", exit_code: 1, finished_ms }), { lastActivityAtMs }));
  const before = await crashed(NOW - 9 * MIN, NOW - 10 * MIN);
  expect(before.reasonKind).toBe("unexpected_exit");
  expect((await crashed(NOW - 9 * MIN, null)).eventKey).toBe(before.eventKey);
  expect((await crashed(null, NOW - 10 * MIN)).eventKey).toContain(new Date(NOW - 10 * MIN).toISOString());
});

it("#1168 后台任务说明进证据前只留第一行、最多 80 字、家目录换成 ~", async () => {
  const tasksFor = async (title: string) =>
    (await judge(silentFor(30, { records: { b1x: { state: "working", app: "claude-code", title } } }))).evidence.waitingOn;
  expect(await tasksFor("\n  check /home/someone/repo\nsecond line")).toEqual({ kind: "background", tasks: ["check ~/repo"] });
  expect(await tasksFor("x".repeat(81))).toEqual({ kind: "background", tasks: ["x".repeat(80)] });
  expect(await tasksFor(`${"x".repeat(70)} /home/someone/repo`), "先换家目录再截").toEqual({ kind: "background", tasks: [`${"x".repeat(70)} ~/repo`] });
});

/** 看板每分钟记一次，连记 60 分钟：状态、标题、对话都不变，只有终端里正在跑的命令在换。 */
async function judgeAfterAnHourOfRetries(foregroundName: (minute: number) => string | null, foregroundCwd: (minute: number) => string = () => "/work/repo") {
  const tracker = new BoardActivityTracker();
  const agentId = AgentIdSchema.parse("m1:t1");
  const startMs = NOW - 60 * MIN;
  const terminalAtMinute = (minute: number) => {
    const name = foregroundName(minute);
    return terminalAt({
      status_ms: startMs, title: "work", foreground: name === null ? null : { pid: 1_000 + minute, name, argv: [], cwd: foregroundCwd(minute) },
    });
  };
  for (let minute = 0; minute <= 60; minute += 1) {
    tracker.record({
      agentId, status: "working", waitingKind: null, activity: "1 shell still running", turnSeq: 3, statusSince: new Date(startMs).toISOString(),
      conversationSeq: 5, conversationActivityAt: new Date(startMs).toISOString(), terminal: terminalAtMinute(minute), nowIso: new Date(startMs + minute * MIN).toISOString(),
    });
  }
  const lastActivityAtMs = Date.parse(tracker.getLastActivityAt(agentId) ?? "");
  return judge(snapshotOf(terminalAtMinute(60), { lastActivityAtMs }), { cpuActive: true });
}
const RETRIES_STUCK = { verdict: "stuck", reasonKind: "silent_timeout", actionKind: "escalate_parent", evidence: { silentMinutes: 60 } } as const;

it("#1168 命令一直在跑但一次都没成：进程号每分钟换一个，满 60 分钟照样判卡住", async () => {
  expect(await judgeAfterAnHourOfRetries(() => "bash")).toMatchObject(RETRIES_STUCK);
});

it("命令一直在跑但一次都没成：前台程序在 bash 和 sleep 之间来回变，满 60 分钟照样判卡住", async () => {
  expect(await judgeAfterAnHourOfRetries((minute) => (minute % 2 === 0 ? "bash" : "sleep"))).toMatchObject(RETRIES_STUCK);
});

it("命令一直在跑但一次都没成：两次重试之间前台一会儿有程序一会儿没有，满 60 分钟照样判卡住", async () => {
  expect(await judgeAfterAnHourOfRetries((minute) => (minute % 2 === 0 ? "bash" : null))).toMatchObject(RETRIES_STUCK);
});

it("命令一直在跑但一次都没成：前台程序在两个目录之间来回切，满 60 分钟照样判卡住", async () => {
  const cwd = (minute: number): string => (minute % 2 === 0 ? "/work/repo" : "/work/repo/apps");
  expect(await judgeAfterAnHourOfRetries(() => "bash", cwd)).toMatchObject(RETRIES_STUCK);
});
