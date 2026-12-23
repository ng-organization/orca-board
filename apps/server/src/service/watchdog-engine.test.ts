import type { AgentWaitingOn } from "@orca-board/contract";
import { expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ProcessTreeCpuProbe, ProcessTreeRoot, TreeProcess } from "../adapters/process-cpu-probe.ts";
import {
  AGY_CRASH, AGY_QUOTA_BOX, AGY_WORKING, CLAUDE_API_ERROR, CLAUDE_TRUST, LIAISON_ERROR, claudeBashApproval,
} from "../testing/watchdog-screens-1168-test-fixture.ts";
import { CONFIRMABLE_TRUST_SCREENS, HOME_TRUST_SCREENS, TRUST_SCREEN_STATUS } from "../testing/watchdog-trust-screens-test-fixture.ts";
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
  readonly screen?: string | Error;
  readonly cpuActive?: boolean;
  readonly sampled?: ProcessTreeRoot[];
  readonly processes?: readonly TreeProcess[];
}

async function judge(snapshot: WatchdogTerminalSnapshot, setup: Setup = {}) {
  const cpu: ProcessTreeCpuProbe = {
    sample: (roots) => {
      setup.sampled?.push(...roots);
      return Promise.resolve(roots.map(() => ({ active: setup.cpuActive ?? false, summary: "measured", processes: setup.processes ?? [] })));
    },
  };
  const screen = setup.screen ?? "working on it";
  const readScreen = () => (screen instanceof Error ? Promise.reject(screen) : Promise.resolve(screen));
  const [judgement] = await inspectTerminals({ snapshots: [snapshot], probes: { readScreen, cpu, screenDeadline: new AbortController().signal }, stallMinutes: STALL_MINUTES, backgroundWaitMinutes: 60, nowMs: NOW });
  if (judgement === undefined) throw new Error("no judgement");
  return judgement;
}

const SINCE = new Date(NOW - 30 * MIN).toISOString();

it("#1168 疑似无输出：静默到阈值、CPU 空闲、什么都不等才算；进程树在用 CPU 或在等已知的东西都不算", async () => {
  const silent = snapshotOf(terminalAt());
  expect(await judge(silent)).toMatchObject({ verdict: "stuck", reasonKind: "silent_timeout", actionKind: "escalate_parent", evidence: { silentMinutes: 25 } });
  expect(await judge(silent, { cpuActive: true })).toMatchObject({ verdict: "healthy", actionKind: "none", evidence: { cpuActive: true } });
  const waits: AgentWaitingOn[] = [
    { kind: "children", names: ["wk"], count: 1, since: SINCE },
    { kind: "merge_queue", prNumber: 7, position: 2, since: SINCE },
  ];
  for (const waitingOn of waits) {
    expect(await judge(snapshotOf(terminalAt(), { waitingOn }))).toMatchObject({ verdict: "healthy", evidence: { waitingOn } });
  }
  expect((await judge(snapshotOf(terminalAt(), { waitingOn: { kind: "owner", since: SINCE } }))).verdict, "等交办人不能解释 working 的静默").toBe("stuck");
});

it("#1168 静默按最近活动时间算，正好到阈值就算；没在干活的不判无输出", async () => {
  const activeAgo = (minutes: number) => snapshotOf(terminalAt(), { lastActivityAtMs: NOW - minutes * MIN });
  expect((await judge(activeAgo(19))).verdict).toBe("healthy");
  expect((await judge(activeAgo(20))).verdict).toBe("stuck");
  expect((await judge(snapshotOf(terminalAt({ status: { state: "idle", app: "claude-code" } })))).verdict).toBe("healthy");
});

it("#1168 信任框：新启动 180 秒内且认得出按哪一行才给自动确认，否则叫醒父终端", async () => {
  const startedAgo = (ms: number) => snapshotOf(terminalAt({ created_ms: NOW - ms }));
  expect(await judge(startedAgo(180_000), { screen: CLAUDE_TRUST })).toMatchObject({ reasonKind: "trust_prompt", actionKind: "auto_trust_confirm" });
  expect((await judge(startedAgo(180_001), { screen: CLAUDE_TRUST })).actionKind).toBe("escalate_parent");
  const unknownQuestion = CLAUDE_TRUST.replace("Do you trust the files in this folder?", "Accessing workspace:").replace("Yes, proceed", "Yes, I trust this folder");
  expect(await judge(startedAgo(1_000), { screen: unknownQuestion }), "问法认不出").toMatchObject({ reasonKind: "trust_prompt", actionKind: "escalate_parent" });
  expect(await judge(startedAgo(1_000), { screen: CLAUDE_TRUST.replace("❯", " ") })).toMatchObject({ reasonKind: "trust_prompt", actionKind: "escalate_parent" });
});

