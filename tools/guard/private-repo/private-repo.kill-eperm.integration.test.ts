// 收 gh 进程组、系统不让收时（macOS 上刚退掉或真没权限都报 EPERM）：不崩溃、不放行，原来那句原因照给；
// 退回去单收子进程，还收不掉就写明。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";
import { createRefusedChild } from "../../testing/fixtures/refused-kill-test-fixture.ts";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));

import { checkPrivateGitHubPushTarget, runGhVisibilityCommand } from "./private-repo.ts";

const RUN = { ghBin: "gh", args: [], cwd: ".", env: {}, timeoutMs: 25 };
const TIMEOUT_REASON = "查询仓库可见性超时（25ms）";
const TOO_LONG = Buffer.alloc(65 * 1024, "a");

afterEach(() => {
  vi.restoreAllMocks();
});

it("超时收进程组报 EPERM、单收子进程成功：照样返回超时原因并退回单收", async () => {
  const { child, killedAlone, killSpy, groupTarget } = createRefusedChild({ group: "EPERM", child: "dies" });
  mocks.spawn.mockReturnValue(child);

  const outcome = await runGhVisibilityCommand(RUN);

  expect(killSpy).toHaveBeenCalledWith(groupTarget, "SIGKILL");
  expect(killedAlone).toHaveBeenCalled();
  expect(outcome).toEqual({ ok: false, reason: TIMEOUT_REASON });
});

it("输出超限收进程组报 EPERM、单收子进程成功：照样返回超限原因并退回单收", async () => {
  const { child, killedAlone } = createRefusedChild({ group: "EPERM", child: "dies" });
  mocks.spawn.mockReturnValue(child);

  const pending = runGhVisibilityCommand({ ...RUN, timeoutMs: 5_000 });
  child.stdout.emit("data", TOO_LONG);

  expect(await pending).toEqual({ ok: false, reason: "gh 输出超过大小上限" });
  expect(killedAlone).toHaveBeenCalled();
});

it("超时后进程组和子进程都报 EPERM：不放行，超时原因照给，并写明收不掉", async () => {
  mocks.spawn.mockReturnValue(createRefusedChild({ group: "EPERM", child: "refused" }).child);

  const outcome = await runGhVisibilityCommand(RUN);

  expect(outcome).toMatchObject({ ok: false });
  expect(outcome).toHaveProperty("reason", expect.stringMatching(/查询仓库可见性超时（25ms）.*无法收掉.*EPERM/u));
});

it("输出超限后进程组和子进程都报 EPERM：不放行，超限原因照给，并写明收不掉", async () => {
  const { child } = createRefusedChild({ group: "EPERM", child: "refused" });
  mocks.spawn.mockReturnValue(child);

  const pending = runGhVisibilityCommand({ ...RUN, timeoutMs: 5_000 });
  child.stdout.emit("data", TOO_LONG);
  const outcome = await pending;

  expect(outcome).toMatchObject({ ok: false });
  expect(outcome).toHaveProperty("reason", expect.stringMatching(/gh 输出超过大小上限.*无法收掉.*EPERM/u));
});

it("收进程组报 EACCES：不吞掉，退回单收并把原因写明", async () => {
  const { child, killedAlone } = createRefusedChild({ group: "EACCES", child: "dies" });
  mocks.spawn.mockReturnValue(child);

  const outcome = await runGhVisibilityCommand(RUN);

  expect(killedAlone).toHaveBeenCalled();
  expect(outcome).toMatchObject({ ok: false });
  expect(outcome).toHaveProperty("reason", expect.stringMatching(/查询仓库可见性超时（25ms）.*EACCES/u));
});

it("收进程组报 ESRCH（已经退完）：只给超时原因，不说收不掉", async () => {
  mocks.spawn.mockReturnValue(createRefusedChild({ group: "ESRCH", child: "dies" }).child);

  expect(await runGhVisibilityCommand(RUN)).toEqual({ ok: false, reason: TIMEOUT_REASON });
});

it("checkPrivateGitHubPushTarget 遇到进程组和子进程都收不掉：仍判定为不可确认私有（不放行）", async () => {
  // 要自己写一个别人改不了的 gh：检查机上的 node 过不了可信核对，走不到收进程那一步。
  const dir = await mkdtemp(join(tmpdir(), "orca-kill-eperm-gh-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const ghPath = join(dir, "gh");
  await writeExecutableScript(ghPath, "#!/bin/sh\nexit 1\n");
  mocks.spawn.mockReturnValue(createRefusedChild({ group: "EPERM", child: "refused" }).child);

  const outcome = await checkPrivateGitHubPushTarget({
    remoteUrl: "git@github.com:acme/ops-private.git",
    guardEnv: { ORCA_BOARD_REAL_GH: ghPath },
    gitEnv: {},
    selfGhScriptPaths: [],
    timeoutMs: 25,
    runGh: runGhVisibilityCommand,
  });

  expect(outcome.isPrivate).toBe(false);
  expect(outcome).toHaveProperty("reason", expect.stringMatching(/查询仓库可见性超时（25ms）.*EPERM/u));
});
