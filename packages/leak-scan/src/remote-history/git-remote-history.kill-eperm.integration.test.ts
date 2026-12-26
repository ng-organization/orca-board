// 问远端到了时限、系统不让收 git 进程组时：退回去单收子进程，结果仍是「问不出来」（不放行）；
// 收不掉的原因要传到用户眼前，不能停在没人读的字段里。
import { execFileSync, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ spawnRemote: vi.fn() }));

// 只有问远端的 git 单独成组；读本机仓库的照旧用真 git。
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (bin: string, args: readonly string[], options: SpawnOptions): unknown =>
      options.detached === true ? mocks.spawnRemote() : actual.spawn(bin, args, options),
  };
});

import { askRemoteHistory } from "./git-remote-history.ts";

const GIT_ENV = {
  PATH: process.env["PATH"],
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orca-kill-eperm-"));
  const git = (...args: readonly string[]): string =>
    execFileSync("git", args, { cwd: dir, env: GIT_ENV, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const PID = 42_002;

/** 收整组报 `group`，单收子进程报 `alone`（不给就收得掉）；问到一半到时限。返回用户看得到的东西。 */
async function askUntilDeadline(group: string, alone?: string) {
  const killError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`kill ${code}`), { code });
  const killedAlone = vi.fn();
  // Node 的 child.kill 被系统拒绝时不抛错，只发 error 事件、返回 false；process.kill 才抛。
  const kill = (): boolean => {
    if (alone === undefined) killedAlone();
    else child.emit("error", killError(alone));
    return alone === undefined;
  };
  const child: EventEmitter = Object.assign(new EventEmitter(), {
    pid: PID, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(), kill,
  });
  const realKill = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === -PID) throw killError(group);
    if (pid !== PID) return realKill(pid, signal);
    if (alone !== undefined) throw killError(alone);
    killedAlone();
    return true;
  });
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  mocks.spawnRemote.mockImplementation(() => {
    queueMicrotask(() => { deadline.abort(); });
    return child;
  });
  const printed = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const history = await askRemoteHistory({
    ctx: { gitBin: "git", cwd: dir, env: GIT_ENV },
    remoteName: "origin",
    pushUrl: "https://example.invalid/repo.git",
  });
  return { history, killedAlone, shown: JSON.stringify([history, printed.mock.calls]) };
}

const TIMED_OUT = { kind: "unaskable", cause: { kind: "timeout" } };

it("收进程组报 EPERM、单收子进程成功：退回单收，仍判问不出来（超时）", async () => {
  const { history, killedAlone } = await askUntilDeadline("EPERM");

  expect(killedAlone).toHaveBeenCalled();
  expect(history).toMatchObject(TIMED_OUT);
});

it("进程组和子进程都报 EPERM：仍判问不出来（超时），并让用户看到收不掉", async () => {
  const { history, shown } = await askUntilDeadline("EPERM", "EPERM");

  expect(history).toMatchObject(TIMED_OUT);
  expect(shown).toContain("EPERM");
});

it("收进程组报 EACCES：退回单收，仍判问不出来（超时），并让用户看到 EACCES", async () => {
  const { history, killedAlone, shown } = await askUntilDeadline("EACCES");

  expect(killedAlone).toHaveBeenCalled();
  expect(history).toMatchObject(TIMED_OUT);
  expect(shown).toContain("EACCES");
});