it("#1168 直接卡住先于静默排除：确认框、额度框、报错时 CPU 再忙也算；对接卡住推给交办人", async () => {
  const busy = { cpuActive: true };
  const liaison = snapshotOf(terminalAt({ labels: { "orca.role": "liaison" } }));
  expect(await judge(liaison, { ...busy, screen: claudeBashApproval("ls") })).toMatchObject({ reasonKind: "approval_prompt", actionKind: "push_owner" });
  expect(await judge(snapshotOf(terminalAt(), { aiProgram: "agy" }), { ...busy, screen: AGY_QUOTA_BOX })).toMatchObject({ reasonKind: "quota_prompt", actionKind: "auto_quota_relaunch" });
  const failed = terminalAt({ status: { state: "error", app: "claude-code", msg: "API Error: 500" } });
  expect(await judge(snapshotOf(failed), busy)).toMatchObject({ reasonKind: "terminal_error", prompt: null });
});

it("#1168 已结束的终端：意外退出算卡住，正常退出不算，都不拿旧进程号去量 CPU", async () => {
  const sampled: ProcessTreeRoot[] = [];
  const finished = (exit_code: number) => snapshotOf(terminalAt({ state: "finished", exit_code }));
  expect(await judge(finished(1), { sampled, screen: AGY_QUOTA_BOX })).toMatchObject({ verdict: "stuck", reasonKind: "unexpected_exit" });
  expect(await judge(finished(0), { sampled })).toMatchObject({ verdict: "healthy", evidence: { cpuActive: false, cpuSummary: "not measured: the terminal has finished" } });
  expect(sampled).toEqual([]);
});

it("#1168 屏幕读不到时照样给结论，证据写明原因", async () => {
  const judgement = await judge(snapshotOf(terminalAt()), { screen: new Error("terminal unreachable") });
  expect(judgement).toMatchObject({ verdict: "stuck", reasonKind: "silent_timeout", evidence: { screenTailLines: [], screenError: "terminal unreachable" } });
});

it("#1168 别的电脑上的终端不拿它的进程号到本机去量，证据写明没量", async () => {
  const sampled: ProcessTreeRoot[] = [];
  const judgement = await judge(snapshotOf(terminalAt({ address: "box/t1" }), { onThisMachine: false }), { sampled, cpuActive: true });
  expect(judgement.evidence).toMatchObject({ cpuActive: false, cpuSummary: "not measured: the terminal runs on another machine" });
  expect(sampled).toEqual([]);
});

it("#1168 疑似无输出：进程树里有已知等待命令在跑就不算，证据只写是哪条命令、不带参数", async () => {
  const processes: TreeProcess[] = [{ pid: 100, ppid: 1, argv: ["claude"] }, { pid: 101, ppid: 100, argv: ["gh", "run", "watch", "123", "-R", "acme/secret"] }];
  const judgement = await judge(snapshotOf(terminalAt()), { processes });
  expect(judgement).toMatchObject({ verdict: "healthy", evidence: { waitingOn: { kind: "command", command: "gh run watch" } } });
  expect(JSON.stringify(judgement)).not.toContain("secret");
  const blocked = terminalAt({ status: { state: "blocked", app: "claude-code", kind: "auth" } });
  expect(await judge(snapshotOf(blocked), { processes }), "等待命令只解释静默，不盖过直接卡住").toMatchObject({ verdict: "stuck", reasonKind: "approval_prompt", actionKind: "escalate_parent" });
});

it("#1168 整次读屏到时限就停：没读完的不再等，没轮到的不再读，都写进证据", async () => {
  const deadline = new AbortController();
  const started: string[] = [];
  const running = inspectTerminals({
    snapshots: Array.from(new Array(12).keys(), (idx) => snapshotOf(terminalAt({ address: `t${String(idx)}` }))),
    probes: {
      readScreen: (address) => {
        started.push(address);
        if (started.length === 8) deadline.abort();
        return address === "t0" ? Promise.resolve("ready") : new Promise<string>(() => undefined);
      },
      cpu: { sample: (roots) => Promise.resolve(roots.map(() => ({ active: true, summary: "measured", processes: [] }))) },
      screenDeadline: deadline.signal,
    },
    stallMinutes: STALL_MINUTES, backgroundWaitMinutes: 60, nowMs: NOW,
  });
  const errors = (await running).map((judgement) => judgement.evidence.screenError);
  expect(started).toHaveLength(8);
  expect(errors.slice(1)).toEqual(Array.from({ length: 11 }, () => "not read: the time limit for reading all screens was reached"));
});

it("#1168 正文引用的额度框、信任框仍算卡住，但只叫上级，不自动换号重起、不自动确认", async () => {
  const fresh = terminalAt({ created_ms: NOW - 60_000 });
  expect(await judge(snapshotOf(fresh, { aiProgram: "agy" }), { screen: `${AGY_QUOTA_BOX}\nRunning tests 3/12` }))
    .toMatchObject({ reasonKind: "quota_prompt", actionKind: "escalate_parent" });
  expect(await judge(snapshotOf(fresh), { screen: `${CLAUDE_TRUST}\nThis is what a new folder shows.` }))
    .toMatchObject({ reasonKind: "trust_prompt", actionKind: "escalate_parent" });
});

