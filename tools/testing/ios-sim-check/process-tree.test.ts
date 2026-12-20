import { describe, expect, it } from "vitest";
import {
  collectDescendantPidsPostOrder,
  createProcessTreeTracker,
  isZombieStat,
  parsePsTable,
  type ProcessEntry,
  type PsReadResult,
  type RootProcessRef,
} from "./process-tree.ts";

interface RecordedSignal {
  readonly target: "pid" | "root";
  readonly pid: number;
  readonly signal: NodeJS.Signals;
}

function createFakeClock(): { readonly now: () => number; readonly waitInterval: (ms: number) => Promise<void> } {
  let current = 0;
  return {
    now: () => current,
    waitInterval: (ms) => {
      current += ms;
      return Promise.resolve();
    },
  };
}

function makeSequenceReader(frames: readonly PsReadResult[]): () => PsReadResult {
  let index = 0;
  return () => {
    const item = frames[Math.min(index, frames.length - 1)];
    index += 1;
    return item ?? { ok: true, entries: [] };
  };
}

function ok(entries: readonly ProcessEntry[]): PsReadResult { return { ok: true, entries }; }
function fail(error: string): PsReadResult { return { ok: false, error }; }
function entry(pid: number, ppid: number, lstart: string, stat = "S"): ProcessEntry { return { pid, ppid, stat, lstart }; }

function makeMockRoot(signals: RecordedSignal[], exitCode: number | null = null): RootProcessRef {
  return {
    pid: 100,
    exitCode,
    signalCode: null,
    kill: (signal = "SIGTERM") => {
      signals.push({ target: "root", pid: 100, signal });
      return true;
    },
  };
}

function runTracker(
  root: RootProcessRef,
  frames: readonly PsReadResult[],
  signals: RecordedSignal[],
  warnings: string[] = [],
): { readonly tracker: ReturnType<typeof createProcessTreeTracker>; readonly clock: ReturnType<typeof createFakeClock> } {
  const clock = createFakeClock();
  const tracker = createProcessTreeTracker(root, {
    readPs: makeSequenceReader(frames),
    signalPid: (pid, signal) => { signals.push({ target: "pid", pid, signal }); },
    warn: (msg) => { warnings.push(msg); },
    waitInterval: clock.waitInterval,
    now: clock.now,
  });
  return { tracker, clock };
}

describe("process-tree 纯解析与后序收集", () => {
  it("parsePsTable 解析 ps -axo pid=,ppid=,stat=,lstart= 并跳过畸形行", () => {
    const sample = [
      "    1     0 Ss   Tue Dec  1 20:19:01 2026    ",
      "  100     1 S    Sun Dec 20 13:00:00 2026",
      "  200   100 Z    Sun Dec 20 13:00:01 2026",
      "bad line",
      "    0     0 S    Sun Dec 20 13:00:00 2026",
    ].join("\n");
    expect(parsePsTable(sample)).toEqual([
      { pid: 1, ppid: 0, stat: "Ss", lstart: "Tue Dec  1 20:19:01 2026" },
      { pid: 100, ppid: 1, stat: "S", lstart: "Sun Dec 20 13:00:00 2026" },
      { pid: 200, ppid: 100, stat: "Z", lstart: "Sun Dec 20 13:00:01 2026" },
    ]);
    expect(isZombieStat("Z")).toBe(true);
    expect(isZombieStat("Z+")).toBe(true);
    expect(isZombieStat("Ss")).toBe(false);
  });

  it("collectDescendantPidsPostOrder 叶子在前根在后、跳过僵尸并处理已孤儿化子孙", () => {
    const table = [
      entry(100, 1, "T1"), entry(200, 100, "T2", "Ss"), entry(300, 200, "T3"),
      entry(400, 100, "T4", "Z"), entry(500, 400, "T5"), entry(600, 1, "T6", "Ss"),
      entry(700, 600, "T7"), entry(900, 1, "T9"),
    ];
    expect(collectDescendantPidsPostOrder(table, [100])).toEqual([300, 200, 100]);
    expect(collectDescendantPidsPostOrder(table, [100, 200, 600])).toEqual([300, 200, 100, 700, 600]);
  });

  it("collectDescendantPidsPostOrder 遇到循环 ppid 不会死循环", () => {
    const result = collectDescendantPidsPostOrder([entry(10, 20, "T1"), entry(20, 10, "T2")], [10]);
    expect([...result].sort((a, b) => a - b)).toEqual([10, 20]);
  });
});

describe("createProcessTreeTracker 防 PID 复用", () => {
  it("Appium 消失后同 PID 被无关进程复用时，绝不向其或其子孙发信号", async () => {
    const signals: RecordedSignal[] = [];
    const { tracker } = runTracker(
      { pid: 100, exitCode: null, signalCode: null },
      [ok([entry(100, 1, "T1")]), ok([entry(999, 1, "T9")]), ok([entry(100, 1, "T2"), entry(200, 100, "T2")])],
      signals,
    );
    expect(tracker.capture()).toEqual([100]);
    expect(tracker.capture()).toEqual([]);
    await tracker.stop({ termTimeoutMs: 100, killTimeoutMs: 100, pollIntervalMs: 50 });
    expect(signals).toEqual([]);
  });

  it("Appium 启动时间 lstart 变化时，绝不向复用 PID 的无关进程及其子孙发信号", async () => {
    const signals: RecordedSignal[] = [];
    const { tracker } = runTracker(
      { pid: 100, exitCode: null, signalCode: null },
      [ok([entry(100, 1, "T1")]), ok([entry(100, 1, "T2"), entry(200, 100, "T2")])],
      signals,
    );
    expect(tracker.capture()).toEqual([100]);
    await tracker.stop({ termTimeoutMs: 100, killTimeoutMs: 100, pollIntervalMs: 50 });
    expect(signals).toEqual([]);
  });

  it("首次 capture 前 root 已退出时，绝不认领同 PID 的新进程", async () => {
    const signals: RecordedSignal[] = [];
    const { tracker } = runTracker(
      { pid: 100, exitCode: 0, signalCode: null },
      [ok([entry(100, 1, "T2"), entry(200, 100, "T2")])],
      signals,
    );
    await tracker.stop({ termTimeoutMs: 100, killTimeoutMs: 100, pollIntervalMs: 50 });
    expect(signals).toEqual([]);
  });
});

