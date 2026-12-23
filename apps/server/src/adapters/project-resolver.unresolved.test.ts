import { LOCAL_MACHINE_CODE, OTHER_PROJECT_SUMMARY, RESOLVING_PROJECT_SUMMARY } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  always,
  BAD_CONFIG,
  disposeResolvers,
  fails,
  FOLDER_GONE,
  healthy,
  knownEntry,
  NO_ORIGIN,
  NOT_A_GITDIR,
  NOT_A_REPO,
  NOT_A_REPO_UP_TO_MOUNT,
  originIsFolder,
  REMOTE_REPO_PROJECT,
  REPO,
  repoExcept,
  RETRY_MS,
  rpcError,
  says,
  setupUnresolved,
  TARGET,
  TIMED_OUT,
  WRONG_OWNER,
  type GitAnswer,
  type GitAnswers,
  type StoreEntry,
} from "./project-resolver-unresolved-test-fixture.ts";

// "Could not find out" is not "not a repository": the first is retried and carries a short reason, the second is final.

const LOCAL_PROJECT = { kind: "local", name: "widgets" };
const settleBackground = () => vi.advanceTimersByTimeAsync(0);
const nextRetry = () => vi.advanceTimersByTimeAsync(RETRY_MS);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  disposeResolvers();
  vi.useRealTimers();
});

const UNRESOLVED_REMOTE: ReadonlyArray<readonly [string, GitAnswer, string]> = [
  [".git 指向的地方没了", fails(128, "fatal: not a git repository: /srv/main/.git/worktrees/widgets\n"), "remote_git_exit_128"],
  [".git 指向的地方没了（git 答 null）", fails(128, "fatal: not a git repository: (null)\n"), "remote_git_exit_128"],
  ["仓库配置坏了", BAD_CONFIG, "remote_git_exit_128"],
  ["属主不对", WRONG_OWNER, "remote_git_exit_128"],
  ["git 其余非 0 退出", fails(1, "error: something else\n"), "remote_git_exit_1"],
  ["远端没装 git", fails(127, "env: 'git': No such file or directory\n"), "remote_git_spawn_failed"],
  ["远端文件夹没了", FOLDER_GONE, "remote_git_cwd_missing"],
];

it.each(UNRESOLVED_REMOTE)("没查到｜%s：归「其他」，原因短词读得到", async (_label, answer, reason) => {
  const t = setupUnresolved(always(answer));
  expect(await t.remote()).toEqual(OTHER_PROJECT_SUMMARY);
  expect(t.reason()).toBe(reason);
});