it("#1168 对接在问交办人 Yes/No 问题时不算卡住，不推送", async () => {
  const asking = terminalAt({ labels: { "orca.role": "liaison" }, status: { state: "blocked", app: "claude-code", kind: "question" } });
  expect(await judge(snapshotOf(asking), { screen: "Do you want to deploy now?\n\n❯ 1. Yes\n  2. No" })).toMatchObject({ verdict: "healthy", actionKind: "none" });
});

it("#1168 真信任框加真状态：新启动 180 秒内自动确认，过了叫上级；说到主目录的一直叫上级；报的是别的批准就按确认框叫上级", async () => {
  const startedAgo = (ms: number, msg = "trust this folder") => snapshotOf(terminalAt({ created_ms: NOW - ms, status: { ...TRUST_SCREEN_STATUS, msg } }));
  for (const [name, screen] of Object.entries(CONFIRMABLE_TRUST_SCREENS)) {
    expect(await judge(startedAgo(180_000), { screen }), name).toMatchObject({ reasonKind: "trust_prompt", actionKind: "auto_trust_confirm" });
    expect(await judge(startedAgo(180_001), { screen }), name).toMatchObject({ reasonKind: "trust_prompt", actionKind: "escalate_parent" });
    expect(await judge(startedAgo(1_000, "Allow Bash(cat trust.txt)"), { screen }), name).toMatchObject({ reasonKind: "approval_prompt", actionKind: "escalate_parent" });
  }
  for (const [name, screen] of Object.entries(HOME_TRUST_SCREENS)) {
    expect(await judge(startedAgo(1_000), { screen }), name).toMatchObject({ reasonKind: "trust_prompt", actionKind: "escalate_parent" });
  }
});

it("#1168 状态说的是别的事，或信任框说是链接起的会话：刚起的终端也只叫上级，不自动确认", async () => {
  const fresh = (status: HerdrTerminal["status"]) => snapshotOf(terminalAt({ created_ms: NOW - 60_000, status }));
  const screen = CONFIRMABLE_TRUST_SCREENS.cap1;
  for (const status of [
    { state: "working", msg: "Reading files" }, { state: "done", msg: "All done" },
    { state: "blocked", kind: "question", msg: "Which?" }, { state: "blocked", kind: "auth", msg: "Login" },
  ] as const) {
    expect(await judge(fresh({ app: "claude-code", ...status }), { screen }), status.msg).toMatchObject({ verdict: "stuck", actionKind: "escalate_parent" });
  }
  const fromLink = screen.replace(" Files here", " A link started this session, so an earlier Yes doesn't count.\n Files here");
  expect(await judge(fresh(TRUST_SCREEN_STATUS), { screen: fromLink })).toMatchObject({ reasonKind: "trust_prompt", actionKind: "escalate_parent" });
});

it("#1168 屏上在干活的不算卡住；出错、意外退出的不等静默，直接算卡住；对接出错推给交办人，别人叫上级", async () => {
  const justNow = (patch: Partial<HerdrTerminal>) => snapshotOf(terminalAt(patch), { lastActivityAtMs: NOW });
  const failed = (msg: string): Partial<HerdrTerminal> => ({ status: { state: "error", app: "claude-code", msg } });
  const working = snapshotOf(terminalAt({ status: { state: "working", app: "agy" } }), { aiProgram: "agy", lastActivityAtMs: NOW - MIN });
  expect(await judge(working, { screen: AGY_WORKING })).toMatchObject({ verdict: "healthy", reasonKind: null, actionKind: "none" });
  const cases = [
    { snapshot: justNow(failed("API Error: 500 Internal server error")), screen: CLAUDE_API_ERROR, reasonKind: "terminal_error", actionKind: "escalate_parent", said: "API Error: 500" },
    { snapshot: justNow({ state: "finished", exit_code: 1 }), screen: AGY_CRASH, reasonKind: "unexpected_exit", actionKind: "escalate_parent", said: "heap out of memory" },
    { snapshot: justNow({ ...failed("API Error: 529 Overloaded"), labels: { "orca.role": "liaison" } }), screen: LIAISON_ERROR, reasonKind: "terminal_error", actionKind: "push_owner", said: "529 Overloaded" },
  ];
  for (const { snapshot, screen, said, ...expected } of cases) {
    const judgement = await judge(snapshot, { screen });
    expect(judgement).toMatchObject({ verdict: "stuck", ...expected, evidence: { silentMinutes: 0 } });
    expect(judgement.evidence.screenTailLines.join("\n"), "证据带上屏幕写的原因").toContain(said);
  }
});
