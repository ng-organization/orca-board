// 不经启动文件、直接裸跑 tools/check-git-push.ts 时，ORCA_BOARD_REAL_GH 和 ORCA_BOARD_REAL_GIT 要过同一个核对。
// 这里只留进程边界：被拒时「真 git」和「gh」一个都没跑（各自会留标记文件），合法时照常放行。
// 权限、属主、组、软链、路径写法的枚举在 shim-config.test.ts。
//
// 脚本放在仓库 node_modules/.cache/orca-board/ 下：系统临时目录里的 gh 本来就进不了 credential.helper
// 白名单，放那里测不出是哪一层拒的，也放不行合法的那条。
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeReadOnlyTree } from "../../testing/fixtures/writable-tree-cleanup.ts";
import { REPO_ROOT } from "../install-shims/install-shims-test-fixture.ts";
import {
  refusalProblems,
  runGitCommand,
  withUnauthorizedRemote,
  type ShimRun,
} from "./git-push-shim-test-fixture.ts";
import { CHECK_GIT_PUSH_SCRIPT, createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

const NON_TEMP_BASE = join(REPO_ROOT, "node_modules", ".cache", "orca-board");
const SCRIPT_DIR_PREFIX = "real-gh-trust-";

let fx: GitPushFixture;
let scriptDir: string;
let gitLog: string;
let ghMarker: string;

async function writeScript(dir: string, name: string, lines: readonly string[], mode: number): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, ["#!/bin/sh", ...lines, ""].join("\n"), "utf8");
  await chmod(path, mode);
  return path;
}

const writeLoggedGit = (mode: number): Promise<string> =>
  writeScript(
    join(scriptDir, `git-${mode.toString(8)}`),
    "git",
    [`printf '%s\\n' "$*" >> "${gitLog}"`, `exec "${fx.realGitPath}" "$@"`],
    mode,
  );

const writeFakeGh = (dir: string, mode: number): Promise<string> =>
  writeScript(dir, "gh", [`: > "${ghMarker}"`, "printf 'username=x\\npassword=y\\n'"], mode);

async function runBare(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<ShimRun> {
  return runGitCommand(fx, [CHECK_GIT_PUSH_SCRIPT, ...args], {
    bin: process.execPath,
    env: { PATH: fx.toolBinDir, GIT_TERMINAL_PROMPT: "0", ...env },
  });
}

beforeEach(async () => {
  fx = await createGitPushFixture();
  await mkdir(NON_TEMP_BASE, { recursive: true });
  scriptDir = await mkdtemp(join(NON_TEMP_BASE, SCRIPT_DIR_PREFIX));
  gitLog = join(fx.tempDir, "real-git-calls.log");
  ghMarker = join(fx.tempDir, "gh-ran");
});

afterEach(async () => {
  await removeReadOnlyTree(scriptDir, SCRIPT_DIR_PREFIX);
  await fx.cleanup();
});

it("ORCA_BOARD_REAL_GH 或 ORCA_BOARD_REAL_GIT 指向别人可写的脚本：拒绝并点明写权限，真 git 与 gh 都不执行", async () => {
  const git = await writeLoggedGit(0o755);
  // 0757 只有 other 可写；用 0777 的话，组可写那层会先拦下，看不出这层坏没坏。
  const writableGit = await writeLoggedGit(0o757);
  const writableGh = await writeFakeGh(join(scriptDir, "gh-0757"), 0o757);
  await withUnauthorizedRemote(async (url) => {
    for (const [args, env] of [
      [["status"], { ORCA_BOARD_REAL_GIT: git, ORCA_BOARD_REAL_GH: writableGh }],
      [
        ["-c", `credential.helper=!"${writableGh}" auth git-credential`, "ls-remote", url],
        { ORCA_BOARD_REAL_GIT: git, ORCA_BOARD_REAL_GH: writableGh },
      ],
      [["status"], { ORCA_BOARD_REAL_GIT: writableGit }],
    ] as const) {
      const res = await runBare(args, env);
      expect(refusalProblems(res, ["权限不可信", "other 写权限"]), args.join(" ")).toEqual([]);
      expect(existsSync(gitLog), "真 git 不得执行").toBe(false);
      expect(existsSync(ghMarker), "该 gh 不得执行").toBe(false);
    }
  });
});

it("ORCA_BOARD_REAL_GH 指向合法 0755 的 gh：指向它的凭据助手放行，git 真的会去叫它", async () => {
  const env = {
    ORCA_BOARD_REAL_GIT: await writeLoggedGit(0o755),
    ORCA_BOARD_REAL_GH: await writeFakeGh(join(scriptDir, "gh-ok"), 0o755),
  };
  const helper = `credential.helper=!"${env.ORCA_BOARD_REAL_GH}" auth git-credential`;
  const status = await runBare(["-c", helper, "status"], env);
  expect(status.code, status.stderr).toBe(0);
  expect(await readFile(gitLog, "utf8")).toBe(`-c ${helper} status\n`);

  await withUnauthorizedRemote(async (url) => {
    await runBare(["-c", helper, "ls-remote", url], env);
  });
  expect(existsSync(ghMarker), "合法的凭据助手应被 git 叫到").toBe(true);
});

it("临时目录下的假 gh、绕 .. 指过去的假 gh 都不能当凭据助手，脚本不执行", async () => {
  const fakeGh = await writeFakeGh(join(fx.tempDir, "untrusted-gh"), 0o755);
  await withUnauthorizedRemote(async (url) => {
    for (const path of [fakeGh, `/usr/bin/../..${fakeGh}`]) {
      const res = await runGitCommand(fx, [
        "-c",
        `credential.helper=!"${path}" auth git-credential`,
        "ls-remote",
        url,
      ]);
      expect(refusalProblems(res, ["受禁的 git 全局参数"]), path).toEqual([]);
      expect(existsSync(ghMarker), `假 gh 不得执行：${path}`).toBe(false);
    }
  });
});