it.each(UNRESOLVED_REMOTE)("没查到｜%s：不当成确定的结果存，故障过去自己认回来并通知", async (_label, answer) => {
  const t = setupUnresolved(always(answer));
  await t.remote();
  await nextRetry();
  expect(t.sent).toHaveLength(2);
  expect(t.events).toEqual([]);

  t.change(healthy);
  await nextRetry();
  expect(t.events).toMatchObject([REMOTE_REPO_PROJECT]);
  expect(await t.remote()).toMatchObject(REMOTE_REPO_PROJECT);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(UNRESOLVED_REMOTE)("没查到｜%s：以前认出过的照旧用上次的，存盘那条不删", async (_label, answer) => {
  const known = knownEntry("m2");
  const t = setupUnresolved(always(answer), { known });
  expect(await t.remote()).toEqual(known.project);
  await settleBackground();
  expect(await t.remote()).toEqual(known.project);
  await nextRetry();
  expect(await t.remote()).toEqual(known.project);
  expect(t.saved()).toEqual([known.project]);
});

const UNREADABLE_FOLDER = [["没权限", "EACCES"], ["路径中间不是文件夹", "ENOTDIR"]] as const;

function setupUnreadable(code: string, known?: StoreEntry) {
  const folder = { readable: false, asked: 0 };
  const t = setupUnresolved(healthy, {
    ...(known !== undefined ? { known } : {}),
    overrides: {
      resolveLocalRealpath: (cwd) => {
        folder.asked += 1;
        if (folder.readable) return Promise.resolve(cwd);
        return Promise.reject(Object.assign(new Error(`${code}: ${cwd}`), { code }));
      },
      runLocalGit: (cwd, args) =>
        Promise.resolve({
          ok: true,
          stdout: args.includes("--git-common-dir") ? `${cwd}/.git` : "https://github.com/acme/widgets.git",
        }),
    },
  });
  return { ...t, folder };
}

it.each(UNREADABLE_FOLDER)("没查到｜目录读不了（%s）：归「其他」，带原因，读得了以后自己认回来并通知", async (_label, code) => {
  const t = setupUnreadable(code);
  expect(await t.local()).toEqual(OTHER_PROJECT_SUMMARY);
  expect(t.reason(LOCAL_MACHINE_CODE)).toBe(`local_realpath_${code}`);

  t.folder.readable = true;
  await nextRetry();
  expect(t.events).toMatchObject([REMOTE_REPO_PROJECT]);
  expect(t.reason(LOCAL_MACHINE_CODE)).toBeNull();
});

it.each(UNREADABLE_FOLDER)("没查到｜目录读不了（%s）：以前认出过的照旧用上次的，存盘那条不删", async (_label, code) => {
  const known = knownEntry(LOCAL_MACHINE_CODE);
  const t = setupUnreadable(code, known);
  await t.local();
  await settleBackground();
  expect(await t.local()).toEqual(known.project);
  expect(t.saved()).toEqual([known.project]);
});

it.each(UNREADABLE_FOLDER)("日志｜目录读不了（%s）：重试时原因没变就只写一条，不带路径", async (_label, code) => {
  const t = setupUnreadable(code);
  await t.local();
  await nextRetry();
  await nextRetry();
  expect(t.folder.asked).toBe(3);
  expect(t.warnings.filter((line) => line.includes(`local_realpath_${code}`))).toHaveLength(1);
  expect(t.warnings.join("\n")).not.toContain(REPO);
});

it("没查到｜设备断开、以前没认出过：归「其他」，带原因，不去连也不排重试，连上以后再查", async () => {
  const t = setupUnresolved(healthy);
  expect(await t.remote(false)).toEqual(OTHER_PROJECT_SUMMARY);
  expect(t.reason()).toBe("remote_machine_disconnected");
  expect(t.sent).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);

  expect(await t.remote()).toMatchObject(REMOTE_REPO_PROJECT);
  expect(t.reason()).toBeNull();
});

it("照旧｜设备断开、以前认出过：用上次认出的项目，存盘那条不删", async () => {
  const known = knownEntry("m2");
  const t = setupUnresolved(healthy, { known });
  expect(await t.remote(false)).toEqual(known.project);
  expect(t.saved()).toEqual([known.project]);
  expect(t.sent).toEqual([]);
});

it("原因｜设备断开、以前认出过：没去查就不改，上次查到了是空，上次没查到就还是那次的短词", async () => {
  const t = setupUnresolved(healthy, { overrides: { cacheTtlMs: 0 } });
  await t.remote();
  expect(await t.remote(false)).toMatchObject(REMOTE_REPO_PROJECT);
  expect(t.reason()).toBeNull();

  t.change(always(WRONG_OWNER));
  await t.remote();
  await settleBackground();
  expect(t.reason()).toBe("remote_git_exit_128");
  const asked = t.sent.length;
  expect(await t.remote(false)).toMatchObject(REMOTE_REPO_PROJECT);
  expect(t.reason()).toBe("remote_git_exit_128");
  expect(t.sent).toHaveLength(asked);
});

const STILL_RESOLVING: ReadonlyArray<readonly [string, GitAnswer, string]> = [
  ["超时", TIMED_OUT, "remote_git_timeout"],
  ["被信号杀掉", fails(137, "Killed"), "remote_git_exit_signal_9"],
  ["远端调用失败", rpcError("unreachable"), "remote_git_rpc_unreachable"],
];

it.each(STILL_RESOLVING)("没查到｜%s：照旧归「正在识别项目…」，原因短词读得到", async (_label, answer, reason) => {
  const t = setupUnresolved(always(answer));
  expect(await t.remote()).toEqual(RESOLVING_PROJECT_SUMMARY);
  expect(t.reason()).toBe(reason);
});

// The repository itself is found, but a follow-up question (origin, enclosing repository, folder used as origin) is not answered.
const UNRESOLVED_FOLLOW_UP: ReadonlyArray<readonly [string, GitAnswers, string]> = [
  ["问 origin 时配置坏了", repoExcept({ origin: BAD_CONFIG, outer: NOT_A_REPO }), "remote_git_exit_128"],
  ["问 origin 时文件夹没了", repoExcept({ origin: FOLDER_GONE, outer: NOT_A_REPO }), "remote_git_cwd_missing"],
  ["问外层仓库时属主不对", repoExcept({ origin: NO_ORIGIN, outer: WRONG_OWNER }), "remote_git_exit_128"],
  [
    "查本地 origin 是不是仓库时没权限",
    originIsFolder(fails(128, `fatal: Invalid path '${TARGET}': Permission denied\n`), healthy),
    "remote_git_exit_128",
  ],
  ["问本地 origin 的仓库时属主不对", originIsFolder(says(TARGET), always(WRONG_OWNER)), "remote_git_exit_128"],
  ["问本地 origin 的仓库时文件夹没了", originIsFolder(says(TARGET), always(FOLDER_GONE)), "remote_git_cwd_missing"],
];

it.each(UNRESOLVED_FOLLOW_UP)("没查到｜认出仓库以后，%s：归组照旧，带原因，不存，自己认回来并通知", async (_label, answers, reason) => {
  const t = setupUnresolved(answers);
  expect(await t.remote()).toMatchObject(LOCAL_PROJECT);
  expect(t.reason()).toBe(reason);
  expect(t.saved()).toEqual([]);
  expect(await t.remote()).toMatchObject(LOCAL_PROJECT);

  t.change(healthy);
  await nextRetry();
  expect(t.events).toMatchObject([REMOTE_REPO_PROJECT]);
  expect(t.reason()).toBeNull();
});

it.each(UNRESOLVED_FOLLOW_UP)("没查到｜认出仓库以后，%s：以前认出过的照旧用上次的，存盘那条不换", async (_label, answers) => {
  const known = knownEntry("m2");
  const t = setupUnresolved(answers, { known });
  await t.remote();
  await settleBackground();
  expect(await t.remote()).toEqual(known.project);
  expect(t.saved()).toEqual([known.project]);
});

const DEFINITIVE: ReadonlyArray<readonly [string, GitAnswers, object]> = [
  ["一路往上都不是仓库", always(NOT_A_REPO), OTHER_PROJECT_SUMMARY],
  ["往上找到挂载点都不是仓库", always(NOT_A_REPO_UP_TO_MOUNT), OTHER_PROJECT_SUMMARY],
  ["没有 origin，外层也不是仓库", repoExcept({ origin: NO_ORIGIN, outer: NOT_A_REPO }), LOCAL_PROJECT],
  ["本地 origin 不是仓库", originIsFolder(NOT_A_GITDIR, healthy), LOCAL_PROJECT],
];

it.each(DEFINITIVE)("照旧｜git 明确答了「没有」，%s：当确定的结果，只查一次", async (_label, answers, project) => {
  const t = setupUnresolved(answers);
  expect(await t.remote()).toMatchObject(project);
  const asked = t.sent.length;
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(RETRY_MS * 10);
  expect(await t.remote()).toMatchObject(project);
  expect(t.sent).toHaveLength(asked);
});

it.each(DEFINITIVE)("原因｜git 明确答了「没有」，%s：没有「没查到」的原因", async (_label, answers) => {
  const t = setupUnresolved(answers);
  await t.remote();
  expect(t.reason()).toBeNull();
});

it("照旧｜以前认出过、现在确定不是仓库：改归「其他」，存盘那条删掉", async () => {
  const t = setupUnresolved(always(NOT_A_REPO), { known: knownEntry("m2") });
  await t.remote();
  await settleBackground();
  expect(await t.remote()).toEqual(OTHER_PROJECT_SUMMARY);
  expect(t.saved()).toEqual([]);
});
