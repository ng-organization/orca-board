import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, posix, resolve } from "node:path";
import { renderRoleLaunchAssets } from "@orca-board/charters";
import {
  API_PREFIX,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  RoleEntrySchema,
  RoleIdSchema,
  type AiProgramEntry,
  type Identity,
  type RoleEntry,
} from "@orca-board/contract";
import { shellSingleQuote } from "@orca-board/host-runtime";
import {
  isExecutableFile,
  isShimScriptFileSync,
  resolveNonShimGitBinary,
} from "@orca-board/leak-scan";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createWorkGroupService } from "../service/work-group-service.ts";
import { FakeWorkGroupCore } from "./work-group-core-test-fixture.ts";
import { machineOf, type RunRecord } from "./work-group-spawn-core-test-fixture.ts";
import { WiringCore } from "./work-group-wiring-core-test-fixture.ts";
import { createReapWorld } from "./work-groups-reap-git-test-fixture.ts";
import { isolatedGitEnv } from "./work-groups-supervisor-git-test-fixture.ts";

// 服务发出的角色推送替身探测命令与真替身（tools/git-push-shim.sh + check-git-push.ts）及真 git 的端到端核对。
// 复用仓库现成的原生 git 解析（@orca-board/leak-scan）与临时裸远端夹具（work-groups-reap-git-test-fixture），不联网、不碰真实主目录。

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const REAL_SHIM_SCRIPT = join(REPO_ROOT, "tools", "git-push-shim.sh");
const OWNER: Identity = { kind: "owner" };
const PROJECT_ID = ProjectIdSchema.parse("repo:fedcba9876543210");
const PROBE_BRANCH = "feat/real-shim-probe";
const POSIX_TOOLS = ["bash", "sh", "env", "dirname", "readlink", "cat", "pwd", "which"] as const;
const REAL_EXEC_BINS = new Set(["git", "env", "sh", "bash", "which", "pwd"]);
const GIT_SHIM_MARKERS = [
  "check-git-push.mjs",
  "check-git-push.ts",
  "git-push-shim.sh",
  "ORCA_BOARD_SHIM_DIGEST",
] as const;

const QUIET_GITCONFIG = [
  "[maintenance]",
  "\tauto = false",
  "[gc]",
  "\tauto = 0",
  "[receive]",
  "\tautogc = false",
  "",
].join("\n");

const FAKE_PRIVATE_TOML = [
  "[[rules]]",
  'id = "fake-probe-word"',
  'description = "fake word for isolated probe world"',
  `regex = '''zz-fake-probe-word-99-zz'''`,
  "",
].join("\n");

interface RawSpawnOutput {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

function runSubprocess(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<RawSpawnOutput> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => {
      resolvePromise({
        code,
        signal,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks),
      });
    });
  });
}

function candidateBinDirs(): readonly string[] {
  const fromPath = (process.env["PATH"] ?? "").split(delimiter).filter((dir) => dir.length > 0);
  return [...new Set([...fromPath, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])];
}

async function findExecutableOnHost(name: string): Promise<string> {
  for (const dir of candidateBinDirs()) {
    const full = join(dir, name);
    if (await isExecutableFile(full)) return full;
  }
  throw new Error(`测试环境缺少基础命令：${name}`);
}

async function isUsableNativeGit(candidate: string): Promise<boolean> {
  if (!isAbsolute(candidate) || !(await isExecutableFile(candidate))) {
    return false;
  }
  return !isShimScriptFileSync(candidate, GIT_SHIM_MARKERS);
}

async function resolveNativeGitOnHost(): Promise<string> {
  const pinned = process.env["ORCA_BOARD_REAL_GIT"]?.trim();
  if (pinned !== undefined && pinned.length > 0 && (await isUsableNativeGit(pinned))) {
    return pinned;
  }
  const resolved = resolveNonShimGitBinary("git", { PATH: candidateBinDirs().join(delimiter) });
  if (await isUsableNativeGit(resolved)) {
    return resolved;
  }
  throw new Error("测试环境未找到原生 git 可执行文件");
}

async function resolveGitleaksOnHost(): Promise<string> {
  const pinned = process.env["ORCA_BOARD_GITLEAKS_BIN"]?.trim();
  if (pinned !== undefined && isAbsolute(pinned) && (await isExecutableFile(pinned))) {
    return pinned;
  }
  return findExecutableOnHost("gitleaks");
}

interface IsolatedShimWorld {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly gitconfigPath: string;
  readonly shimDir: string;
  readonly toolBinDir: string;
  readonly emptyRoleDir: string;
  readonly localRepo: string;
  readonly remoteRepo: string;
  readonly readRemoteRefs: () => Promise<string>;
}

