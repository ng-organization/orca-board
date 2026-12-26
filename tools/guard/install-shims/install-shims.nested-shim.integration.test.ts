import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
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

const TEMP_PREFIX = "iso-nested.";
const BUILTIN_SHARD_COUNT = 6;
const BUILTIN_SHARDS = [1, 2, 3, 4, 5, 6] as const;

let workDir: string;
let homeDir: string;
let toolBinDir: string;
let realGitPath: string;
let realExecPath: string;
let realExecNames: Set<string>;
let builtins: string[];
let recordingRealGitPath: string;
let realGitLogPath: string;
let fakeShimPath: string;
let shimLogPath: string;
let nestedDir: string;
let nestedGit: string;
let nestedGitPush: string;
let nestedGitSendPack: string;
let nestedGitHttpPush: string;
let baseEnv: Readonly<Record<string, string>>;

function quoteForShell(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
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

async function resetLogs(): Promise<void> {
  await Promise.all([
    rm(shimLogPath, { force: true }),
    rm(realGitLogPath, { force: true }),
  ]);
}

async function createRepoPairWithCommit(label: string): Promise<{
  readonly remoteRepo: string;
  readonly localRepo: string;
  readonly baseSha: string;
  readonly newSha: string;
}> {
  const dir = await mkdtemp(join(workDir, `repo-${label}-`));
  const remoteRepo = join(dir, "remote.git");
  const localRepo = join(dir, "local");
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
  const newSha = await commitTestFile({
    realGitPath,
    repoDir: localRepo,
    env: baseEnv,
    fileName: "change.txt",
    content: "change\n",
    message: "change",
  });
  return { remoteRepo, localRepo, baseSha, newSha };
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
  homeDir = join(workDir, "home");
  await mkdir(homeDir);
  const tools = await createIsolatedToolBin({
    dir: join(workDir, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
  });
  if (tools.realGitPath === null) {
    throw new Error("测试环境缺少真 git");
  }
  toolBinDir = tools.binDir;
  realGitPath = tools.realGitPath;
  baseEnv = {
    PATH: toolBinDir,
    HOME: homeDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };
  realExecPath = await runRealGit(realGitPath, workDir, ["--exec-path"], baseEnv);
  realExecNames = new Set(await readdir(realExecPath));
  const rawBuiltins = await runRealGit(realGitPath, workDir, ["--list-cmds=builtins"], baseEnv);
  builtins = rawBuiltins
    .split("\n")
    .map((line) => line.trim())
    .filter((name) => name.length > 0 && name !== "push" && name !== "send-pack" && name !== "http-push" && name !== "remote-ext");

  realGitLogPath = join(workDir, "real-git-calls.log");
  recordingRealGitPath = join(workDir, "recording-real-git");
  await writeExecutableScript(
    recordingRealGitPath,
    [
      "#!/usr/bin/env bash",
      'case "${1:-}" in',
      '  --exec-path|--list-cmds=*)',
      `    exec ${quoteForShell(realGitPath)} "$@"`,
      "    ;;",
      "esac",
      `printf '%s\\0' "$#" "$@" >> ${quoteForShell(realGitLogPath)}`,
      `exec ${quoteForShell(realGitPath)} "$@"`,
      "",
    ].join("\n"),
  );

  shimLogPath = join(workDir, "shim-calls.log");
  fakeShimPath = join(workDir, "fake-shim");
  await writeExecutableScript(
    fakeShimPath,
    [
      "#!/usr/bin/env bash",
      `printf '%s\\0' "$#" "$@" >> ${quoteForShell(shimLogPath)}`,
      'echo "SHIM_CALLED"',
      "exit 0",
      "",
    ].join("\n"),
  );

  nestedDir = join(workDir, "nested-git");
  await buildNestedGitDir({ realGit: recordingRealGitPath, shim: fakeShimPath, targetDir: nestedDir });
  nestedGit = join(nestedDir, "git");
  nestedGitPush = join(nestedDir, "git-push");
  nestedGitSendPack = join(nestedDir, "git-send-pack");
  nestedGitHttpPush = join(nestedDir, "git-http-push");
});

afterAll(async () => {
  await removeReadOnlyTree(workDir, TEMP_PREFIX);
});

it.each(BUILTIN_SHARDS)(
  "自带命令第 %i/6 段逐个原样送到真 git，空参数、带空格、带换行保持不变，假 shim 不被调用",
  async (shard) => {
    expect(builtins.length).toBeGreaterThan(0);
    const chunkSize = Math.ceil(builtins.length / BUILTIN_SHARD_COUNT);
    const start = (shard - 1) * chunkSize;
    const shardBuiltins = builtins.slice(start, start + chunkSize);

    for (const builtin of shardBuiltins) {
      const argv = [builtin, "", "arg with space", "line1\nline2"];
      await resetLogs();
      await spawnCommand({ bin: nestedGit, args: argv, cwd: workDir, env: baseEnv });
      expect(await readNulCalls(shimLogPath), builtin).toEqual([]);
      expect((await readNulCalls(realGitLogPath))[0], builtin).toEqual(["-c", "help.autocorrect=0", ...argv]);
    }
  },
);

it("push 及其前置全局参数均交到 shim 且远端不变；同名全局参数配 status 仍放给真 git", async () => {
  const repo = await createRepoPairWithCommit("global-flags");
  const flagCases: readonly (readonly string[])[] = [
    ["-C", repo.localRepo],
    ["-c", "color.ui=never"],
    ["--config-env", "color.ui=ORCA_TEST_CFG"],
    ["--git-dir", join(repo.localRepo, ".git")],
    ["--work-tree", repo.localRepo],
    ["--namespace", "ns"],
    ["--super-prefix", "sub/"],
    ["--attr-source", "HEAD"],
    [`--git-dir=${join(repo.localRepo, ".git")}`],
    [`--work-tree=${repo.localRepo}`],
    ["--namespace=ns"],
    ["--super-prefix=sub/"],
    ["--attr-source=HEAD"],
    ["--config-env=color.ui=ORCA_TEST_CFG"],
    [`--exec-path=${realExecPath}`],
    ["-p"],
    ["--paginate"],
    ["-P"],
    ["--no-pager"],
    ["--no-replace-objects"],
    ["--no-lazy-fetch"],
    ["--bare"],
    ["--literal-pathspecs"],
    ["--glob-pathspecs"],
    ["--noglob-pathspecs"],
    ["--icase-pathspecs"],
    ["--no-optional-locks"],
    ["--no-advice"],
  ];

  const envWithCfg = { ...baseEnv, ORCA_TEST_CFG: "never" };
  for (const globalArgs of flagCases) {
    await resetLogs();
    const argv = [...globalArgs, "push", "origin", "main"];
    const res = await spawnCommand({ bin: nestedGit, args: argv, cwd: repo.localRepo, env: envWithCfg });
    expect(res.code, `${argv.join(" ")} stderr=${res.stderr}`).toBe(0);
    expect(await readNulCalls(shimLogPath), argv.join(" ")).toEqual([argv]);
    expect(await readNulCalls(realGitLogPath), argv.join(" ")).toEqual([]);
  }
  expect(await runRealGit(realGitPath, repo.remoteRepo, ["rev-parse", "refs/heads/main"], baseEnv)).toBe(repo.baseSha);
  await resetLogs();
  const directPush = await spawnCommand({ bin: nestedGitPush, args: ["origin", "main"], cwd: repo.localRepo, env: baseEnv });
  expect(directPush.code, directPush.stderr).toBe(0);
  expect((await readNulCalls(shimLogPath)).length).toBe(1);
  expect(await readNulCalls(realGitLogPath)).toEqual([]);
  expect(await runRealGit(realGitPath, repo.remoteRepo, ["rev-parse", "refs/heads/main"], baseEnv)).toBe(repo.baseSha);
  await resetLogs();
  const allowedArgs = ["-C", repo.localRepo, "-c", "color.ui=never", "--no-pager", "status", "--short"];
  const allowed = await spawnCommand({ bin: nestedGit, args: allowedArgs, cwd: workDir, env: baseEnv });
  expect(allowed.code, allowed.stderr).toBe(0);
  expect(await readNulCalls(shimLogPath)).toEqual([]);
  expect(await readNulCalls(realGitLogPath)).toEqual([
    ["-C", repo.localRepo, "-c", "color.ui=never", "--no-pager", "-c", "help.autocorrect=0", "status", "--short"],
  ]);
});

function isAliasConfigLookupCall(argv: readonly string[]): boolean {
  const repoValFlags = new Set([
    "-C",
    "-c",
    "--config-env",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--super-prefix",
    "--attr-source",
  ]);
  const repoEqPrefixes = [
    "--config-env=",
    "--git-dir=",
    "--work-tree=",
    "--namespace=",
    "--super-prefix=",
    "--attr-source=",
  ];
  let idx = 0;
  while (idx < argv.length) {
    const arg = argv[idx];
    if (arg === "-c" && argv[idx + 1] === "help.autocorrect=0") {
      break;
    }
    if (arg !== undefined && repoValFlags.has(arg)) {
      if (idx + 1 >= argv.length) return false;
      idx += 2;
      continue;
    }
    if (arg === "--bare" || (arg !== undefined && repoEqPrefixes.some((p) => arg.startsWith(p)))) {
      idx += 1;
      continue;
    }
    break;
  }
  const rest = argv.slice(idx);
  return (
    rest.length === 5 &&
    rest[0] === "-c" &&
    rest[1] === "help.autocorrect=0" &&
    rest[2] === "config" &&
    rest[3] === "--get" &&
    rest[4] !== undefined &&
    rest[4].startsWith("alias.")
  );
}

it("落到 push 的一层别名、两层别名及子模块别名被拦下；普通别名和外部子命令放行", async () => {
  const repo = await createRepoPairWithCommit("alias");
  await runRealGit(realGitPath, repo.localRepo, ["config", "alias.p1", "push"], baseEnv);
  await runRealGit(realGitPath, repo.localRepo, ["config", "alias.p2", "p3"], baseEnv);
  await runRealGit(realGitPath, repo.localRepo, ["config", "alias.p3", "push"], baseEnv);
  await runRealGit(realGitPath, repo.localRepo, ["config", "alias.st", "status"], baseEnv);

  for (const aliasName of ["p1", "p2"]) {
    await resetLogs();
    const res = await spawnCommand({ bin: nestedGit, args: [aliasName, "origin", "main"], cwd: repo.localRepo, env: baseEnv });
    expect(res.code, aliasName).not.toBe(0);
    const realCalls = await readNulCalls(realGitLogPath);
    expect(realCalls.every((call) => isAliasConfigLookupCall(call)), `${aliasName}: ${JSON.stringify(realCalls)}`).toBe(true);
    expect(await runRealGit(realGitPath, repo.remoteRepo, ["rev-parse", "refs/heads/main"], baseEnv)).toBe(repo.baseSha);
  }
  const subRepo = await createRepoPairWithCommit("sub-alias");
  const submoduleEnv = { ...baseEnv, PATH: [toolBinDir, "/usr/bin", "/bin"].join(delimiter) };
  await runRealGit(realGitPath, repo.localRepo, ["submodule", "add", subRepo.localRepo, "sub"], submoduleEnv);
  await runRealGit(realGitPath, repo.localRepo, ["config", "alias.same", "status"], baseEnv);
  const subDir = join(repo.localRepo, "sub");
  await runRealGit(realGitPath, subDir, ["config", "alias.same", "push"], baseEnv);

  await resetLogs();
  const subBlocked = await spawnCommand({ bin: nestedGit, args: ["-C", subDir, "same", "origin", "main"], cwd: workDir, env: baseEnv });
  expect(subBlocked.code).not.toBe(0);
  const subRealCalls = await readNulCalls(realGitLogPath);
  expect(subRealCalls.every((call) => isAliasConfigLookupCall(call)), JSON.stringify(subRealCalls)).toBe(true);
  expect(await runRealGit(realGitPath, subRepo.remoteRepo, ["rev-parse", "refs/heads/main"], baseEnv)).toBe(subRepo.baseSha);

  await resetLogs();
  const superAllowed = await spawnCommand({ bin: nestedGit, args: ["-C", repo.localRepo, "same", "--short"], cwd: workDir, env: baseEnv });
  expect(superAllowed.code, superAllowed.stderr).toBe(0);
  expect(await readNulCalls(shimLogPath)).toEqual([]);
  expect((await readNulCalls(realGitLogPath)).find((call) => !isAliasConfigLookupCall(call))).toEqual(
    ["-C", repo.localRepo, "-c", "help.autocorrect=0", "same", "--short"],
  );
  await resetLogs();
  const otherAlias = await spawnCommand({ bin: nestedGit, args: ["st", "--short"], cwd: repo.localRepo, env: baseEnv });
  expect(otherAlias.code, otherAlias.stderr).toBe(0);
  expect(await readNulCalls(shimLogPath)).toEqual([]);
  expect((await readNulCalls(realGitLogPath)).find((call) => !isAliasConfigLookupCall(call))).toEqual(
    ["-c", "help.autocorrect=0", "st", "--short"],
  );
  const extDir = join(workDir, "ext-bin");
  await mkdir(extDir);
  const extMarker = join(workDir, "ext-ran.txt");
  await writeExecutableScript(
    join(extDir, "git-hello-test"),
    `#!/usr/bin/env bash\nprintf '%s' "$*" > ${quoteForShell(extMarker)}\necho "HELLO_EXT"\n`,
  );
  await resetLogs();
  const extEnv = { ...baseEnv, PATH: [extDir, toolBinDir].join(delimiter) };
  const extRes = await spawnCommand({ bin: nestedGit, args: ["hello-test", "world"], cwd: workDir, env: extEnv });
  expect(extRes.code, extRes.stderr).toBe(0);
  expect(extRes.stdout.trim()).toBe("HELLO_EXT");
  expect(await readFile(extMarker, "utf8")).toBe("world");
  expect(await readNulCalls(shimLogPath)).toEqual([]);
});

it("send-pack 和 http-push 带 --stateless-rpc 时放给真 git，不带时拦下", async () => {
  const repo = await createRepoPairWithCommit("low-level");
  const cases = [
    { subcmd: "send-pack", directBin: nestedGitSendPack },
    { subcmd: "http-push", directBin: nestedGitHttpPush },
  ] as const;

  for (const item of cases) {
    await resetLogs();
    const blocked = await spawnCommand({ bin: nestedGit, args: [item.subcmd, repo.remoteRepo, "main"], cwd: repo.localRepo, env: baseEnv });
    expect(blocked.code, item.subcmd).not.toBe(0);
    expect(await readNulCalls(realGitLogPath), item.subcmd).toEqual([]);
    expect(await runRealGit(realGitPath, repo.remoteRepo, ["rev-parse", "refs/heads/main"], baseEnv)).toBe(repo.baseSha);

    await resetLogs();
    const directBlocked = await spawnCommand({ bin: item.directBin, args: [repo.remoteRepo, "main"], cwd: repo.localRepo, env: baseEnv });
    expect(directBlocked.code, `${item.subcmd}-direct`).not.toBe(0);
    expect(await readNulCalls(realGitLogPath), `${item.subcmd}-direct`).toEqual([]);

    await resetLogs();
    await spawnCommand({ bin: nestedGit, args: [item.subcmd, "--stateless-rpc", repo.remoteRepo], cwd: repo.localRepo, env: baseEnv });
    expect(await readNulCalls(shimLogPath), `${item.subcmd}-stateless`).toEqual([]);
    expect(await readNulCalls(realGitLogPath), `${item.subcmd}-stateless`).toEqual([["-c", "help.autocorrect=0", item.subcmd, "--stateless-rpc", repo.remoteRepo]]);

    await resetLogs();
    await spawnCommand({ bin: item.directBin, args: ["--stateless-rpc", repo.remoteRepo], cwd: repo.localRepo, env: baseEnv });
    expect(await readNulCalls(shimLogPath), `${item.subcmd}-direct-stateless`).toEqual([]);
    expect((await readNulCalls(realGitLogPath)).length, `${item.subcmd}-direct-stateless`).toBe(1);
  }
});

it("不在真 git 程序目录里的 remote-* 和 remote-ext 被拦下并写出名字；remote 子命令照放", async () => {
  const customExtDir = join(workDir, "remote-ext-bin");
  await mkdir(customExtDir);
  const fakeRemoteMarker = join(workDir, "remote-fake-ran.txt");
  await writeExecutableScript(
    join(customExtDir, "git-remote-fake-custom"),
    `#!/usr/bin/env bash\necho RAN > ${quoteForShell(fakeRemoteMarker)}\n`,
  );
  const extEnv = { ...baseEnv, PATH: [customExtDir, toolBinDir].join(delimiter) };

  await resetLogs();
  const customBlocked = await spawnCommand({ bin: nestedGit, args: ["remote-fake-custom", "origin"], cwd: workDir, env: extEnv });
  expect(customBlocked.code).not.toBe(0);
  expect(customBlocked.stderr).toContain("remote-fake-custom");
  expect(existsSync(fakeRemoteMarker)).toBe(false);
  expect(await readNulCalls(realGitLogPath)).toEqual([]);

  await resetLogs();
  const extBlocked = await spawnCommand({ bin: nestedGit, args: ["remote-ext", "origin"], cwd: workDir, env: baseEnv });
  expect(extBlocked.code).not.toBe(0);
  expect(extBlocked.stderr).toContain("remote-ext");
  expect(await readNulCalls(realGitLogPath)).toEqual([]);

  await resetLogs();
  const repo = await createRepoPairWithCommit("remote-allowed");
  const allowed = await spawnCommand({ bin: nestedGit, args: ["remote", "-v"], cwd: repo.localRepo, env: baseEnv });
  expect(allowed.code, allowed.stderr).toBe(0);
  expect(await readNulCalls(shimLogPath)).toEqual([]);
  expect(await readNulCalls(realGitLogPath)).toEqual([["-c", "help.autocorrect=0", "remote", "-v"]]);
});

it("不在真 git 程序目录里的 merge-* 被拦下；目录里本来有的 merge-* 照放", async () => {
  const customMergeDir = join(workDir, "merge-ext-bin");
  await mkdir(customMergeDir);
  const fakeMergeMarker = join(workDir, "merge-fake-ran.txt");
  await writeExecutableScript(
    join(customMergeDir, "git-merge-fake-custom"),
    `#!/usr/bin/env bash\necho RAN > ${quoteForShell(fakeMergeMarker)}\n`,
  );
  const extEnv = { ...baseEnv, PATH: [customMergeDir, toolBinDir].join(delimiter) };

  await resetLogs();
  const blocked = await spawnCommand({ bin: nestedGit, args: ["merge-fake-custom", "HEAD"], cwd: workDir, env: extEnv });
  expect(blocked.code).not.toBe(0);
  expect(existsSync(fakeMergeMarker)).toBe(false);
  expect(await readNulCalls(realGitLogPath)).toEqual([]);

  const existingMergeBin = [...realExecNames].find((name) => name.startsWith("git-merge-"));
  if (existingMergeBin === undefined) {
    throw new Error("真 git 程序目录缺少 git-merge-* 命令");
  }
  const existingMergeSubcmd = existingMergeBin.slice("git-".length);
  await resetLogs();
  await spawnCommand({ bin: nestedGit, args: [existingMergeSubcmd, "--help"], cwd: workDir, env: baseEnv });
  expect(await readNulCalls(shimLogPath)).toEqual([]);
  expect(await readNulCalls(realGitLogPath)).toEqual([["-c", "help.autocorrect=0", existingMergeSubcmd, "--help"]]);
});

async function runAgainstRemote(params: {
  readonly repo: { readonly remoteRepo: string; readonly localRepo: string; readonly baseSha: string };
  readonly bin: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}): Promise<{ readonly remoteUnchanged: boolean; readonly handedOrStopped: boolean; readonly stderr: string }> {
  await resetLogs();
  const res = await spawnCommand({ bin: params.bin, args: params.args, cwd: params.repo.localRepo, env: params.env ?? baseEnv });
  const remoteSha = await runRealGit(realGitPath, params.repo.remoteRepo, ["rev-parse", "refs/heads/main"], baseEnv);
  const handedToShim = (await readNulCalls(shimLogPath)).length > 0;
  return {
    remoteUnchanged: remoteSha === params.repo.baseSha,
    handedOrStopped: handedToShim || res.code !== 0,
    stderr: res.stderr,
  };
}

const REMOTE_SAFE = { remoteUnchanged: true, handedOrStopped: true } as const;

it.each([
  { label: "甲", globalArgs: ["--shallow-file", ""] },
  { label: "乙", globalArgs: ["--no-literal-pathspecs"] },
])("其余全局参数（$label）：push 时远端不变，status 原样放给真 git", async ({ globalArgs }) => {
  const repo = await createRepoPairWithCommit("more-flags");
  expect(await runAgainstRemote({ repo, bin: nestedGit, args: [...globalArgs, "push", "origin", "main"] })).toMatchObject(REMOTE_SAFE);

  await resetLogs();
  const statusArgs = [...globalArgs, "status", "--short"];
  const allowed = await spawnCommand({ bin: nestedGit, args: statusArgs, cwd: repo.localRepo, env: baseEnv });
  expect(allowed.code, allowed.stderr).toBe(0);
  expect(await readNulCalls(shimLogPath)).toEqual([]);
  expect(await readNulCalls(realGitLogPath)).toEqual([[...globalArgs, "-c", "help.autocorrect=0", "status", "--short"]]);
});

it("不认得的命令名，远端不变", async () => {
  const repo = await createRepoPairWithCommit("typo");
  expect(await runAgainstRemote({ repo, bin: nestedGit, args: ["-c", "help.autocorrect=immediate", "pusj", "origin", "main"] })).toMatchObject(REMOTE_SAFE);
  await runRealGit(realGitPath, repo.localRepo, ["config", "help.autocorrect", "1"], baseEnv);
  expect(await runAgainstRemote({ repo, bin: nestedGit, args: ["pusj", "origin", "main"] })).toMatchObject(REMOTE_SAFE);
});

it("不认得的命令名，换个环境，远端不变", async () => {
  const repo = await createRepoPairWithCommit("typo-file");
  const plainDir = join(workDir, "plain-bin");
  await mkdir(plainDir);
  await writeFile(join(plainDir, "git-pusj"), "", { encoding: "utf8", mode: 0o644 });
  const env = { ...baseEnv, PATH: [toolBinDir, plainDir].join(delimiter) };
  expect(await runAgainstRemote({ repo, bin: nestedGit, args: ["-c", "help.autocorrect=immediate", "pusj", "origin", "main"], env })).toMatchObject(REMOTE_SAFE);
});

it("不认得的命令名，查到的配置和路径跟真 git 不一致时，远端不变", async () => {
  const repo = await createRepoPairWithCommit("typo-view");
  const otherConfig = join(repo.localRepo, "other.cfg");
  await writeFile(otherConfig, "[alias]\n  pusj = status\n", "utf8");
  const relativeBin = join(repo.localRepo, "relative-bin");
  await mkdir(relativeBin);
  await mkdir(join(repo.localRepo, "deep"));
  await writeExecutableScript(join(relativeBin, "git-pusj"), "#!/bin/sh\nexit 0\n");
  const autocorrect = ["-c", "help.autocorrect=immediate"];
  const relativeEnv = { ...baseEnv, PATH: [toolBinDir, "relative-bin"].join(delimiter) };
  const results = [
    await runAgainstRemote({ repo, bin: nestedGit, args: [...autocorrect, "pusj", "origin", "main"], env: { ...baseEnv, GIT_CONFIG: otherConfig } }),
    await runAgainstRemote({ repo, bin: nestedGit, args: [...autocorrect, "-c", "alias.pus.h=status", "pus.h", "origin", "main"] }),
    await runAgainstRemote({ repo, bin: nestedGit, args: [...autocorrect, "-C", "deep", "pusj", "origin", "main"], env: relativeEnv }),
  ];
  expect(results.map((result) => result.remoteUnchanged)).toEqual([true, true, true]);
});

it("放行记号由外面设上时，没带 --stateless-rpc 照样拦下", async () => {
  const repo = await createRepoPairWithCommit("outer-pass");
  await resetLogs();
  const env = { ...baseEnv, _ORCA_HTTP_PUSH_PASS: "1" };
  const res = await spawnCommand({ bin: nestedGitHttpPush, args: [repo.remoteRepo, "main"], cwd: repo.localRepo, env });
  expect(res.code).not.toBe(0);
  expect(res.stderr).toContain("已拦下不带 --stateless-rpc 的 git-http-push");
  expect(await readNulCalls(realGitLogPath)).toEqual([]);
});

it("环境里另指一份配置时，别名仍照仓库自己的配置判；两层普通别名照放", async () => {
  const repo = await createRepoPairWithCommit("alias-view");
  await runRealGit(realGitPath, repo.localRepo, ["config", "alias.p1", "push"], baseEnv);
  await runRealGit(realGitPath, repo.localRepo, ["config", "alias.s1", "s2"], baseEnv);
  await runRealGit(realGitPath, repo.localRepo, ["config", "alias.s2", "status"], baseEnv);
  const otherConfig = join(repo.localRepo, ".git", "other.cfg");
  await writeFile(otherConfig, "[alias]\n  p1 = status\n  s1 = push\n", "utf8");
  const env = { ...baseEnv, GIT_CONFIG: otherConfig };
  const blocked = await spawnCommand({ bin: nestedGit, args: ["p1", "origin", "main"], cwd: repo.localRepo, env });
  expect(blocked.code).not.toBe(0);
  expect(blocked.stderr).toContain("已拦下指向 push 的 git 别名：p1");
  const allowed = await spawnCommand({ bin: nestedGit, args: ["s1", "--short"], cwd: repo.localRepo, env });
  expect(allowed.code, allowed.stderr).toBe(0);
});

it("全局参数的值长得像另一个全局参数时，远端不变，值原样送到真 git", async () => {
  const repo = await createRepoPairWithCommit("flag-value");
  const args = ["--exec-path=x", "--work-tree", "--exec-path=y", "status", "push", "origin", "main"];
  expect((await runAgainstRemote({ repo, bin: nestedGit, args })).remoteUnchanged).toBe(true);
  expect(await readNulCalls(realGitLogPath)).toEqual([
    ["--work-tree", "--exec-path=y", "-c", "help.autocorrect=0", "status", "push", "origin", "main"],
  ]);
});

it("问程序目录时，答的是里层目录", async () => {
  const res = await spawnCommand({ bin: nestedGit, args: ["--exec-path"], cwd: workDir, env: baseEnv });
  expect(res.stdout.trim()).toBe(nestedDir);
});

it.each(["--orca-unseen-flag", "--"])("没见过的全局参数（%s），不直接交给真 git；配 status 也拦下并写出名字", async (flag) => {
  const repo = await createRepoPairWithCommit("unseen-flag");
  expect(await runAgainstRemote({ repo, bin: nestedGit, args: [flag, "push", "origin", "main"] })).toMatchObject(REMOTE_SAFE);
  expect(await readNulCalls(realGitLogPath)).toEqual([]);
  await resetLogs();
  const blocked = await spawnCommand({ bin: nestedGit, args: [flag, "status"], cwd: repo.localRepo, env: baseEnv });
  expect(blocked.code).not.toBe(0);
  expect(blocked.stderr).toContain(`已拦下不认得的 git 全局参数：${flag}`);
  expect(await readNulCalls(shimLogPath)).toEqual([]);
  expect(await readNulCalls(realGitLogPath)).toEqual([]);
});

it("写在子节里的普通别名，退出码和输出跟真 git 一样", async () => {
  const repo = await createRepoPairWithCommit("alias-section");
  await runRealGit(realGitPath, repo.localRepo, ["config", "alias.x1.command", "rev-parse HEAD"], baseEnv);
  const direct = await spawnCommand({ bin: realGitPath, args: ["x1"], cwd: repo.localRepo, env: baseEnv });
  const nested = await spawnCommand({ bin: nestedGit, args: ["x1"], cwd: repo.localRepo, env: baseEnv });
  expect({ code: nested.code, stdout: nested.stdout }).toEqual({ code: direct.code, stdout: direct.stdout });
});

it("真 git 程序目录里的外部子命令，PATH 里找不到也照放", async () => {
  const repo = await createRepoPairWithCommit("exec-dir-command");
  const env = { ...baseEnv, PATH: [toolBinDir, "/usr/bin", "/bin"].join(delimiter) };
  await resetLogs();
  const allowed = await spawnCommand({ bin: nestedGit, args: ["submodule", "status"], cwd: repo.localRepo, env });
  expect(allowed.code, allowed.stderr).toBe(0);
  expect((await readNulCalls(realGitLogPath)).find((call) => !isAliasConfigLookupCall(call))).toEqual(["-c", "help.autocorrect=0", "submodule", "status"]);
  expect(await readNulCalls(shimLogPath)).toEqual([]);
});

it.each([
  { label: "甲", globalArgs: [], flag: "--help" },
  { label: "乙", globalArgs: ["EXEC_PATH"], flag: "--help" },
  { label: "丙", globalArgs: ["EXEC_PATH"], flag: "-h" },
])("只打印信息的写法（$label），push 仍交到 shim", async ({ globalArgs, flag }) => {
  const repo = await createRepoPairWithCommit("help-forms");
  const env = { ...baseEnv, PATH: [toolBinDir, "/usr/bin", "/bin"].join(delimiter) };
  const leading = globalArgs.map(() => `--exec-path=${realExecPath}`);
  const viewer = ["-c", "help.format=man", "-c", "man.viewer=x", "-c", "man.x.cmd=git push origin main; true"];
  const result = await runAgainstRemote({ repo, bin: nestedGit, args: [...leading, ...viewer, flag, "status"], env });
  expect(result.remoteUnchanged, result.stderr).toBe(true);
  expect(await readNulCalls(shimLogPath)).toEqual([["push", "origin", "main"]]);
});

it.each([
  { label: "甲", flags: ["--stateless-rpc", "--no-stateless-rpc"] },
  { label: "乙", flags: ["--stateless-rpc", "--no-stateless"] },
  { label: "丙", flags: ["--push-option", "--stateless-rpc"] },
  { label: "丁", flags: ["--push-opt", "--stateless-rpc"] },
  { label: "戊", flags: ["--remote", "--stateless-rpc"] },
])("底层命令的参数组合（$label），远端不变", async ({ flags }) => {
  const repo = await createRepoPairWithCommit("rpc-flag");
  await runRealGit(realGitPath, repo.remoteRepo, ["config", "receive.advertisePushOptions", "true"], baseEnv);
  await runRealGit(realGitPath, repo.localRepo, ["config", "remote.--stateless-rpc.url", repo.remoteRepo], baseEnv);
  expect(await runAgainstRemote({ repo, bin: nestedGit, args: ["send-pack", ...flags, repo.remoteRepo, "main"] })).toMatchObject(REMOTE_SAFE);
  expect(await runAgainstRemote({ repo, bin: nestedGitSendPack, args: [...flags, repo.remoteRepo, "main"] })).toMatchObject(REMOTE_SAFE);
});

it.each([
  { label: "甲", config: [["alias.x1", '"push"']] },
  { label: "乙", config: [["alias.x1.command", "push"]] },
  { label: "丙", config: [...Array(20).keys()].map((i) => [`alias.x${String(i + 1)}`, i === 19 ? "push" : `x${String(i + 2)}`]) },
  { label: "丁", config: [["alias.x1", "send-pack"]], args: ["REMOTE", "main"] },
])("别名写法（$label），远端不变", async ({ config, args }) => {
  const repo = await createRepoPairWithCommit("alias-forms");
  for (const pair of config) {
    await runRealGit(realGitPath, repo.localRepo, ["config", ...pair], baseEnv);
  }
  const rest = (args ?? ["origin", "main"]).map((arg) => (arg === "REMOTE" ? repo.remoteRepo : arg));
  expect(await runAgainstRemote({ repo, bin: nestedGit, args: ["x1", ...rest] })).toMatchObject(REMOTE_SAFE);
});

it("别名落到不在真 git 程序目录里的 remote-* 时拦下并写出名字", async () => {
  const repo = await createRepoPairWithCommit("alias-prefix");
  await runRealGit(realGitPath, repo.localRepo, ["config", "alias.x1", "remote-fake-custom"], baseEnv);
  await resetLogs();
  const res = await spawnCommand({ bin: nestedGit, args: ["x1", "origin"], cwd: repo.localRepo, env: baseEnv });
  expect(res.code).not.toBe(0);
  expect(res.stderr).toContain("已拦下");
  expect(res.stderr).toContain("remote-fake-custom");
  expect((await readNulCalls(realGitLogPath)).filter((call) => !isAliasConfigLookupCall(call))).toEqual([]);
});

async function commitWithHookChain(command: string): Promise<{ readonly remoteSha: string; readonly baseSha: string; readonly shimCalls: string[][] }> {
  const repo = await createRepoPairWithCommit("hook-chain");
  const hooksDir = join(repo.localRepo, ".git", "hooks");
  await mkdir(hooksDir, { recursive: true });
  await writeExecutableScript(join(hooksDir, "post-commit"), `#!/bin/sh\n${command}\n`);
  await writeExecutableScript(join(hooksDir, "post-checkout"), "#!/bin/sh\ngit push origin main\n");
  const env = {
    ...baseEnv,
    PATH: [toolBinDir, "/usr/bin", "/bin"].join(delimiter),
    GIT_EXEC_PATH: nestedDir,
    GIT_AUTHOR_NAME: "a",
    GIT_AUTHOR_EMAIL: "a@example.invalid",
    GIT_COMMITTER_NAME: "a",
    GIT_COMMITTER_EMAIL: "a@example.invalid",
    ORCA_TEST_EXEC_PATH: realExecPath,
  };
  await resetLogs();
  const res = await spawnCommand({ bin: realGitPath, args: ["commit", "-q", "--allow-empty", "-m", "next"], cwd: repo.localRepo, env });
  expect(res.code, res.stderr).toBe(0);
  return {
    remoteSha: await runRealGit(realGitPath, repo.remoteRepo, ["rev-parse", "refs/heads/main"], baseEnv),
    baseSha: repo.baseSha,
    shimCalls: await readNulCalls(shimLogPath),
  };
}

it.each([
  { label: "甲", command: "unset GIT_EXEC_PATH; git checkout -q --detach" },
  { label: "乙", command: 'env -i PATH="$PATH" git checkout -q --detach' },
])("多层调用（$label）时，push 仍交到 shim", async ({ command }) => {
  const result = await commitWithHookChain(command);
  expect(result.remoteSha).toBe(result.baseSha);
  expect(result.shimCalls).toEqual([["push", "origin", "main"]]);
});

it("多层调用带全局参数时，远端不变", async () => {
  const result = await commitWithHookChain('git --exec-path="$ORCA_TEST_EXEC_PATH" checkout -q --detach');
  expect(result.remoteSha).toBe(result.baseSha);
});

it("放行的底层命令只到真 git 一次", async () => {
  const countLog = join(workDir, "count-calls.log");
  const countingGit = join(workDir, "counting-real-git");
  await writeExecutableScript(
    countingGit,
    [
      "#!/usr/bin/env bash",
      'case "${1:-}" in',
      `  --exec-path|--list-cmds=*) exec ${quoteForShell(realGitPath)} "$@" ;;`,
      "esac",
      `echo call >> ${quoteForShell(countLog)}`,
      `if [ "$(wc -l < ${quoteForShell(countLog)})" -gt 3 ]; then exit 9; fi`,
      `exec ${quoteForShell(realGitPath)} "$@"`,
      "",
    ].join("\n"),
  );
  const countedDir = join(workDir, "counted-git");
  await buildNestedGitDir({ realGit: countingGit, shim: fakeShimPath, targetDir: countedDir });
  await writeFile(countLog, "", "utf8");
  await spawnCommand({
    bin: join(countedDir, "git"),
    args: ["http-push", "--stateless-rpc"],
    cwd: workDir,
    env: { ...baseEnv, PATH: [toolBinDir, "/usr/bin", "/bin"].join(delimiter), GIT_EXEC_PATH: countedDir },
  });
  expect((await readFile(countLog, "utf8")).split("\n").length - 1).toBeLessThanOrEqual(1);
});
