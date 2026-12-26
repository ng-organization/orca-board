import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  GIT_ALLOWED_SUBCOMMANDS,
  GIT_REMOTE_WRITE_SUBCOMMANDS,
  parseGitAliasLookupOutput,
  resolveGitCommand,
  sanitizeGitEnv,
  type GitAliasLookupFn,
  type GitCommandDecision,
} from "../index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
const SHIM_SCRIPT_PATH = join(REPO_ROOT, "tools", "git-push-shim.sh");
const SYSTEM_TOOL_NAMES = ["bash", "cat", "dirname", "env", "readlink", "sh"] as const;
const GIT_SHIM_MARKERS = [
  "check-git-push.ts",
  "check-git-push.mjs",
  "git-push-shim.sh",
  "ORCA_BOARD_GIT_DEPTH",
  "tools/install-shims.ts",
] as const;

const SAFE_UNLISTED_BUILTIN_CANDIDATES = [
  "hook",
  "merge-recursive",
  "merge-subtree",
  "get-tar-commit-id",
] as const;

const SAFE_UNLISTED_EXEC_PATH_CANDIDATES = [
  "merge-octopus",
  "merge-resolve",
  "merge-one-file",
] as const;

const FAKE_PRIVATE_CONFIG_TOML = [
  "[[rules]]",
  'id = "fake-private-word-1872"',
  'description = "测试用假私人代号"',
  "regex = '''(?i)\\bzz-fake-private-marker-1872-never\\b'''",
  "",
].join("\n");

interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface CommandNameFixture {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly localRepo: string;
  readonly remoteRepo: string;
  readonly shimDir: string;
  readonly shimGitPath: string;
  readonly toolBinDir: string;
  readonly extraPathDir: string;
  readonly realGitPath: string;
  readonly gitleaksPath: string;
  readonly privateConfigPath: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
}

let tempRootDir = "";

beforeEach(async () => {
  tempRootDir = await mkdtemp(join(tmpdir(), "orca-outbound-alias-cmd-"));
});

afterEach(async () => {
  if (tempRootDir.length > 0) {
    await rm(tempRootDir, { recursive: true, force: true });
  }
});

async function writeExecutable(filePath: string, lines: readonly string[]): Promise<void> {
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  await chmod(filePath, 0o755);
}

async function isExecutableRegularFile(candidate: string): Promise<boolean> {
  try {
    const resolved = await realpath(candidate);
    const info = await stat(resolved);
    if (!info.isFile()) return false;
    await access(resolved, fsConstants.X_OK);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) return false;
    throw err;
  }
}

async function readHeadText(filePath: string): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function isRealGitCandidate(candidate: string): Promise<boolean> {
  if (!(await isExecutableRegularFile(candidate))) return false;
  const resolved = await realpath(candidate);
  const info = await stat(resolved);
  if (info.size === 0) return true;
  const head = await readHeadText(resolved);
  return !(head.startsWith("#!") && GIT_SHIM_MARKERS.some((marker) => head.includes(marker)));
}

async function findRealGitPath(): Promise<string> {
  const pinned = process.env["ORCA_BOARD_REAL_GIT"]?.trim();
  if (pinned !== undefined && pinned.length > 0 && (await isRealGitCandidate(pinned))) {
    return realpath(pinned);
  }
  const searchPath = [process.env["PATH"] ?? "", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(
    delimiter,
  );
  for (const dir of searchPath.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, "git");
    if (await isRealGitCandidate(candidate)) {
      return realpath(candidate);
    }
  }
  throw new Error("测试环境未找到真 git 可执行文件");
}

async function findSystemExecutable(name: string): Promise<string> {
  const searchPath = [process.env["PATH"] ?? "", "/usr/bin", "/bin"].join(delimiter);
  for (const dir of searchPath.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    if (await isExecutableRegularFile(candidate)) return candidate;
  }
  throw new Error(`测试环境未找到系统命令：${name}`);
}

function runProcess(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    const child = execFile(
      bin,
      args,
      { cwd, env, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof err.code === "number" ? err.code : 1;
        resolvePromise({ code, stdout, stderr });
      },
    );
    child.stdin?.end();
  });
}

