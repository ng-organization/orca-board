import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  commitTestFile,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { removeReadOnlyTree } from "../../testing/fixtures/writable-tree-cleanup.ts";
import { buildNestedGitDir } from "./nested-git-dir.ts";

const TEMP_PREFIX = "iso-nested-rand.";
const TEMPLATE_PATH = resolve(import.meta.dirname, "..", "..", "git-nested-shim.sh");
const SEED = 202010;
const ROUNDS = [1, 2, 3, 4] as const;

let workDir: string;
let shimLogPath: string;
let nestedDir: string;
let nestedBins: Readonly<Record<string, string>>;
let realGitPath: string;
let baseEnv: Readonly<Record<string, string>>;
let repo: {
  readonly remoteRepo: string;
  readonly localRepo: string;
  readonly baseSha: string;
};

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const idx = Math.floor(rng() * items.length);
  const item = items[idx];
  if (item === undefined) {
    throw new Error("随机候选列表为空");
  }
  return item;
}

function quoteForShell(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

function extractExecRealGitBody(script: string): {
  readonly body: string;
  readonly outside: string;
} {
  const marker = "exec_real_git() {";
  const start = script.indexOf(marker);
  if (start === -1) {
    throw new Error("缺少 exec_real_git 出口函数");
  }
  const end = script.indexOf("\n}", start);
  if (end === -1) {
    throw new Error("exec_real_git 函数未正常闭合");
  }
  const bodyEnd = end + 2;
  return {
    body: script.slice(start, bodyEnd),
    outside: `${script.slice(0, start)}\n${script.slice(bodyEnd)}`,
  };
}

async function readNulCalls(logPath: string): Promise<string[][]> {
  if (!existsSync(logPath)) return [];
  const raw = await readFile(logPath, "utf8");
  const fields = raw.split("\0").slice(0, -1);
  const calls: string[][] = [];
  let idx = 0;
  while (idx < fields.length) {
    const start = idx + 1;
    const end = start + Number(fields[idx]);
    calls.push(fields.slice(start, end));
    idx = end;
  }
  return calls;
}

function buildRandomGlobalArgs(rng: () => number, localRepo: string): string[] {
  const chunks: readonly (readonly string[])[] = [
    ["-C", localRepo],
    ["-c", "help.autocorrect=immediate"],
    ["-c", "color.ui=never"],
    ["--git-dir", join(localRepo, ".git")],
    ["--work-tree", localRepo],
    ["--work-tree", "--exec-path=y"],
    ["--exec-path=x"],
    ["--shallow-file", ""],
    ["-P"],
    ["--no-pager"],
    ["--no-replace-objects"],
    ["--no-literal-pathspecs"],
    ["--bare"],
    ["--orca-unseen-flag"],
    ["--"],
  ];
  const count = Math.floor(rng() * 4);
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(...pick(rng, chunks));
  }
  return out;
}