function buildReapWorldWithNativeGit(rootDir: string, toolBinDir: string) {
  const previousPath = process.env["PATH"];
  process.env["PATH"] = [
    toolBinDir,
    ...(previousPath !== undefined && previousPath.length > 0 ? [previousPath] : []),
  ].join(delimiter);
  try {
    return createReapWorld(rootDir, [{ branch: PROBE_BRANCH, kind: "open" }]);
  } finally {
    if (previousPath === undefined) {
      Reflect.deleteProperty(process.env, "PATH");
    } else {
      process.env["PATH"] = previousPath;
    }
  }
}

async function readBareRemoteRefs(realGitPath: string, remoteRepo: string): Promise<string> {
  const res = await runSubprocess(
    realGitPath,
    ["for-each-ref", "--format=%(refname) %(objectname)"],
    remoteRepo,
    { ...isolatedGitEnv() },
  );
  if (res.code !== 0) {
    throw new Error(`读取裸远端引用失败：${res.stderr.toString("utf8")}`);
  }
  return res.stdout.toString("utf8").trim();
}

async function createIsolatedShimWorld(): Promise<IsolatedShimWorld> {
  const rootDir = await realpath(await mkdtemp(join(tmpdir(), "orca-role-push-probe-")));
  const homeDir = join(rootDir, "home");
  const shimDir = join(rootDir, "shim-bin");
  const toolBinDir = join(rootDir, "tool-bin");
  const emptyRoleDir = join(rootDir, "empty-role-dir");
  await Promise.all(
    [homeDir, shimDir, toolBinDir, emptyRoleDir].map((dir) =>
      mkdir(dir, { recursive: true, mode: 0o700 }),
    ),
  );

  const gitconfigPath = join(homeDir, ".gitconfig");
  const privateTomlPath = join(rootDir, "private-gitleaks.toml");
  await writeFile(gitconfigPath, QUIET_GITCONFIG, "utf8");
  await writeFile(privateTomlPath, FAKE_PRIVATE_TOML, "utf8");

  const [realGitPath, gitleaksPath] = await Promise.all([
    resolveNativeGitOnHost(),
    resolveGitleaksOnHost(),
  ]);
  for (const name of POSIX_TOOLS) {
    await symlink(await findExecutableOnHost(name), join(toolBinDir, name));
  }
  await symlink(process.execPath, join(toolBinDir, "node"));
  await symlink(gitleaksPath, join(toolBinDir, "gitleaks"));
  await symlink(realGitPath, join(toolBinDir, "git"));

  const shimLauncher = [
    "#!/usr/bin/env bash",
    "exec env \\",
    '  ORCA_BOARD_GIT_SHIM="$0" \\',
    `  ORCA_BOARD_REAL_GIT=${shellSingleQuote(realGitPath)} \\`,
    `  ORCA_BOARD_NODE_BIN=${shellSingleQuote(process.execPath)} \\`,
    `  ORCA_BOARD_GITLEAKS_BIN=${shellSingleQuote(gitleaksPath)} \\`,
    `  ORCA_BOARD_PRIVATE_GITLEAKS=${shellSingleQuote(privateTomlPath)} \\`,
    `  ${shellSingleQuote(REAL_SHIM_SCRIPT)} "$@"`,
    "",
  ].join("\n");
  const shimGitPath = join(shimDir, "git");
  await writeFile(shimGitPath, shimLauncher, { encoding: "utf8", mode: 0o755 });
  await chmod(shimGitPath, 0o755);

  const reap = buildReapWorldWithNativeGit(rootDir, toolBinDir);
  const remoteRepo = join(reap.root, "remote.git");
  const localRepo = reap.worktreePath(PROBE_BRANCH);

  return {
    rootDir,
    homeDir,
    gitconfigPath,
    shimDir,
    toolBinDir,
    emptyRoleDir,
    localRepo,
    remoteRepo,
    readRemoteRefs: () => readBareRemoteRefs(realGitPath, remoteRepo),
  };
}

function mapVirtualRolePaths(text: string, emptyRoleDir: string): string {
  return text.replaceAll(/\/tmp\/orca-role\.[\w.+-]+/gu, emptyRoleDir);
}

async function runRealExecInIsolatedWorld(
  box: IsolatedShimWorld,
  activePath: string,
  params: RemoteExecParams,
): Promise<HerdrExecResult> {
  const mappedArgv = params.argv.map((arg) => mapVirtualRolePaths(arg, box.emptyRoleDir));
  const rawBin = mappedArgv[0] ?? "";
  const bin = rawBin.includes("/") ? rawBin : join(box.toolBinDir, "env");
  const args = rawBin.includes("/") ? mappedArgv.slice(1) : mappedArgv;
  const cwd =
    params.cwd !== undefined
      ? mapVirtualRolePaths(params.cwd, box.emptyRoleDir)
      : box.emptyRoleDir;
  const startedAt = Date.now();
  const out = await runSubprocess(bin, args, cwd, {
    PATH: activePath,
    HOME: box.homeDir,
    GIT_CONFIG_GLOBAL: box.gitconfigPath,
    GIT_CONFIG_NOSYSTEM: "1",
  });
  return fakeHcExecResult({
    code: out.code,
    stdout: out.stdout,
    stderr: out.stderr,
    ms: Math.max(1, Date.now() - startedAt),
  });
}

