import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGhTerminationController } from "./github-cli-process.ts";

interface SignalCall {
  readonly pid: number | undefined;
  readonly signal: NodeJS.Signals;
  readonly leaderExited: boolean;
}

interface SettleCall {
  readonly exitCode: number | null;
  readonly spawnErrorCode?: string;
}

function createHarness(options: {
  readonly pid?: number | undefined;
  readonly initialGroupAlive?: boolean;
} = {}): {
  readonly signals: SignalCall[];
  readonly settles: SettleCall[];
  readonly destroyStreams: ReturnType<typeof vi.fn<() => void>>;
  readonly setGroupAlive: (alive: boolean) => void;
  readonly controller: ReturnType<typeof createGhTerminationController>;
} {
  let groupAlive = options.initialGroupAlive ?? true;
  const signals: SignalCall[] = [];
  const settles: SettleCall[] = [];
  const destroyStreams = vi.fn<() => void>();
  const controller = createGhTerminationController({
    pid: "pid" in options ? options.pid : 4242,
    signalGroup: (pid, signal, leaderExited) => {
      signals.push({ pid, signal, leaderExited });
    },
    isGroupAlive: () => groupAlive,
    destroyStreams,
    onSettle: (exitCode, spawnErrorCode) => {
      settles.push(
        spawnErrorCode === undefined ? { exitCode } : { exitCode, spawnErrorCode },
      );
    },
    sigkillGraceMs: 300,
    postKillSettleMs: 500,
    groupDrainPollMs: 10,
  });
  return {
    signals,
    settles,
    destroyStreams,
    setGroupAlive: (alive) => { groupAlive = alive; },
    controller,
  };
}

describe("createGhTerminationController: SIGKILL escalation and drain", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not settle on close after SIGKILL until the process group drains", () => {
    const h = createHarness({ initialGroupAlive: true });
    let timedOut = false;
    h.controller.armTimeout(400, () => { timedOut = true; });

    vi.advanceTimersByTime(400);
    expect(timedOut).toBe(true);
    expect(h.signals).toEqual([{ pid: 4242, signal: "SIGTERM", leaderExited: false }]);

    vi.advanceTimersByTime(300);
    expect(h.signals).toEqual([
      { pid: 4242, signal: "SIGTERM", leaderExited: false },
      { pid: 4242, signal: "SIGKILL", leaderExited: false },
    ]);

    // Leader closes while a grandchild is still finishing kernel exit / reaping.
    h.controller.handleClose(null);
    expect(h.settles).toEqual([]);

    vi.advanceTimersByTime(20);
    expect(h.settles).toEqual([]);

    // OS finishes reaping the grandchild -> settles on next drain poll.
    h.setGroupAlive(false);
    vi.advanceTimersByTime(10);
    expect(h.settles).toEqual([{ exitCode: null }]);
    expect(h.destroyStreams).not.toHaveBeenCalled();
  });

  it("keeps SIGKILL escalation alive when leader exits on SIGTERM while grandchild stays in process group", () => {
    const h = createHarness({ initialGroupAlive: true });
    h.controller.armTimeout(400, () => {});

    vi.advanceTimersByTime(400);
    expect(h.signals).toEqual([{ pid: 4242, signal: "SIGTERM", leaderExited: false }]);

    h.controller.handleExit();
    h.controller.handleClose(0);
    expect(h.settles).toEqual([]);

    // Must wait out the SIGKILL grace period and signal with leaderExited=true (-pid only).
    vi.advanceTimersByTime(300);
    expect(h.signals).toEqual([
      { pid: 4242, signal: "SIGTERM", leaderExited: false },
      { pid: 4242, signal: "SIGKILL", leaderExited: true },
    ]);
    expect(h.settles).toEqual([]);

    h.setGroupAlive(false);
    vi.advanceTimersByTime(10);
    expect(h.settles).toEqual([{ exitCode: 0 }]);
  });
});

describe("createGhTerminationController: early drain, deadline, and normal exit", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("settles early and cancels SIGKILL once the process group drains during the SIGTERM grace period", () => {
    const h = createHarness({ initialGroupAlive: true });
    h.controller.armTimeout(400, () => {});

    vi.advanceTimersByTime(400);
    h.controller.handleClose(0);
    expect(h.settles).toEqual([]);

    // Grandchild finishes exiting cleanly 20ms later.
    h.setGroupAlive(false);
    vi.advanceTimersByTime(10);
    expect(h.settles).toEqual([{ exitCode: 0 }]);

    // Advancing past the grace period must not send SIGKILL.
    vi.advanceTimersByTime(1_000);
    expect(h.signals).toEqual([{ pid: 4242, signal: "SIGTERM", leaderExited: false }]);
  });

  it("bounds settlement by postKillSettleMs and destroys streams if a process remains unreaped", () => {
    const h = createHarness({ initialGroupAlive: true });
    h.controller.armTimeout(400, () => {});

    vi.advanceTimersByTime(700);
    expect(h.signals).toHaveLength(2);
    expect(h.settles).toEqual([]);

    vi.advanceTimersByTime(490);
    expect(h.settles).toEqual([]);

    vi.advanceTimersByTime(10);
    expect(h.destroyStreams).toHaveBeenCalledTimes(1);
    expect(h.settles).toEqual([{ exitCode: null }]);
  });

  it("settles immediately on normal close without probing process group", () => {
    const isGroupAlive = vi.fn(() => true);
    const onSettle = vi.fn();
    const controller = createGhTerminationController({
      pid: 4242,
      signalGroup: vi.fn(),
      isGroupAlive,
      destroyStreams: vi.fn(),
      onSettle,
    });
    controller.armTimeout(4_000, () => {});
    controller.handleClose(0);

    expect(onSettle).toHaveBeenCalledWith(0, undefined);
    expect(isGroupAlive).not.toHaveBeenCalled();
  });
});
