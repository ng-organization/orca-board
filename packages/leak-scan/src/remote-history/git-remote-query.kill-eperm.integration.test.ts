// 模拟收 git 进程组报 EPERM / EACCES 时的行为：
// - 不崩溃、不变成放行（exitCode 仍为 null、timedOut 为 true）；
// - 退回去单收子进程，单收仍失败或非 ESRCH/EPERM 错时写明，不悄悄吞掉。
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

import { runRemoteQuery } from "./git-remote-query.ts";

const FAKE_PID = 42_002;

function errno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function createFakeChild(killImpl: (signal?: NodeJS.Signals) => boolean): {
  readonly child: EventEmitter & {
    readonly pid: number;
    readonly stdout: PassThrough;
    readonly stderr: PassThrough;
    readonly kill: ReturnType<typeof vi.fn>;
  };
  readonly killSpy: ReturnType<typeof vi.fn>;
} {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  const killSpy = vi.fn(killImpl);
  child.pid = FAKE_PID;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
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

it("超时收进程组报 EPERM、单收子进程成功：退回单收且保持 timedOut（不放行）", async () => {
  const { child, killSpy } = createFakeChild(() => true);
  mocks.spawn.mockReturnValue(child);
  const killGroupSpy = spyProcessGroupKill(errno("EPERM", "operation not permitted"));
  const controller = new AbortController();

  const pending = runRemoteQuery({
    gitBin: "git",
    cwd: ".",
    env: {},
    query: { kind: "list-refs", url: "https://example.invalid/repo.git" },
    deadline: controller.signal,
  });
  controller.abort();
  const res = await pending;

  expect(killGroupSpy).toHaveBeenCalledWith(-FAKE_PID, "SIGKILL");
  expect(killSpy).toHaveBeenCalledWith("SIGKILL");
  expect(res.exitCode).toBeNull();
  expect(res.timedOut).toBe(true);
});

it("超时收进程组报 EPERM 且单收子进程也报 EPERM：写明 EPERM，不悄悄吞掉", async () => {
  const { child, killSpy } = createFakeChild(() => {
    throw errno("EPERM", "operation not permitted");
  });
  mocks.spawn.mockReturnValue(child);
  spyProcessGroupKill(errno("EPERM", "operation not permitted"));
  const controller = new AbortController();

  const pending = runRemoteQuery({
    gitBin: "git",
    cwd: ".",
    env: {},
    query: { kind: "list-refs", url: "https://example.invalid/repo.git" },
    deadline: controller.signal,
  });
  controller.abort();
  const res = await pending;

  expect(killSpy).toHaveBeenCalledWith("SIGKILL");
  expect(res.exitCode).toBeNull();
  expect(res.timedOut).toBe(true);
  expect(res.stderr).toContain("EPERM");
  expect(res.stderr).toContain("无法收掉");
});

it("超时收进程组报 EACCES：退回单收且写明 EACCES，不悄悄吞掉", async () => {
  const { child, killSpy } = createFakeChild(() => true);
  mocks.spawn.mockReturnValue(child);
  spyProcessGroupKill(errno("EACCES", "permission denied"));
  const controller = new AbortController();

  const pending = runRemoteQuery({
    gitBin: "git",
    cwd: ".",
    env: {},
    query: { kind: "list-refs", url: "https://example.invalid/repo.git" },
    deadline: controller.signal,
  });
  controller.abort();
  const res = await pending;

  expect(killSpy).toHaveBeenCalledWith("SIGKILL");
  expect(res.exitCode).toBeNull();
  expect(res.timedOut).toBe(true);
  expect(res.stderr).toContain("EACCES");
});
