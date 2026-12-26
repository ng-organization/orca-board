// 模拟 lowest-record 收 git 进程组报 EPERM / EACCES 时的行为：
// - 不崩溃、不变成放行（ok: false, kind: "timeout"）；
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

import { readLowestRecord } from "./lowest-record.ts";

const FAKE_PID = 42_003;

function errno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function createFakeChild(killImpl: (signal?: NodeJS.Signals) => boolean): {
  readonly child: EventEmitter & {
    readonly pid: number;
    readonly stdin: PassThrough;
    readonly stdout: PassThrough;
    readonly stderr: PassThrough;
    readonly kill: ReturnType<typeof vi.fn>;
  };
  readonly killSpy: ReturnType<typeof vi.fn>;
} {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  const killSpy = vi.fn(killImpl);
  child.pid = FAKE_PID;
  child.stdin = new PassThrough();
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

it("超时收进程组报 EPERM、单收子进程成功：退回单收且照样报 timeout", async () => {
  const { child, killSpy } = createFakeChild(() => true);
  mocks.spawn.mockReturnValue(child);
  const killGroupSpy = spyProcessGroupKill(errno("EPERM", "operation not permitted"));

  const reading = await readLowestRecord({ cwd: ".", timeoutMs: 25 });

  expect(killGroupSpy).toHaveBeenCalledWith(-FAKE_PID, "SIGKILL");
  expect(killSpy).toHaveBeenCalledWith("SIGKILL");
  expect(reading.ok).toBe(false);
  if (!reading.ok) {
    expect(reading.kind).toBe("timeout");
  }
});

it("超时收进程组报 EPERM 且单收子进程也报 EPERM：写明 EPERM，不悄悄吞掉", async () => {
  const { child, killSpy } = createFakeChild(() => {
    throw errno("EPERM", "operation not permitted");
  });
  mocks.spawn.mockReturnValue(child);
  spyProcessGroupKill(errno("EPERM", "operation not permitted"));

  const reading = await readLowestRecord({ cwd: ".", timeoutMs: 25 });

  expect(killSpy).toHaveBeenCalledWith("SIGKILL");
  expect(reading.ok).toBe(false);
  if (!reading.ok) {
    expect(reading.kind).toBe("timeout");
    expect(reading.reason).toContain("EPERM");
    expect(reading.reason).toContain("无法收掉");
  }
});

it("超时收进程组报 EACCES：不崩溃，退回单收并写明 EACCES", async () => {
  const { child, killSpy } = createFakeChild(() => true);
  mocks.spawn.mockReturnValue(child);
  spyProcessGroupKill(errno("EACCES", "permission denied"));

  const reading = await readLowestRecord({ cwd: ".", timeoutMs: 25 });

  expect(killSpy).toHaveBeenCalledWith("SIGKILL");
  expect(reading.ok).toBe(false);
  if (!reading.ok) {
    expect(reading.kind).toBe("timeout");
    expect(reading.reason).toContain("EACCES");
  }
});