const CLAUDE_CLI: AiProgramEntry = {
  id: "claude_code",
  mode: "cli",
  defaultMachine: LOCAL_MACHINE_CODE,
  adapter: "builtin:claude_code",
  statusReporting: "osc7501",
  modelVendorRules: { claude: "anthropic", gemini: "google" },
};

const AGY_CLI: AiProgramEntry = {
  id: "agy",
  mode: "cli",
  defaultMachine: LOCAL_MACHINE_CODE,
  adapter: "builtin:agy",
  statusReporting: "osc7501",
  modelVendorRules: { claude: "anthropic", gemini: "google" },
};

const PROBE_ROLES: readonly RoleEntry[] = [
  RoleEntrySchema.parse({
    id: "solo_worker",
    layer: 1,
    displayName: "solo_worker",
    summary: "Claude worker",
    invocation: "cli",
    aiProgram: "claude_code",
    model: "claude-sonnet-5-5",
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy: "worker",
    charter: "# Worker\n- Stay in scope.",
  }),
  RoleEntrySchema.parse({
    id: "solo_agy_worker",
    layer: 1,
    displayName: "solo_agy_worker",
    summary: "Agy worker",
    invocation: "cli",
    aiProgram: "agy",
    model: "gemini-helium-high",
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy: "worker",
    charter: "# Worker\n- Stay in scope.",
  }),
];

function readStagedSettings(wiring: WiringCore, run: RunRecord): {
  readonly settingsFilePath: string;
  readonly content: string;
} {
  const idx = run.params.argv.indexOf("--settings");
  const settingsFilePath = idx >= 0 ? run.params.argv[idx + 1] : undefined;
  if (settingsFilePath === undefined) {
    throw new Error(`未在启动命令中找到 --settings：${run.params.argv.join(" ")}`);
  }
  const machine = machineOf(run.params.on);
  const hit = wiring.spawn.writes
    .filter((w) => w.machine === machine && w.path === settingsFilePath)
    .at(-1);
  if (hit === undefined) {
    throw new Error(`未找到已写入的设置文件 ${machine}:${settingsFilePath}`);
  }
  return { settingsFilePath, content: hit.data.toString("utf8") };
}

function renderExpected(
  roleId: string,
  run: RunRecord,
  settingsFilePath: string,
  rolePushGuard: boolean,
  roleBranch?: string,
): string {
  const role = PROBE_ROLES.find((r) => r.id === roleId);
  const program = [CLAUDE_CLI, AGY_CLI].find((p) => p.id === role?.aiProgram);
  if (role === undefined || program === undefined) {
    throw new Error(`未知角色 ${roleId}`);
  }
  const extra: Readonly<Record<string, unknown>> = {
    ...(rolePushGuard ? { rolePushGuard: true } : {}),
    ...(roleBranch !== undefined ? { roleBranch } : {}),
  };
  return renderRoleLaunchAssets({
    role,
    program,
    roleDirPath: posix.dirname(settingsFilePath),
    settingsFilePath,
    cwd: run.params.cwd ?? "/tmp",
    ...extra,
  }).settingsJson;
}

let isolatedWorld: IsolatedShimWorld | null = null;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  isolatedWorld = await createIsolatedShimWorld();
});

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

afterAll(async () => {
  if (isolatedWorld !== null) {
    await rm(isolatedWorld.rootDir, { recursive: true, force: true });
    isolatedWorld = null;
  }
});

