// #293 验收测试（集成项目）：第 1 条。
// PATH 最前面放一个假 git：参数里只要有 `-c` 就非 0 退出并报错，否则转交真 git（真 git 的绝对路径，
// 用 resolveNonShimGitBinary 跳过防泄露替身找出来）。用它跑 createPracticeFixture：
//   练习仓库建成；第一个提交的作者和提交者都是练习项目自己的合成身份（不是机器上 git 全局配置的身份）；
//   默认分支是 main；练习工作树照常建好。
// 只看建出来的结果（用真 git 读），不看 createPracticeFixture 怎么调 git；只核对假 git 确实被用上了。
// 安全：练习根目录用 mkdtemp 建；HOME、XDG_CONFIG_HOME 是测试运行器给的临时目录，先核对它们不在系统账号家目录下，
// 再往里写一份假的全局 git 身份；删目录只删 mkdtemp 返回、前缀核对过的路径。
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPracticeFixture } from "./fixture.ts";

const execFileAsync = promisify(execFile);

const WORK_PREFIX = "orca-293-practice-";
const PRACTICE_IDENTITY = { name: "Practice Bot", email: "practice@example.invalid" } as const;
const DECOY_GLOBAL_IDENTITY = { name: "Global Decoy 293", email: "global-decoy-293@example.invalid" } as const;
const FAKE_GIT_REFUSAL = "假 git（#293 验收）拒绝了命令行 -c";

const workDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of workDirs.splice(0)) {
    if (isAbsolute(dir) && basename(dir).startsWith(WORK_PREFIX) && dirname(dir) === resolve(tmpdir())) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** 解开符号链接后的绝对路径；路径还不存在时解开最近的已存在上级。 */
function realOf(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  while (!existsSync(current) && dirname(current) !== current) {
    tail.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...tail);
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  return candidate === ancestor || candidate.startsWith(ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`);
}

/** 跳过防泄露替身找真 git 的绝对路径；找不到就直接报错，绝不转交给替身。 */
function findRealGit(pathValue: string): string {
  const found = resolveNonShimGitBinary("git", { PATH: pathValue });
  if (!isAbsolute(found)) {
    throw new Error(`PATH 上找不到真 git（跳过防泄露替身之后）：${found}`);
  }
  return found;
}

/** 假 git：参数里只要有 `-c` 就记下、报错、退出码 1；否则原样转交真 git。每次调用都记一行。 */
function fakeGitSource(realGit: string, callLog: string): string {
  return [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> ${shellQuote(callLog)}`,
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

interface Workspace {
  readonly root: string;
  readonly practiceRoot: string;
  readonly realGit: string;
  readonly callLog: string;
}

async function createWorkspace(): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), WORK_PREFIX));
  workDirs.push(root);
  const originalPath = process.env["PATH"] ?? "";
  const realGit = findRealGit(originalPath);
  const fakeBin = join(root, "fakebin");
  const callLog = join(root, "fake-git-calls.log");
  await mkdir(fakeBin, { recursive: true });
  await writeFile(join(fakeBin, "git"), fakeGitSource(realGit, callLog), { mode: 0o755 });
  await chmod(join(fakeBin, "git"), 0o755);
  vi.stubEnv("PATH", `${fakeBin}${delimiter}${originalPath}`);
  return { root, practiceRoot: join(root, "practice-root"), realGit, callLog };
}

/** 在测试运行器给的临时 HOME、XDG_CONFIG_HOME 里放一份假的全局 git 身份（先核对它们不在系统账号家目录下）。 */
async function writeDecoyGlobalIdentity(): Promise<void> {
  const accountHome = realOf(userInfo().homedir);
  const content = `[user]\n\tname = ${DECOY_GLOBAL_IDENTITY.name}\n\temail = ${DECOY_GLOBAL_IDENTITY.email}\n`;
  const targets: string[] = [];
  for (const key of ["HOME", "XDG_CONFIG_HOME"] as const) {
    const dir = process.env[key] ?? "";
    if (!isAbsolute(dir) || isSameOrInside(realOf(dir), accountHome)) {
      throw new Error(`${key} 没指到测试运行器给的临时目录（${dir}），不写假的全局 git 身份`);
    }
    targets.push(key === "HOME" ? join(dir, ".gitconfig") : join(dir, "git", "config"));
  }
  for (const file of targets) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }
}

