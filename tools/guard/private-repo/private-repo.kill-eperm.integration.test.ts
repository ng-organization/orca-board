// 模拟 macOS 上收进程组报 EPERM（刚退掉或真没权限）及其他错误时的行为：
// - 不崩溃、不把 EPERM 当放行；
// - 退回去单收子进程，单收仍失败时把原因写明。
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: mocks.spawn,
  };
});

import { checkPrivateGitHubPushTarget, runGhVisibilityCommand } from "./private-repo.ts";

const FAKE_PID = 42_001;

function errno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function createFakeChild(killImpl: (signal?: NodeJS.Signals) => boolean): {
  readonly child: EventEmitter & {
    readonly pid: number;
    readonly stdout: PassThrough;
    readonly kill: ReturnType<typeof vi.fn>;
  };
  readonly killSpy: ReturnType<typeof vi.fn>;
} {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdout: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  const killSpy = vi.fn(killImpl);
  child.pid = FAKE_PID;
  child.stdout = new PassThrough();
  child.kill = killSpy;
  return { child, killSpy };
}

function spyProcessGroupKill(errorToThrow: NodeJS.ErrnoException): ReturnType<typeof vi.spyOn> {
  const realKill = process.kill.bind(process);
  return vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
    if (pid === -FAKE_PID) {
      throw errorToThrow;
    }
    return realKill(pid, signal);
  });
}

beforeEach(() => {
  mocks.spawn.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("超时收进程组报 EPERM、单收子进程成功：照样返回超时原因并退回单收", async () => {
  const { child, killSpy } = createFakeChild(() => true);
  mocks.spawn.mockReturnValue(child);
  const killSpyGroup = spyProcessGroupKill(errno("EPERM", "operation not permitted"));

  const outcome = await runGhVisibilityCommand({
    ghBin: "gh",
    args: [],
    cwd: ".",
    env: {},
    timeoutMs: 25,
  });

  expect(killSpyGroup).toHaveBeenCalledWith(-FAKE_PID, "SIGKILL");
  expect(killSpy).toHaveBeenCalledWith("SIGKILL");
  expect(outcome).toEqual({
    ok: false,
    reason: "查询仓库可见性超时（25ms）",
  });
});

it("输出超限收进程组报 EPERM、单收子进程成功：照样返回超限原因并退回单收", async () => {
  const { child, killSpy } = createFakeChild(() => true);
  mocks.spawn.mockReturnValue(child);
  const killSpyGroup = spyProcessGroupKill(errno("EPERM", "operation not permitted"));

  const pending = runGhVisibilityCommand({
    ghBin: "gh",
    args: [],
    cwd: ".",
    env: {},
    timeoutMs: 5_000,
  });
  child.stdout.emit("data", Buffer.alloc(65 * 1024, "a"));
  const outcome = await pending;

  expect(killSpyGroup).toHaveBeenCalledWith(-FAKE_PID, "SIGKILL");
  expect(killSpy).toHaveBeenCalledWith("SIGKILL");
  expect(outcome).toEqual({
    ok: false,
    reason: "gh 输出超过大小上限",
  });
});

it("收进程组报 EPERM 且单收子进程也报 EPERM：不放行，且把无法收掉的原因写明", async () => {
  const { child, killSpy } = createFakeChild(() => {
    throw errno("EPERM", "operation not permitted");
  });
  mocks.spawn.mockReturnValue(child);
  spyProcessGroupKill(errno("EPERM", "operation not permitted"));

  const outcome = await runGhVisibilityCommand({
    ghBin: "gh",
    args: [],
    cwd: ".",
    env: {},
    timeoutMs: 25,
  });

  expect(killSpy).toHaveBeenCalledWith("SIGKILL");
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) {
    expect(outcome.reason).toContain("查询仓库可见性超时（25ms）");
    expect(outcome.reason).toContain("EPERM");
    expect(outcome.reason).toContain("无法收掉");
  }
});

it("收进程组报 EACCES：不吞掉，退回单收并把原因写明", async () => {
  const { child, killSpy } = createFakeChild(() => true);
  mocks.spawn.mockReturnValue(child);
  spyProcessGroupKill(errno("EACCES", "permission denied"));

  const outcome = await runGhVisibilityCommand({
    ghBin: "gh",
    args: [],
    cwd: ".",
    env: {},
    timeoutMs: 25,
  });

  expect(killSpy).toHaveBeenCalledWith("SIGKILL");
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) {
    expect(outcome.reason).toContain("查询仓库可见性超时（25ms）");
    expect(outcome.reason).toContain("EACCES");
  }
});

it("checkPrivateGitHubPushTarget 遇到收进程组报 EPERM：仍判定为不可确认私有（不放行）", async () => {
  const { child } = createFakeChild(() => {
    throw errno("EPERM", "operation not permitted");
  });
  mocks.spawn.mockReturnValue(child);
  spyProcessGroupKill(errno("EPERM", "operation not permitted"));

  const outcome = await checkPrivateGitHubPushTarget({
    remoteUrl: "git@github.com:acme/ops-private.git",
    guardEnv: { ORCA_BOARD_REAL_GH: process.execPath },
    gitEnv: {},
    selfGhScriptPaths: [],
    timeoutMs: 25,
    runGh: (params) => runGhVisibilityCommand(params),
  });

  expect(outcome.isPrivate).toBe(false);
  if (!outcome.isPrivate) {
    expect(outcome.reason).toContain("查询仓库可见性超时（25ms）");
    expect(outcome.reason).toContain("EPERM");
  }
});