describe("createProcessTreeTracker ps 读取失败回退", () => {
  it("ps 首次失败时仍回退杀活着的 Appium 并在 stderr 留警告", async () => {
    const signals: RecordedSignal[] = [];
    const warnings: string[] = [];
    const { tracker } = runTracker(makeMockRoot(signals), [fail("ps timeout")], signals, warnings);
    await tracker.stop({ termTimeoutMs: 50, killTimeoutMs: 50, pollIntervalMs: 50 });
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toContain("ps timeout");
    expect(signals.some((s) => s.target === "root" && s.signal === "SIGTERM")).toBe(true);
    expect(signals.some((s) => s.target === "root" && s.signal === "SIGKILL")).toBe(true);
  });

  it("ps 在轮询中途失败时不提前认为已全退，继续警告并升级到 SIGKILL", async () => {
    const signals: RecordedSignal[] = [];
    const warnings: string[] = [];
    const { tracker } = runTracker(
      makeMockRoot(signals),
      [ok([entry(100, 1, "T1"), entry(200, 100, "T1")]), fail("transient ps failure"), ok([entry(200, 1, "T1")]), ok([])],
      signals,
      warnings,
    );
    await tracker.stop({ termTimeoutMs: 50, killTimeoutMs: 100, pollIntervalMs: 50 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("transient ps failure");
    expect(signals.filter((s) => s.signal === "SIGTERM").map((s) => s.pid)).toEqual([200, 100]);
    expect(signals.some((s) => s.pid === 200 && s.signal === "SIGKILL")).toBe(true);
  });

  it("ps 在 SIGTERM 轮询中途失败时继续等待而非提前宣告已全退", async () => {
    const signals: RecordedSignal[] = [];
    const warnings: string[] = [];
    const { tracker, clock } = runTracker(
      { pid: 100, exitCode: null, signalCode: null },
      [ok([entry(100, 1, "T1"), entry(200, 100, "T1")]), fail("mid-poll error"), ok([entry(200, 1, "T1")]), ok([])],
      signals,
      warnings,
    );
    await tracker.stop({ termTimeoutMs: 150, killTimeoutMs: 50, pollIntervalMs: 50 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("mid-poll error");
    expect(clock.now()).toBe(150);
    expect(signals).toEqual([
      { target: "pid", pid: 200, signal: "SIGTERM" },
      { target: "pid", pid: 100, signal: "SIGTERM" },
    ]);
  });
});

describe("createProcessTreeTracker 孤儿孙进程与升级 SIGKILL", () => {
  it("Appium 先崩后，之前快照记住的孤儿孙进程照样被收且复用 PID 不被误杀", async () => {
    const signals: RecordedSignal[] = [];
    const liveRoot: { exitCode: number | null; signalCode: NodeJS.Signals | null; pid: number } = {
      pid: 100, exitCode: null, signalCode: null,
    };
    const { tracker } = runTracker(
      liveRoot,
      [ok([entry(100, 1, "T1"), entry(200, 100, "T2")]), ok([entry(200, 1, "T2")]), ok([entry(200, 1, "T9")])],
      signals,
    );
    expect(tracker.capture()).toEqual([200, 100]);
    liveRoot.exitCode = 1;
    await tracker.stop({ termTimeoutMs: 50, killTimeoutMs: 50, pollIntervalMs: 50 });
    expect(signals).toEqual([{ target: "pid", pid: 200, signal: "SIGTERM" }]);
  });

  it("SIGTERM 后新冒出来的子孙进程也会被收集并清理，忽略 SIGTERM 的子孙会升级到 SIGKILL", async () => {
    const signals: RecordedSignal[] = [];
    const { tracker } = runTracker(
      { pid: 100, exitCode: null, signalCode: null },
      [
        ok([entry(100, 1, "T1"), entry(200, 100, "T1")]),
        ok([entry(100, 1, "T1"), entry(200, 100, "T1"), entry(300, 200, "T2")]),
        ok([entry(300, 1, "T2")]),
        ok([]),
      ],
      signals,
    );
    await tracker.stop({ termTimeoutMs: 50, killTimeoutMs: 100, pollIntervalMs: 50 });
    expect(signals).toEqual([
      { target: "pid", pid: 200, signal: "SIGTERM" },
      { target: "pid", pid: 100, signal: "SIGTERM" },
      { target: "pid", pid: 300, signal: "SIGTERM" },
      { target: "pid", pid: 300, signal: "SIGKILL" },
    ]);
  });
});