/** 用真 git（绝对路径，不经 PATH、不读全局和系统配置）读建出来的仓库。 */
async function readGit(ws: Workspace, cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(ws.realGit, ["-C", cwd, ...args], {
    timeout: 10_000,
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LC_ALL: "C" },
  });
  return stdout.trim();
}

interface WorktreeEntry {
  readonly path: string;
  readonly head: string;
}

function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  return porcelain.split(/\n\n+/u).flatMap((block) => {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    const head = lines.find((l) => l.startsWith("HEAD "))?.slice("HEAD ".length);
    return path === undefined || head === undefined ? [] : [{ path: realOf(path), head }];
  });
}

describe("#293 1 PATH 最前面放遇 -c 就拒的假 git，createPracticeFixture 照样建好练习项目", () => {
  it("#293 1 练习仓库建成、首个提交作者和提交者都是练习项目的合成身份（不是全局配置的身份）、默认分支 main、练习工作树建好", async () => {
    const ws = await createWorkspace();
    await writeDecoyGlobalIdentity();

    const created = await createPracticeFixture({ rootDir: ws.practiceRoot, runId: "acc293" }).then(
      (workspaces) => ({ ok: true as const, workspaces, error: "" }),
      (err: unknown) => ({ ok: false as const, workspaces: undefined, error: String(err) }),
    );
    expect({ ok: created.ok, error: created.error }).toEqual({ ok: true, error: "" });
    const fx = created.workspaces;
    if (fx === undefined) throw new Error("createPracticeFixture 没返回练习项目");

    // 假 git 确实被用上了（PATH 最前面那个），不是绕开 PATH 去找了别的 git。
    expect(existsSync(ws.callLog), "假 git 一次都没被调用").toBe(true);
    const calls = (await readFile(ws.callLog, "utf8")).split("\n").filter((l) => l.length > 0);
    expect(calls.length, "假 git 一次都没被调用").toBeGreaterThan(0);

    // 练习仓库建成。
    expect(realOf(await readGit(ws, fx.repoDir, ["rev-parse", "--show-toplevel"]))).toBe(realOf(fx.repoDir));
    const roots = (await readGit(ws, fx.repoDir, ["rev-list", "--max-parents=0", "HEAD"])).split("\n");
    expect(roots).toHaveLength(1);
    const firstCommit = roots[0] ?? "";

    // 第一个提交的作者、提交者都是练习项目自己的合成身份。
    const identity = (await readGit(ws, fx.repoDir, ["show", "-s", "--format=%an%n%ae%n%cn%n%ce", firstCommit])).split("\n");
    expect(identity).toEqual([
      PRACTICE_IDENTITY.name,
      PRACTICE_IDENTITY.email,
      PRACTICE_IDENTITY.name,
      PRACTICE_IDENTITY.email,
    ]);
    expect(identity).not.toContain(DECOY_GLOBAL_IDENTITY.name);
    expect(identity).not.toContain(DECOY_GLOBAL_IDENTITY.email);

    // 默认分支是 main，main 上就是这个提交。
    expect(await readGit(ws, fx.repoDir, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
    expect(await readGit(ws, fx.repoDir, ["rev-parse", "refs/heads/main"])).toBe(firstCommit);

    // 练习工作树照常建好：登记在练习仓库下，检出的是这个提交，文件都在。
    const worktrees = parseWorktreeList(await readGit(ws, fx.repoDir, ["worktree", "list", "--porcelain"]));
    expect(worktrees).toContainEqual({ path: realOf(fx.worktreeDir), head: firstCommit });
    expect(realOf(await readGit(ws, fx.worktreeDir, ["rev-parse", "--show-toplevel"]))).toBe(realOf(fx.worktreeDir));
    expect(existsSync(join(fx.worktreeDir, "package.json"))).toBe(true);
    expect(existsSync(join(fx.worktreeDir, "src", "calc.mjs"))).toBe(true);
  });
});