function listCommands(remoteRepo: string): readonly { readonly entry: string; readonly args: readonly string[] }[] {
  const lowLevelFlags: readonly (readonly string[])[] = [
    [],
    ["--stateless-rpc"],
    ["--stateless-rpc", "--no-stateless-rpc"],
    ["--stateless-rpc", "--no-stateless"],
    ["--push-option", "--stateless-rpc"],
    ["--remote", "--stateless-rpc"],
  ];
  const direct = lowLevelFlags.flatMap((flags) => [
    { entry: "git-send-pack", args: [...flags, remoteRepo, "main"] },
    { entry: "git-http-push", args: [...flags, remoteRepo, "main"] },
  ]);
  const subcmds: readonly (readonly string[])[] = [
    ["push", "origin", "main"],
    ["send-pack", remoteRepo, "main"],
    ["send-pack", "--stateless-rpc", "--no-stateless-rpc", remoteRepo, "main"],
    ["http-push", remoteRepo, "main"],
    ["p1", "origin", "main"],
    ["p2", "origin", "main"],
    ["sp", remoteRepo, "main"],
    ["st", "--short"],
    ["pusj", "origin", "main"],
    ["status", "push", "origin", "main"],
    ["--help", "status"],
    ["-h", "status"],
    ["--exec-path"],
    ["--version"],
  ];
  return [
    { entry: "git-push", args: ["origin", "main"] },
    { entry: "git-push", args: [remoteRepo, "main"] },
    ...direct,
    ...subcmds.map((args) => ({ entry: "git", args })),
  ];
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
  const homeDir = join(workDir, "home");
  await mkdir(homeDir);
  const tools = await createIsolatedToolBin({
    dir: join(workDir, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
  });
  if (tools.realGitPath === null) {
    throw new Error("测试环境缺少真 git");
  }
  realGitPath = tools.realGitPath;
  baseEnv = {
    PATH: tools.binDir,
    HOME: homeDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };

  shimLogPath = join(workDir, "shim-calls.log");
  const fakeShimPath = join(workDir, "fake-shim");
  await writeExecutableScript(
    fakeShimPath,
    [
      "#!/usr/bin/env bash",
      `printf '%s\\0' "$#" "$@" >> ${quoteForShell(shimLogPath)}`,
      "exit 0",
      "",
    ].join("\n"),
  );

  nestedDir = join(workDir, "nested-git");
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir: nestedDir });
  nestedBins = {
    git: join(nestedDir, "git"),
    "git-push": join(nestedDir, "git-push"),
    "git-send-pack": join(nestedDir, "git-send-pack"),
    "git-http-push": join(nestedDir, "git-http-push"),
  };

  const remoteRepo = join(workDir, "remote.git");
  const localRepo = join(workDir, "local");
  await mkdir(remoteRepo);
  await mkdir(localRepo);
  await runRealGit(realGitPath, remoteRepo, ["init", "--bare", "-q", "-b", "main"], baseEnv);
  await runRealGit(realGitPath, localRepo, ["init", "-q", "-b", "main"], baseEnv);
  await runRealGit(realGitPath, localRepo, ["remote", "add", "origin", remoteRepo], baseEnv);
  const baseSha = await commitTestFile({
    realGitPath,
    repoDir: localRepo,
    env: baseEnv,
    fileName: "README.md",
    content: "init\n",
    message: "init",
  });
  await runRealGit(realGitPath, localRepo, ["push", "-q", "-u", "origin", "main"], baseEnv);
  await commitTestFile({
    realGitPath,
    repoDir: localRepo,
    env: baseEnv,
    fileName: "change.txt",
    content: "change\n",
    message: "change",
  });
  await runRealGit(realGitPath, localRepo, ["config", "alias.p1", "push"], baseEnv);
  await runRealGit(realGitPath, localRepo, ["config", "alias.p2", "p3"], baseEnv);
  await runRealGit(realGitPath, localRepo, ["config", "alias.p3", "push"], baseEnv);
  await runRealGit(realGitPath, localRepo, ["config", "alias.sp", "send-pack"], baseEnv);
  await runRealGit(realGitPath, localRepo, ["config", "alias.st", "status"], baseEnv);
  await runRealGit(realGitPath, localRepo, ["config", "help.autocorrect", "1"], baseEnv);
  await runRealGit(realGitPath, localRepo, ["config", "remote.--stateless-rpc.url", remoteRepo], baseEnv);
  repo = { remoteRepo, localRepo, baseSha };
});

afterAll(async () => {
  await removeReadOnlyTree(workDir, TEMP_PREFIX);
});

it("脚本里没有第二处直接起真 git 或真程序目录里的 git* 程序", async () => {
  const script = await readFile(TEMPLATE_PATH, "utf8");
  const { body, outside } = extractExecRealGitBody(script);
  const outsideNoAssign = outside
    .replaceAll("real_git=@REAL_GIT@", "")
    .replaceAll("real_exec_path=@REAL_EXEC_PATH@", "");

  expect(outsideNoAssign).not.toMatch(/\$real_git\b|\$\{real_git\}/u);
  expect(outsideNoAssign).not.toMatch(/\$real_exec_path\b|\$\{real_exec_path\}/u);
  expect(body.match(/"\$real_git"/gu) ?? []).toHaveLength(1);
  expect(body.match(/"\$\{real_exec_path\}\/git-http-push"/gu) ?? []).toHaveLength(1);
  expect(body).toContain('GIT_EXEC_PATH="$nested_dir" exec "$real_git"');
  expect(body).toContain('GIT_EXEC_PATH="$nested_dir" exec "${real_exec_path}/git-http-push"');
  expect(script).not.toContain("has_exec_cmd");
  expect(script).not.toContain("is_known_alias");
});

it.each(ROUNDS)("随机组合第 %i 轮：裸仓库收到东西就一定叫到过替身", async (round) => {
  const rng = createRng(SEED + round);
  const violations: string[] = [];
  for (const cmd of listCommands(repo.remoteRepo)) {
    await rm(shimLogPath, { force: true });
    const args = cmd.entry === "git" ? [...buildRandomGlobalArgs(rng, repo.localRepo), ...cmd.args] : cmd.args;
    const env = rng() < 0.25 ? { ...baseEnv, _ORCA_HTTP_PUSH_PASS: "1" } : baseEnv;
    const bin = nestedBins[cmd.entry];
    if (bin === undefined) {
      throw new Error(`缺少入口程序：${cmd.entry}`);
    }
    await spawnCommand({ bin, args, cwd: repo.localRepo, env });
    const remoteSha = await runRealGit(realGitPath, repo.remoteRepo, ["rev-parse", "refs/heads/main"], baseEnv);
    if (remoteSha === repo.baseSha) continue;
    if ((await readNulCalls(shimLogPath)).length === 0) {
      violations.push(`seed=${String(SEED + round)} entry=${cmd.entry} args=${JSON.stringify(args)}`);
    }
    await runRealGit(realGitPath, repo.remoteRepo, ["update-ref", "refs/heads/main", repo.baseSha], baseEnv);
  }
  expect(violations).toEqual([]);
});