it("服务发出的探测命令实跑本仓库真替身时判会拒并放开名单，切到未装替身的真 git 时判不会拒并保持严格名单，本地裸远端分毫未动", async () => {
  const box = isolatedWorld;
  if (box === null) throw new Error("真替身隔离环境未就绪");
  const refsBefore = await box.readRemoteRefs();

  let activePath = [box.shimDir, box.toolBinDir].join(delimiter);
  const core = new FakeWorkGroupCore(box.emptyRoleDir);
  const wiring = new WiringCore(core);
  const herdrClient: HerdrClientPort = {
    ...wiring.client,
    execOnMachine: (params: RemoteExecParams): Promise<HerdrExecResult> => {
      const binName = posix.basename(params.argv[0] ?? "");
      if (binName === "printenv" && params.argv[1] === "PATH") {
        return Promise.resolve(fakeHcExecResult({ stdout: `${activePath}\n` }));
      }
      if (REAL_EXEC_BINS.has(binName)) {
        return runRealExecInIsolatedWorld(box, activePath, params);
      }
      return wiring.client.execOnMachine(params);
    },
  };

  const logger = createNoopLogger();
  const sqlite = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const unusedResolver = {
    resolveProject: () => Promise.reject(new Error("unused-in-probe")),
    lookupRemoteRepo: () => Promise.resolve(null),
    clearCache: () => undefined,
  };
  const board = createBoardService({
    herdrClient,
    store: sqlite,
    logger,
    eventBus: createBoardEventBus({ store: sqlite, retentionMaxEvents: 8, retentionMaxHours: 1 }),
    projectResolver: unusedResolver,
    activityThrottleMs: 25,
    crashedAgentRetentionHours: 2,
    machinePollIntervalMs: 30_000,
  });
  const auth = createAuthService({
    store: sqlite,
    logger,
    credentialFileStore: null,
    ownerTokenOverride: null,
  });
  const service = createWorkGroupService({
    configVersion: "c".repeat(64),
    stateDir: box.rootDir,
    getApiBaseUrl: () => `http://127.0.0.1:47821${API_PREFIX}`,
    aiPrograms: [CLAUDE_CLI, AGY_CLI],
    roles: PROBE_ROLES,
    accountBindings: [],
    herdrClient,
    herdrDispatch: wiring.dispatch,
    boardService: board,
    store: sqlite,
    logger,
    authService: auth,
  });
  await board.start();
  cleanups.push(async () => {
    service.close();
    await board.stop();
    core.detach();
    sqlite.close();
  });

  // 1. PATH 首项为本仓库真 git 替身：实跑探测判为「会拒」，Claude 工人拿到放开后的名单，agy 工人名单和设置跟没装替身时一字不差。
  const withShimClaude = await service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_worker"),
    cwd: box.localRepo,
    event: "With real shim claude",
  });
  const withShimAgy = await service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_agy_worker"),
    cwd: box.localRepo,
    event: "With real shim agy",
  });
  expect([withShimClaude.ok, withShimAgy.ok]).toEqual([true, true]);

  const shimClaudeRun = wiring
    .roleRuns()
    .filter((r) => r.params.labels?.["orca.role"] === "solo_worker")
    .at(-1);
  if (shimClaudeRun === undefined) throw new Error("缺少 solo_worker 终端记录");
  expect(shimClaudeRun.params.env?.["ORCA_ROLE_BRANCH"]).toBe(PROBE_BRANCH);
  const shimClaudeStaged = readStagedSettings(wiring, shimClaudeRun);
  expect(shimClaudeStaged.content).toBe(
    renderExpected("solo_worker", shimClaudeRun, shimClaudeStaged.settingsFilePath, true, PROBE_BRANCH),
  );
  expect(shimClaudeStaged.content).not.toBe(
    renderExpected("solo_worker", shimClaudeRun, shimClaudeStaged.settingsFilePath, false),
  );

  const shimAgyRun = wiring
    .roleRuns()
    .filter((r) => r.params.labels?.["orca.role"] === "solo_agy_worker")
    .at(-1);
  if (shimAgyRun === undefined) throw new Error("缺少 solo_agy_worker 终端记录");
  expect(shimAgyRun.params.env?.["ORCA_ROLE_BRANCH"]).toBe(PROBE_BRANCH);
  const shimAgyStaged = readStagedSettings(wiring, shimAgyRun);
  expect(shimAgyStaged.content).toBe(
    renderExpected("solo_agy_worker", shimAgyRun, shimAgyStaged.settingsFilePath, false),
  );
  expect(await box.readRemoteRefs()).toBe(refsBefore);

  // 2. PATH 切换成只有原生真 git（未装替身）：实跑探测判为「不会拒」，名单收回成今天的严格配置。
  activePath = box.toolBinDir;
  const plainGitClaude = await service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_worker"),
    cwd: box.localRepo,
    event: "With plain real git claude",
  });
  const plainGitAgy = await service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_agy_worker"),
    cwd: box.localRepo,
    event: "With plain real git agy",
  });
  expect([plainGitClaude.ok, plainGitAgy.ok]).toEqual([true, true]);

  for (const roleId of ["solo_worker", "solo_agy_worker"] as const) {
    const run = wiring
      .roleRuns()
      .filter((r) => r.params.labels?.["orca.role"] === roleId)
      .at(-1);
    if (run === undefined) throw new Error(`缺少 ${roleId} 第二次终端记录`);
    expect(run.params.env?.["ORCA_ROLE_BRANCH"]).toBe(PROBE_BRANCH);
    const staged = readStagedSettings(wiring, run);
    expect(staged.content).toBe(renderExpected(roleId, run, staged.settingsFilePath, false));
  }
  expect(await box.readRemoteRefs()).toBe(refsBefore);
});