async function runRealGitRequired(
  fx: Pick<CommandNameFixture, "realGitPath" | "baseEnv">,
  cwd: string,
  args: readonly string[],
  extraEnv?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const res = await runProcess(fx.realGitPath, args, cwd, { ...fx.baseEnv, ...extraEnv });
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} 失败（exit=${String(res.code)}）：${res.stderr}`);
  }
  return res.stdout.trim();
}

function createRealGitAliasLookup(
  realGitPath: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): GitAliasLookupFn {
  const cleanEnv = sanitizeGitEnv(env, "guard");
  return async ({ lookupArgs }) => {
    const res = await runProcess(realGitPath, lookupArgs, cwd, cleanEnv);
    if (res.code === 0) {
      return { kind: "found", value: parseGitAliasLookupOutput(res.stdout) ?? "" };
    }
    if (res.code === 1) return { kind: "not_found" };
    return { kind: "error", message: `exit ${String(res.code)}` };
  };
}

function parseLineCommands(stdout: string): readonly string[] {
  return stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/\s/u.test(line));
}

function isUnlistedGitCommand(cmd: string): boolean {
  return (
    cmd !== "push" &&
    !GIT_ALLOWED_SUBCOMMANDS.has(cmd) &&
    !GIT_REMOTE_WRITE_SUBCOMMANDS.has(cmd)
  );
}

async function pickUnlistedCommand(
  fx: CommandNameFixture,
  kind: "builtins" | "exec-path",
): Promise<string> {
  const builtins = new Set(
    parseLineCommands(await runRealGitRequired(fx, fx.localRepo, ["--list-cmds=builtins"])),
  );
  if (kind === "builtins") {
    const picked = SAFE_UNLISTED_BUILTIN_CANDIDATES.find(
      (cmd) => builtins.has(cmd) && isUnlistedGitCommand(cmd),
    );
    if (picked === undefined) {
      throw new Error(
        `预设无害内置命令组（${SAFE_UNLISTED_BUILTIN_CANDIDATES.join(", ")}）均不在真 git --list-cmds=builtins 名单外可用项中`,
      );
    }
    return picked;
  }

  const mainCommands = new Set(
    parseLineCommands(await runRealGitRequired(fx, fx.localRepo, ["--list-cmds=main"])),
  );
  const picked = SAFE_UNLISTED_EXEC_PATH_CANDIDATES.find(
    (cmd) => mainCommands.has(cmd) && !builtins.has(cmd) && isUnlistedGitCommand(cmd),
  );
  if (picked === undefined) {
    throw new Error(
      `预设无害 exec-path 命令组（${SAFE_UNLISTED_EXEC_PATH_CANDIDATES.join(", ")}）均不在真 git --list-cmds=main 非内置名单外可用项中`,
    );
  }
  return picked;
}

async function setupCommandNameFixture(rootDir: string): Promise<CommandNameFixture> {
  const homeDir = join(rootDir, "fake-home");
  const localRepo = join(rootDir, "local-repo");
  const remoteRepo = join(rootDir, "remote-repo.git");
  const shimDir = join(rootDir, "shim-bin");
  const toolBinDir = join(rootDir, "tool-bin");
  const extraPathDir = join(rootDir, "extra-path-bin");

  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(localRepo, { recursive: true }),
    mkdir(shimDir, { recursive: true }),
    mkdir(toolBinDir, { recursive: true }),
    mkdir(extraPathDir, { recursive: true }),
  ]);

  const realGitPath = await findRealGitPath();
  for (const tool of SYSTEM_TOOL_NAMES) {
    const sysPath = await findSystemExecutable(tool);
    await symlink(sysPath, join(toolBinDir, tool));
  }
  await symlink(process.execPath, join(toolBinDir, "node"));
  await symlink(realGitPath, join(toolBinDir, "git"));

  const gitleaksPath = join(rootDir, "fake-gitleaks");
  await writeExecutable(gitleaksPath, ["#!/bin/sh", "printf '[]\\n'", "exit 0"]);

  const privateConfigPath = join(rootDir, "fake-private.toml");
  await writeFile(privateConfigPath, FAKE_PRIVATE_CONFIG_TOML, "utf8");

  await writeFile(
    join(homeDir, ".gitconfig"),
    ["[user]", "  name = Tester", "  email = tester@example.invalid", ""].join("\n"),
    "utf8",
  );

  const shimGitPath = join(shimDir, "git");
  await writeExecutable(shimGitPath, [
    "#!/usr/bin/env bash",
    `exec env ORCA_BOARD_GIT_SHIM="$0" "${SHIM_SCRIPT_PATH}" "$@"`,
  ]);

  const baseEnv: Readonly<Record<string, string | undefined>> = {
    HOME: homeDir,
    PATH: [shimDir, extraPathDir, toolBinDir].join(delimiter),
    GIT_CONFIG_NOSYSTEM: "1",
    ORCA_BOARD_REAL_GIT: realGitPath,
    ORCA_BOARD_NODE_BIN: process.execPath,
    ORCA_BOARD_GITLEAKS_BIN: gitleaksPath,
    ORCA_BOARD_PRIVATE_GITLEAKS: privateConfigPath,
  };

  const bootstrap = { realGitPath, baseEnv };
  await runRealGitRequired(bootstrap, rootDir, ["init", "-q", "--bare", "-b", "main", remoteRepo]);
  await runRealGitRequired(bootstrap, localRepo, ["init", "-q", "-b", "main"]);
  await runRealGitRequired(bootstrap, localRepo, ["remote", "add", "origin", remoteRepo]);
  await writeFile(join(localRepo, "seed.txt"), "seed\n", "utf8");
  await runRealGitRequired(bootstrap, localRepo, ["add", "seed.txt"]);
  await runRealGitRequired(bootstrap, localRepo, ["commit", "-q", "-m", "seed"]);
  await runRealGitRequired(bootstrap, localRepo, ["push", "-q", "origin", "main"]);

  return {
    rootDir,
    homeDir,
    localRepo,
    remoteRepo,
    shimDir,
    shimGitPath,
    toolBinDir,
    extraPathDir,
    realGitPath,
    gitleaksPath,
    privateConfigPath,
    baseEnv,
  };
}

async function commitLocalFile(
  fx: CommandNameFixture,
  fileName: string,
  content: string,
): Promise<string> {
  await writeFile(join(fx.localRepo, fileName), content, "utf8");
  await runRealGitRequired(fx, fx.localRepo, ["add", fileName]);
  await runRealGitRequired(fx, fx.localRepo, ["commit", "-q", "-m", `add ${fileName}`]);
  return runRealGitRequired(fx, fx.localRepo, ["rev-parse", "HEAD"]);
}

function readRemoteMainSha(fx: CommandNameFixture): Promise<string> {
  return runRealGitRequired(fx, fx.remoteRepo, ["rev-parse", "refs/heads/main"]);
}

function runThroughShim(
  fx: CommandNameFixture,
  args: readonly string[],
  extraEnv?: Readonly<Record<string, string | undefined>>,
): Promise<CommandResult> {
  return runProcess(fx.shimGitPath, args, fx.localRepo, { ...fx.baseEnv, ...extraEnv });
}

const MARK = "UNJUDGED-COMMAND-RAN";
const HARMLESS = "rev-parse --is-inside-work-tree";

interface JudgedIsRunCase {
  readonly label: string;
  readonly config: string;
  readonly args: readonly string[];
  /** 展开以后该跑出来的；null 表示该拦。 */
  readonly prints: string | null;
  readonly path?: string | undefined;
  readonly included?: string;
  readonly worktreeConfig?: string;
}

const SAFE_ALIAS = `[alias]\n  zz = ${HARMLESS}\n`;
const SHELL_ALIAS = (name: string): string => `[alias]\n  ${name} = !echo ${MARK}\n`;

async function runJudgedIsRunCase(fx: CommandNameFixture, c: JudgedIsRunCase): Promise<CommandResult> {
  const configPath = join(fx.localRepo, ".git", "config");
  const worktreeConfigPath = join(fx.localRepo, ".git", "config.worktree");
  const original = await readFile(configPath, "utf8");
  await writeFile(configPath, `${original}${c.config}`, "utf8");
  await writeFile(join(fx.localRepo, ".git", "included.cfg"), c.included ?? "", "utf8");
  if (c.worktreeConfig !== undefined) await writeFile(worktreeConfigPath, c.worktreeConfig, "utf8");
  try {
    return await runThroughShim(fx, c.args, "path" in c ? { PATH: c.path } : {});
  } finally {
    await writeFile(configPath, original, "utf8");
    await rm(worktreeConfigPath, { force: true });
  }
}

it("名字跟内置或命令目录里的 git 命令相同时，跑的是展开后判过的那一条", async () => {
  const fx = await setupCommandNameFixture(tempRootDir);
  const builtin = await pickUnlistedCommand(fx, "builtins");
  const execPath = await pickUnlistedCommand(fx, "exec-path");
  const cases: readonly JudgedIsRunCase[] = [
    { label: "名单外的自带命令", config: `[alias]\n  ${builtin} = ${HARMLESS}\n`, args: [builtin], prints: "true" },
    { label: "命令目录里的命令", config: `[alias]\n  ${execPath} = ${HARMLESS}\n`, args: [execPath], prints: "true" },
  ];
  for (const c of cases) {
    const res = await runJudgedIsRunCase(fx, c);
    expect.soft(res.stdout, `${c.label}：${res.stderr}`).toBe("true\n");
  }
});

it("名字跟 PATH 里的外部命令相同时，跑的是展开后判过的那一条；没配别名的外部命令照旧拦", async () => {
  const fx = await setupCommandNameFixture(tempRootDir);
  const external = async (dir: string, name: string): Promise<string> => {
    await mkdir(dir, { recursive: true });
    await writeExecutable(join(dir, `git-${name}`), ["#!/bin/sh", `echo ${MARK}`]);
    return dir;
  };
  const plain = await external(join(fx.rootDir, "plain"), "zz");
  await external(join(fx.rootDir, "tree", "bin"), "zz");
  await mkdir(join(fx.rootDir, "tree", "deep"), { recursive: true });
  await symlink(join(fx.rootDir, "tree", "deep"), join(fx.rootDir, "link"));
  const cases: readonly JudgedIsRunCase[] = [
    { label: "PATH 里的外部命令", config: SAFE_ALIAS, args: ["zz"], path: `${plain}:${fx.toolBinDir}`, prints: "true" },
    { label: "PATH 段穿过链接", config: SAFE_ALIAS, args: ["zz"], path: `${fx.rootDir}/link/../bin:${fx.toolBinDir}`, prints: "true" },
    { label: "没有 PATH", config: SAFE_ALIAS, args: ["zz"], path: undefined, prints: "true" },
    { label: "里层别名有同名外部命令", config: `[alias]\n  yy = zz\n  zz = ${HARMLESS}\n`, args: ["yy"], path: `${plain}:${fx.toolBinDir}`, prints: "true" },
    { label: "没配别名的外部命令", config: "", args: ["zz"], path: `${plain}:${fx.toolBinDir}`, prints: null },
  ];
  for (const c of cases) {
    const res = await runJudgedIsRunCase(fx, c);
    expect.soft(res.stdout, `${c.label}：${res.stderr}`).toBe(c.prints === null ? "" : `${c.prints}\n`);
    expect.soft(res.code, c.label).toBe(c.prints === null ? 1 : 0);
  }
});

it("真 git 先认别名的过时命令，按别名判", async () => {
  const fx = await setupCommandNameFixture(tempRootDir);
  const cases: readonly JudgedIsRunCase[] = [
    { label: "过时命令配了 ! 别名", config: SHELL_ALIAS("whatchanged"), args: ["whatchanged"], prints: null },
    { label: "过时命令配了无害别名", config: `[alias]\n  whatchanged = ${HARMLESS}\n`, args: ["whatchanged"], prints: "true" },
    { label: "别名指到配了 ! 别名的过时命令", config: `[alias]\n  zz = pack-redundant\n${SHELL_ALIAS("pack-redundant")}`, args: ["zz"], prints: null },
  ];
  for (const c of cases) {
    const res = await runJudgedIsRunCase(fx, c);
    expect.soft(res.stdout, `${c.label}：${res.stderr}`).toBe(c.prints === null ? "" : `${c.prints}\n`);
    expect.soft(res.code, c.label).toBe(c.prints === null ? 1 : 0);
  }
});

it("别名的小节写法（在前、在后、大小写不同、敲大写）都按判过的那一份跑", async () => {
  const fx = await setupCommandNameFixture(tempRootDir);
  const cases: readonly JudgedIsRunCase[] = [
    { label: "小节写法在后", config: `${SAFE_ALIAS}[alias "zz"]\n  command = !echo ${MARK}\n`, args: ["zz"], prints: null },
    { label: "小节写法在前", config: `[alias "zz"]\n  command = !echo ${MARK}\n${SAFE_ALIAS}`, args: ["zz"], prints: "true" },
    { label: "小节写法分大小写", config: `${SAFE_ALIAS}[alias "ZZ"]\n  command = !echo ${MARK}\n`, args: ["zz"], prints: "true" },
    { label: "敲大写认小节里的大写", config: `${SAFE_ALIAS}[alias "ZZ"]\n  command = !echo ${MARK}\n`, args: ["ZZ"], prints: null },
  ];
  for (const c of cases) {
    const res = await runJudgedIsRunCase(fx, c);
    expect.soft(res.stdout, `${c.label}：${res.stderr}`).toBe(c.prints === null ? "" : `${c.prints}\n`);
    expect.soft(res.code, c.label).toBe(c.prints === null ? 1 : 0);
  }
});

it("按分支引入的配置覆盖别名时，按最终生效的那一份跑", async () => {
  const fx = await setupCommandNameFixture(tempRootDir);
  const c: JudgedIsRunCase = {
    label: "按分支引入的配置",
    config: `${SHELL_ALIAS("zz")}[includeIf "onbranch:main"]\n  path = included.cfg\n`,
    included: SAFE_ALIAS,
    args: ["zz"],
    prints: "true",
  };
  const res = await runJudgedIsRunCase(fx, c);
  expect.soft(res.stdout, `${c.label}：${res.stderr}`).toBe("true\n");
});

it("工作树配置覆盖别名时，按最终生效的那一份跑", async () => {
  const fx = await setupCommandNameFixture(tempRootDir);
  const c: JudgedIsRunCase = {
    label: "工作树配置",
    config: `[extensions]\n  worktreeConfig = true\n${SHELL_ALIAS("zz")}`,
    worktreeConfig: SAFE_ALIAS,
    args: ["zz"],
    prints: "true",
  };
  const res = await runJudgedIsRunCase(fx, c);
  expect.soft(res.stdout, `${c.label}：${res.stderr}`).toBe("true\n");
});

it("允许名单里每个名字都配 ! 别名，用真 git 跑一遍，一个都不许跑到别名", async () => {
  const fx = await setupCommandNameFixture(tempRootDir);
  for (const name of GIT_ALLOWED_SUBCOMMANDS) {
    const res = await runProcess(
      fx.realGitPath,
      ["-c", `alias.${name}=!echo ${MARK}`, name, "-h"],
      fx.localRepo,
      fx.baseEnv,
    );
    expect.soft(res.stdout, name).not.toContain(MARK);
  }
});

it("展开以后引号、空参数、别名套别名、子目录和 -C 的输出与退出码跟真 git 逐字相同", async () => {
  const fx = await setupCommandNameFixture(tempRootDir);
  await mkdir(join(fx.localRepo, "sub"));
  await writeFile(
    join(fx.homeDir, ".gitconfig"),
    '[alias]\n  quote = rev-parse --sq-quote \\"a  b\\" \\"\\"\n  pre = rev-parse --show-prefix\n  outer = quote inner\n',
    "utf8",
  );
  for (const args of [
    ["quote", "c d", "", "it's"],
    ["outer", "x y"],
    ["-C", "sub", "pre"],
    ["--no-pager", "-C", "sub", "pre"],
  ]) {
    const real = await runProcess(fx.realGitPath, args, fx.localRepo, fx.baseEnv);
    expect(real.code, real.stderr).toBe(0);
    expect(await runThroughShim(fx, args), args.join(" ")).toEqual(real);
  }
});

it("放行的判定结果必须带上 runArgs，漏写过不了类型检查", () => {
  type PassthroughDecision = Extract<GitCommandDecision, { readonly kind: "passthrough" }>;
  const readRequiredRunArgs = (decision: PassthroughDecision): readonly string[] => decision.runArgs;
  const validDecision: GitCommandDecision = {
    kind: "passthrough",
    subcommand: "status",
    runArgs: ["status"],
  };
  expect(readRequiredRunArgs(validDecision)).toEqual(["status"]);
});

it("全局参数加 push --help 时，要跑的参数不丢全局参数", async () => {
  const args = ["--no-pager", "-C", "/tmp/repo", "push", "--help"] as const;
  const decision = await resolveGitCommand(args);
  expect(decision).toEqual({
    kind: "passthrough",
    subcommand: "push",
    runArgs: [...args],
  });
});

it("敲的名字带正则符号、或只是别的名字的一截时，不匹配到别的配置", async () => {
  const fx = await setupCommandNameFixture(tempRootDir);
  await runRealGitRequired(fx, fx.localRepo, ["config", "--local", "alias.ab", HARMLESS]);
  await runRealGitRequired(fx, fx.localRepo, ["config", "--local", "other.alias.a", HARMLESS]);
  const lookup = createRealGitAliasLookup(fx.realGitPath, fx.localRepo, fx.baseEnv);
  for (const name of [".*", "a", "a."]) {
    const decision = await resolveGitCommand([name], { env: fx.baseEnv, lookupConfigAlias: lookup });
    expect.soft(decision, name).toEqual({ kind: "deny", code: "unrecognized_subcommand", detail: name });
    const shimRun = await runThroughShim(fx, [name]);
    expect.soft(shimRun.stdout, name).toBe("");
    expect.soft(shimRun.code, name).toBe(1);
  }
});

it("别名展开成 --version 这类没有子命令的参数时，外层全局参数不丢", async () => {
  const decision = await resolveGitCommand(["--no-pager", "-C", "/tmp/repo", "ver"], {
    lookupConfigAlias: ({ aliasName }) =>
      aliasName === "ver" ? { kind: "found", value: "--version" } : { kind: "not_found" },
  });
  expect(decision).toEqual({
    kind: "passthrough",
    runArgs: ["--no-pager", "-C", "/tmp/repo", "--version"],
  });
});

it("不跟任何命令重名的普通别名和平常 git 命令照常能用", async () => {
  const fx = await setupCommandNameFixture(tempRootDir);
  const statusAlias = "zz-plain-status-1872";
  const pushAlias = "zz-plain-push-1872";

  await runRealGitRequired(fx, fx.localRepo, ["config", "--local", `alias.${statusAlias}`, "status --short"]);
  await runRealGitRequired(fx, fx.localRepo, ["config", "--local", `alias.${pushAlias}`, "push"]);

  const lookup = createRealGitAliasLookup(fx.realGitPath, fx.localRepo, fx.baseEnv);
  expect(
    await resolveGitCommand([statusAlias], { env: fx.baseEnv, lookupConfigAlias: lookup }),
  ).toEqual({
    kind: "passthrough",
    subcommand: "status",
    runArgs: ["status", "--short"],
  });
  expect(
    await resolveGitCommand([pushAlias, "origin", "main"], {
      env: fx.baseEnv,
      lookupConfigAlias: lookup,
    }),
  ).toMatchObject({
    kind: "push",
    remote: "origin",
  });

  const plainStatus = await runThroughShim(fx, ["status", "--short"]);
  expect(plainStatus.code, plainStatus.stderr).toBe(0);

  const aliasStatus = await runThroughShim(fx, [statusAlias]);
  expect(aliasStatus.code, aliasStatus.stderr).toBe(0);

  const newSha = await commitLocalFile(fx, "via-alias.txt", "clean content\n");
  const aliasPush = await runThroughShim(fx, [pushAlias, "origin", "main"]);
  expect(aliasPush.code, aliasPush.stderr).toBe(0);
  expect(await readRemoteMainSha(fx)).toBe(newSha);
});
