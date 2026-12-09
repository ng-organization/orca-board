// #293 验收测试（e2e 项目）：第 2 条。
// 同一个假 git 放在 PATH 最前面：参数里只要有 `-c` 就非 0 退出并报错，否则转交真 git（真 git 的绝对路径，
// 用 resolveNonShimGitBinary 跳过防泄露替身找出来）。在这个环境里把
// tools/release/signing/signing.terminal-env.e2e.test.ts 原样导进来跑：它的每条测试都挂在「#293 2」下面，
// 照它自己的写法跑、照 e2e 项目的时限（不另起子进程，不改时限），要全过；最后一条核对它们全过
// （没有失败、没有跳过，至少 8 条），并且假 git 确实被用上了。
// 每条测试开跑前都把 PATH 换成假 git 在最前面（被导入的文件每条测试后会 vi.unstubAllEnvs()，所以每条都重新换）。
// 安全：HOME、XDG 目录照测试运行器给的临时目录，不改；假 git 放在 mkdtemp 建的临时目录；
// 删目录只删 mkdtemp 返回、前缀核对过的路径。
import { existsSync, mkdtempSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TARGET_TEST = "./signing.terminal-env.e2e.test.ts";
const WORK_PREFIX = "orca-293-signing-";
const FAKE_GIT_REFUSAL = "假 git（#293 验收）拒绝了命令行 -c";
const TARGET_MIN_TESTS = 8;

const originalPath = process.env["PATH"] ?? "";
const workDir = mkdtempSync(join(tmpdir(), WORK_PREFIX));
const fakeBin = join(workDir, "fakebin");
const callLog = join(workDir, "fake-git-calls.log");

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** 跳过防泄露替身找真 git 的绝对路径；找不到就直接报错，绝不转交给替身。 */
function findRealGit(pathValue: string): string {
  const found = resolveNonShimGitBinary("git", { PATH: pathValue });
  if (!isAbsolute(found)) {
    throw new Error(`PATH 上找不到真 git（跳过防泄露替身之后）：${found}`);
  }
  return found;
}

/** 假 git：参数里只要有 `-c` 就报错、退出码 1；否则原样转交真 git。每次调用都记一行。 */
function fakeGitSource(realGit: string, log: string): string {
  return [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> ${shellQuote(log)}`,
    'for arg in "$@"; do',
    '  if [ "$arg" = "-c" ]; then',
    `    printf '%s：git %s\\n' ${shellQuote(FAKE_GIT_REFUSAL)} "$*" >&2`,
    "    exit 1",
    "  fi",
    "done",
    `exec ${shellQuote(realGit)} "$@"`,
    "",
  ].join("\n");
}

interface TaskNode {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly mode: string;
  readonly result?: { readonly state?: string } | undefined;
  readonly tasks?: readonly TaskNode[];
}

/** 这一组里所有测试（含导进来的文件里嵌套的 describe）。 */
function collectTests(node: TaskNode): TaskNode[] {
  if (node.type === "test") return [node];
  return (node.tasks ?? []).flatMap(collectTests);
}

describe("#293 2 PATH 最前面放遇 -c 就拒的假 git，tools/release/signing/signing.terminal-env.e2e.test.ts 全过", async () => {
  beforeAll(async () => {
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(fakeBin, "git"), fakeGitSource(findRealGit(originalPath), callLog), { mode: 0o755 });
    await chmod(join(fakeBin, "git"), 0o755);
  });

  beforeEach(() => {
    vi.stubEnv("PATH", `${fakeBin}${delimiter}${originalPath}`);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (isAbsolute(workDir) && basename(workDir).startsWith(WORK_PREFIX) && dirname(workDir) === resolve(tmpdir())) {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  await import(TARGET_TEST);

  it("#293 2 上面导进来的测试全过（没有失败、没有跳过，至少 8 条），假 git 确实被用上了（PATH 最前面那个）", async ({ task }) => {
    const suite = task.suite;
    if (suite === undefined) throw new Error("找不到这一组测试");
    const imported = collectTests(suite).filter((t) => t.id !== task.id);
    expect(imported.filter((t) => t.result?.state !== "pass").map((t) => `${t.result?.state ?? t.mode} ${t.name}`)).toEqual([]);
    expect(imported.length).toBeGreaterThanOrEqual(TARGET_MIN_TESTS);

    expect(existsSync(callLog), "假 git 一次都没被调用").toBe(true);
    const calls = (await readFile(callLog, "utf8")).split("\n").filter((l) => l.length > 0);
    expect(calls.length, "假 git 一次都没被调用").toBeGreaterThan(0);
  });
});
