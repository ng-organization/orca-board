import { LOCAL_MACHINE_CODE, OTHER_PROJECT_SUMMARY, RESOLVING_PROJECT_SUMMARY } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  always,
  disposeResolvers,
  FOLDER_GONE,
  healthy,
  NO_ORIGIN,
  NOT_A_REPO,
  originIsFolder,
  questionOf,
  REPO,
  repoExcept,
  RETRY_MS,
  rpcError,
  says,
  setupUnresolved,
  TARGET,
  TIMED_OUT,
  WRONG_OWNER,
} from "./project-resolver-unresolved-test-fixture.ts";

// "Could not find out" is not "not a repository": the first is retried and carries a short reason, the second is final.

const nextRetry = () => vi.advanceTimersByTimeAsync(RETRY_MS);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  disposeResolvers();
  vi.useRealTimers();
});

it("原因｜从没查过是空；没查到以后有；认回来以后又是空", async () => {
  const t = setupUnresolved(always(WRONG_OWNER));
  expect(t.reason()).toBeNull();
  await t.remote();
  expect(t.reason()).toBe("remote_git_exit_128");
  t.change(healthy);
  await nextRetry();
  expect(t.reason()).toBeNull();
});

it("重试期间｜返回上一次尝试的结果，不多问一次 git", async () => {
  const t = setupUnresolved(always(FOLDER_GONE));
  await t.remote();
  expect(await t.remote()).toEqual(OTHER_PROJECT_SUMMARY);
  expect(t.sent).toHaveLength(1);

  t.change(always(TIMED_OUT));
  await nextRetry();
  expect(await t.remote()).toEqual(RESOLVING_PROJECT_SUMMARY);
  expect(t.reason()).toBe("remote_git_timeout");

  t.change(always(FOLDER_GONE));
  await nextRetry();
  expect(await t.remote()).toEqual(OTHER_PROJECT_SUMMARY);
  expect(t.reason()).toBe("remote_git_cwd_missing");
  expect(t.sent).toHaveLength(3);
});

it("重试期间｜间隔照现成的那张表", async () => {
  const t = setupUnresolved(always(WRONG_OWNER), { overrides: { retryBackoffMs: [100, 250] } });
  await t.remote();
  await vi.advanceTimersByTimeAsync(99);
  expect(t.sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.sent).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(249);
  expect(t.sent).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.sent).toHaveLength(3);
});

it("照旧｜「正在识别项目…」期间文件夹没了：通知监听的人改归「其他」", async () => {
  const t = setupUnresolved(always(TIMED_OUT));
  expect(await t.remote()).toEqual(RESOLVING_PROJECT_SUMMARY);
  t.change(always(FOLDER_GONE));
  await nextRetry();
  expect(t.events).toEqual([OTHER_PROJECT_SUMMARY]);
  expect(await t.remote()).toEqual(OTHER_PROJECT_SUMMARY);
});

it("输出语言｜发到远端的每一条 git 命令都带 LC_ALL=C", async () => {
  const noOrigin = repoExcept({ repo: says(`${TARGET}/.git`), origin: NO_ORIGIN, outer: NOT_A_REPO });
  const t = setupUnresolved(originIsFolder(says(TARGET), noOrigin));
  await t.remote();
  expect(new Set(t.sent.map(questionOf))).toEqual(new Set(["repo", "origin", "gitdir", "outer"]));
  expect(t.sent.map((argv) => argv.slice(0, argv.indexOf("git")))).toEqual(t.sent.map(() => ["env", "LC_ALL=C"]));
});

it("短词｜不带路径、设备名和命令原文：远端报错里有也不带", async () => {
  const t = setupUnresolved(always(rpcError(`cannot run git rev-parse in ${REPO} on box`)));
  await t.remote();
  expect(t.reason()).toMatch(/^remote_git_[A-Za-z0-9_]+$/u);
  expect(t.reason()).not.toMatch(/srv|widgets|rev-parse|box/u);
});

it("短词｜不带路径、设备名和命令原文：本机报错里有也不带", async () => {
  const t = setupUnresolved(healthy, {
    overrides: {
      resolveLocalRealpath: (cwd) => Promise.resolve(cwd),
      runLocalGit: () => Promise.resolve({ ok: false, kind: "transient", reason: `Command failed: git -C ${REPO} rev-parse` }),
    },
  });
  await t.local();
  expect(t.reason(LOCAL_MACHINE_CODE)).toMatch(/^local_git_[A-Za-z0-9_]+$/u);
  expect(t.reason(LOCAL_MACHINE_CODE)).not.toMatch(/srv|widgets|rev-parse|Command/u);
});

it("日志｜没查到的原因没变就只写一条，变了再写，都不带路径", async () => {
  const t = setupUnresolved(always(FOLDER_GONE));
  await t.remote();
  await nextRetry();
  await nextRetry();
  expect(t.sent).toHaveLength(3);
  expect(t.warnings.filter((line) => line.includes("remote_git_cwd_missing"))).toHaveLength(1);

  t.change(always(WRONG_OWNER));
  await nextRetry();
  await nextRetry();
  expect(t.warnings.filter((line) => line.includes("remote_git_exit_128"))).toHaveLength(1);
  expect(t.warnings.join("\n")).not.toContain(REPO);
});

it("照旧｜日志：超时每次都写一条", async () => {
  const t = setupUnresolved(always(TIMED_OUT));
  await t.remote();
  await nextRetry();
  await nextRetry();
  expect(t.warnings.filter((line) => line.includes("remote_git_timeout"))).toHaveLength(3);
});
