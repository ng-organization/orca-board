import { posix } from "node:path";
import { renderRoleLaunchAssets } from "@orca-board/charters";
import {
  API_PREFIX,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  RoleEntrySchema,
  RoleIdSchema,
  WorkGroupDocGroupIdSchema,
  workGroupRosterDocName,
  type AccountBindingEntry,
  type AiProgramEntry,
  type Identity,
  type RoleEntry,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { fakeHcExecResult, type FakeHcExecOutput } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientPort,
  HerdrExecResult,
  HerdrTerminal,
  RemoteExecParams,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore, LOCAL_CORE_ID, REMOTE } from "../testing/work-group-core-test-fixture.ts";
import { DEVICE_HOME, splitShellScript } from "../testing/work-group-device-fs-test-fixture.ts";
import { DEVICE_PATH, ORIGIN_URL } from "../testing/work-group-devices-test-fixture.ts";
import {
  execMachine,
  machineOf,
  touchesQuoteSnapshot,
  type RunRecord,
} from "../testing/work-group-spawn-core-test-fixture.ts";
import { WiringCore } from "../testing/work-group-wiring-core-test-fixture.ts";
import { createAuthService } from "./auth-service.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { createLeadLauncher } from "./work-group-lead-launch.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";
import { createWorkGroupService } from "./work-group-service.ts";
import {
  QuotaRelaunchThrottle,
  relaunchQuotaExhaustedLead,
} from "./work-group-supervisor-relaunch.ts";

// 工人起终端时的分支变量 ORCA_ROLE_BRANCH 与目标机器推送替身行为探测的验收测试。
// 覆盖所有能起工人的入口：工作组派成员（带工作树、不带工作树、跨设备）、第一层派单、直起负责人与额度换号重起；
// 同时覆盖主干分支（main / master / origin/HEAD）、未指定工作目录、探测不缓存、执行抛错或截断、以及非工人角色隔离。

const OWNER: Identity = { kind: "owner" };
const PROJECT_ID = ProjectIdSchema.parse("repo:0123456789abcdef");
const REPO_PATH = "/srv/repos/app";
const DEFAULT_DIR = "/srv/orca/default-work";
const API_URL = `http://127.0.0.1:47821${API_PREFIX}`;
const SIDE_SETTINGS_PATH_RE = /^\/tmp\/orca-side-side-[0-9a-f]{12}\.[A-Za-z0-9]{10}\/role-settings\.json$/u;

type ShimMode =
  | "role_push"
  | "legacy_passthrough"
  | "legacy_broken"
  | "missing"
  | "probe_timeout"
  | "probe_reject"
  | "probe_truncated";

type DirGitState =
  | { readonly kind: "branch"; readonly branch: string; readonly originHead?: string | null }
  | { readonly kind: "detached"; readonly originHead?: string | null }
  | { readonly kind: "not_repo" }
  | { readonly kind: "broken" }
  | { readonly kind: "exec_reject" }
  | { readonly kind: "truncated" };

type InterceptOutcome =
  | { readonly kind: "result"; readonly result: HerdrExecResult }
  | { readonly kind: "reject"; readonly message: string };

interface MachineGitWorld {
  shimMode: ShimMode;
  defaultDirState: DirGitState;
  readonly dirs: Map<string, DirGitState>;
  readonly pinnedAfterAdd: Map<string, DirGitState>;
}

const CLAUDE_PROGRAM: AiProgramEntry = {
  id: "claude_code",
  mode: "cli",
  defaultMachine: LOCAL_MACHINE_CODE,
  adapter: "builtin:claude_code",
  statusReporting: "osc7501",
  modelVendorRules: { claude: "anthropic", gemini: "google" },
};

const AGY_PROGRAM: AiProgramEntry = {
  id: "agy",
  mode: "cli",
  defaultMachine: LOCAL_MACHINE_CODE,
  adapter: "builtin:agy",
  statusReporting: "osc7501",
  modelCheckCommand: ["agy", "models", "--plain"],
  modelVendorRules: { claude: "anthropic", gemini: "google" },
};

function makeRole(
  id: string,
  program: AiProgramEntry,
  model: string,
  extra: Partial<RoleEntry> = {},
): RoleEntry {
  return RoleEntrySchema.parse({
    id,
    layer: 2,
    displayName: id,
    summary: `Role ${id}`,
    invocation: program.mode,
    aiProgram: program.id,
    model,
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy: "read_only",
    charter: `# Charter ${id}\n- Stay in scope.`,
    ...extra,
  });
}

const ROLES: readonly RoleEntry[] = [
  makeRole("lead", AGY_PROGRAM, "gemini-4-neon-high", { canSpawnChildren: true }),
  makeRole("dispatcher", AGY_PROGRAM, "gemini-4-neon-high", { layer: 1, canSpawnChildren: true }),
  makeRole("worker", AGY_PROGRAM, "gemini-helium-high", {
    toolPolicy: "worker",
    escalateQuestionsToParent: true,
  }),
  makeRole("worker_complex", AGY_PROGRAM, "gemini-4-neon-high", {
    toolPolicy: "worker",
    rootRoleId: "worker",
    escalateQuestionsToParent: true,
  }),
  makeRole("worker_claude", CLAUDE_PROGRAM, "claude-sonnet-5-5", {
    toolPolicy: "worker",
    escalateQuestionsToParent: true,
  }),
  makeRole("solo_worker", CLAUDE_PROGRAM, "claude-sonnet-5-5", { layer: 1, toolPolicy: "worker" }),
  makeRole("solo_agy_worker", AGY_PROGRAM, "gemini-helium-high", { layer: 1, toolPolicy: "worker" }),
  makeRole("lead_worker", CLAUDE_PROGRAM, "claude-sonnet-5-5", {
    canSpawnChildren: true,
    toolPolicy: "worker",
  }),
  makeRole("lead_agy_worker", AGY_PROGRAM, "gemini-4-neon-high", {
    canSpawnChildren: true,
    toolPolicy: "worker",
  }),
  makeRole("verifier", CLAUDE_PROGRAM, "claude-opus-5-5", { layer: 1, toolPolicy: "verifier" }),
  makeRole("verifier_agy", AGY_PROGRAM, "gemini-4-neon-high", { layer: 1, toolPolicy: "verifier" }),
  makeRole("reviewer", CLAUDE_PROGRAM, "claude-opus-5-5", { toolPolicy: "read_only" }),
  makeRole("side_reviewer", AGY_PROGRAM, "gemini-4-neon-high", {
    layer: 1,
    kind: "side",
    toolPolicy: "read_only",
  }),
];

const ACCOUNT_BINDINGS: readonly AccountBindingEntry[] = [
  { machineId: LOCAL_CORE_ID, accountAlias: "cc-one", adapter: "cswap", accountRef: "1" },
  { machineId: LOCAL_CORE_ID, accountAlias: "cc-two", adapter: "cswap", accountRef: "2" },
];

function formatRoleRefusalText(reason: string, ownBranch: string | null): string {
  const lines = [
    `已拦下 git push：${reason}。`,
    "普通推送这样写：git push origin <分支>",
  ];
  if (ownBranch !== null) {
    lines.push(`改写自己的分支这样写：git push --force-with-lease origin ${ownBranch}`);
  }
  return `${lines.join("\n")}\n`;
}

function findDirectPushRefusal(
  pushArgs: readonly string[],
  targets: readonly string[],
): string | null {
  const hasForce =
    pushArgs.some((arg) => arg === "--force" || /^-[^-]*f/u.test(arg)) ||
    targets.some((target) => target.startsWith("+"));
  if (hasForce) {
    return "不能强推（写在命令上、写在设置里都算）";
  }
  if (pushArgs.includes("--no-verify")) {
    return "不能跳过推送前的检查（--no-verify）";
  }
  const hasWholeRepoOrGlob =
    pushArgs.some((arg) => arg === "--all" || arg === "--mirror" || arg === "--prune") ||
    targets.some((target) => target.includes("*"));
  if (hasWholeRepoOrGlob) {
    return "不能整库推、通配符推或者顺带清理远端分支";
  }
  if (targets.some((t) => t === "main" || t.endsWith(":main") || t.endsWith("/main"))) {
    return "不能直接推主干";
  }
  if (pushArgs.some((arg) => arg === "--delete" || arg === "-d") || targets.some((t) => t.startsWith(":"))) {
    return "不能删远端分支";
  }
  return null;
}

function judgeRolePushProbe(pushArgs: readonly string[], ownBranch: string | null): string | null {
  const positionals = pushArgs.filter((arg) => !arg.startsWith("-"));
  const targets = positionals.slice(1);
  const direct = findDirectPushRefusal(pushArgs, targets);
  if (direct !== null) return direct;
  if (!pushArgs.some((arg) => arg.startsWith("--force-with-lease"))) return null;
  if (ownBranch === null) {
    return "不知道哪条分支是你的（ORCA_ROLE_BRANCH 没给），不能用 --force-with-lease";
  }
  const remote = positionals[0];
  if (remote === undefined || remote === "") return "没写推到哪个远端";
  if (targets.length === 0) return "没写推哪条分支";
  return targets.every((t) => t.replace(/^refs\/heads\//u, "") === ownBranch)
    ? null
    : "--force-with-lease 只能用在自己那条分支上";
}

function unwrapEnvCommand(rawArgv: readonly string[]): {
  readonly env: Readonly<Record<string, string>>;
  readonly argv: readonly string[];
} {
  const env: Record<string, string> = {};
  const isEnvBin = posix.basename(rawArgv[0] ?? "") === "env";
  let idx = isEnvBin ? 1 : 0;
  if (isEnvBin && rawArgv[idx] === "-i") {
    idx += 1;
  }
  while (idx < rawArgv.length) {
    const token = rawArgv[idx] ?? "";
    if (isEnvBin && token === "--") {
      return { env, argv: rawArgv.slice(idx + 1) };
    }
    const eq = token.indexOf("=");
    if (eq <= 0 || !/^\w+$/u.test(token.slice(0, eq))) break;
    env[token.slice(0, eq)] = token.slice(eq + 1);
    idx += 1;
  }
  return { env, argv: rawArgv.slice(idx) };
}

function extractWorktreeAddTarget(
  subArgs: readonly string[],
): { readonly path: string; readonly branch: string } | null {
  if (subArgs[0] !== "add") return null;
  const bIdx = subArgs.indexOf("-b");
  const sepIdx = subArgs.indexOf("--");
  const tail =
    sepIdx >= 0
      ? subArgs.slice(sepIdx + 1)
      : subArgs.slice(1).filter((arg) => !arg.startsWith("-"));
  const [path, tailBranch] = tail;
  const branch = bIdx >= 0 ? subArgs[bIdx + 1] : tailBranch;
  return path !== undefined && branch !== undefined ? { path, branch } : null;
}

function lookupDirState(world: MachineGitWorld, dir: string | undefined): DirGitState {
  if (dir === undefined || dir === "" || posix.normalize(dir) === DEFAULT_DIR) {
    return world.defaultDirState;
  }
  return world.dirs.get(posix.normalize(dir)) ?? { kind: "not_repo" };
}

function wrapFakeOut(out: FakeHcExecOutput, truncated = false): InterceptOutcome {
  return {
    kind: "result",
    result: { ...fakeHcExecResult(out), ...(truncated ? { truncated: true } : {}) },
  };
}

type RefQueryTarget = "head" | "origin_head";

interface RefQuerySpec {
  readonly target: RefQueryTarget;
  readonly format: "show_current" | "symbolic_short" | "symbolic_full" | "rev_parse_short" | "rev_parse_full";
}

function detectRefTarget(args: readonly string[]): RefQueryTarget | null {
  if (args.includes("refs/remotes/origin/HEAD") || args.includes("origin/HEAD")) {
    return "origin_head";
  }
  return args.includes("HEAD") ? "head" : null;
}

function classifyRefQuery(verb: string, args: readonly string[]): RefQuerySpec | null {
  if (verb === "branch" && args.includes("--show-current")) {
    return { target: "head", format: "show_current" };
  }
  const target = detectRefTarget(args);
  if (target === null) return null;
  if (verb === "symbolic-ref") {
    return { target, format: args.includes("--short") ? "symbolic_short" : "symbolic_full" };
  }
  if (verb !== "rev-parse") return null;
  if (args.includes("--symbolic-full-name")) return { target, format: "rev_parse_full" };
  if (args.includes("--abbrev-ref")) return { target, format: "rev_parse_short" };
  return null;
}

function answerOriginHeadRef(
  format: RefQuerySpec["format"],
  originHead: string | null | undefined,
): FakeHcExecOutput {
  const trunk = originHead === undefined ? "main" : originHead;
  if (trunk === null) {
    const isSymbolic = format === "symbolic_short" || format === "symbolic_full";
    return isSymbolic ? { code: 1, stdout: "" } : { code: 128, stderr: "fatal: ambiguous argument\n" };
  }
  const isFull = format === "symbolic_full" || format === "rev_parse_full";
  return { code: 0, stdout: isFull ? `refs/remotes/origin/${trunk}\n` : `origin/${trunk}\n` };
}

function formatDetachedHeadOutput(format: RefQuerySpec["format"]): FakeHcExecOutput {
  if (format === "show_current") return { code: 0, stdout: "" };
  if (format === "symbolic_short" || format === "symbolic_full") return { code: 1, stdout: "" };
  return { code: 0, stdout: "HEAD\n" };
}

function answerRefQuery(verb: string, args: readonly string[], state: DirGitState): InterceptOutcome | null {
  const query = classifyRefQuery(verb, args);
  if (query === null) return null;
  if (state.kind === "exec_reject") {
    return { kind: "reject", message: "simulated branch query transport error" };
  }
  if (state.kind === "truncated") {
    const sample = query.target === "origin_head" ? "refs/remotes/origin/main\n" : "feat/cut-half\n";
    return wrapFakeOut({ code: 0, stdout: sample }, true);
  }
  if (state.kind === "broken") return wrapFakeOut({ code: null, timedOut: true });
  if (state.kind === "not_repo") return wrapFakeOut({ code: 128, stderr: "fatal: not a git repository\n" });
  if (query.target === "origin_head") {
    return wrapFakeOut(answerOriginHeadRef(query.format, state.originHead));
  }
  if (state.kind === "detached") return wrapFakeOut(formatDetachedHeadOutput(query.format));
  const fullRef = query.format === "symbolic_full" || query.format === "rev_parse_full";
  return wrapFakeOut({
    code: 0,
    stdout: fullRef ? `refs/heads/${state.branch}\n` : `${state.branch}\n`,
  });
}

function answerPushProbe(
  world: MachineGitWorld,
  dir: string | undefined,
  pushArgs: readonly string[],
  env: Readonly<Record<string, string>>,
): InterceptOutcome {
  if (pushArgs.includes("--help") || pushArgs.includes("-h")) {
    return wrapFakeOut({ code: 0, stdout: "usage: git push\n" });
  }
  if (world.shimMode === "probe_reject") {
    return { kind: "reject", message: "simulated push probe transport error" };
  }
  if (world.shimMode === "probe_truncated") {
    const refusalText = formatRoleRefusalText("不能强推（写在命令上、写在设置里都算）", "orca-probe");
    return wrapFakeOut({ code: 1, stderr: refusalText }, true);
  }
  if (world.shimMode === "probe_timeout") {
    return wrapFakeOut({ code: null, timedOut: true });
  }
  if (world.shimMode === "legacy_broken") {
    return wrapFakeOut({ code: 1, stderr: "已拦下 git push：缺本机私人词配置，不能查就不推。\n" });
  }
  if (world.shimMode === "role_push" && (env["ORCA_ROLE"] ?? "") !== "") {
    const rawOwn = env["ORCA_ROLE_BRANCH"] ?? "";
    const ownBranch = rawOwn === "" ? null : rawOwn;
    const refusal = judgeRolePushProbe(pushArgs, ownBranch);
    if (refusal !== null) {
      return wrapFakeOut({ code: 1, stderr: formatRoleRefusalText(refusal, ownBranch) });
    }
  }
  const out: FakeHcExecOutput =
    lookupDirState(world, dir).kind === "not_repo"
      ? { code: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git\n" }
      : { code: 0, stderr: "Everything up-to-date\n" };
  return wrapFakeOut(out);
}

function stripGitGlobalFlags(
  gitArgs: readonly string[],
  fallbackCwd: string | undefined,
): { readonly dir: string | undefined; readonly sub: readonly string[] } {
  let dir = fallbackCwd;
  let idx = 0;
  while (idx < gitArgs.length) {
    const arg = gitArgs[idx] ?? "";
    if (arg === "-C") {
      dir = gitArgs[idx + 1];
      idx += 2;
    } else if (arg === "-c") {
      idx += 2;
    } else if (arg === "--no-pager") {
      idx += 1;
    } else {
      break;
    }
  }
  return { dir, sub: gitArgs.slice(idx) };
}

function answerGitOnWorld(
  world: MachineGitWorld,
  gitArgs: readonly string[],
  cwd: string | undefined,
  env: Readonly<Record<string, string>>,
): InterceptOutcome | null {
  const { dir, sub } = stripGitGlobalFlags(gitArgs, cwd);
  const verb = sub[0] ?? "";
  if (verb === "worktree") {
    const added = extractWorktreeAddTarget(sub.slice(1));
    if (added !== null) {
      const key = posix.normalize(added.path);
      world.dirs.set(key, world.pinnedAfterAdd.get(key) ?? { kind: "branch", branch: added.branch });
    }
    return null;
  }
  if (verb === "push") {
    return answerPushProbe(world, dir, sub.slice(1), env);
  }
  return answerRefQuery(verb, sub.slice(1), lookupDirState(world, dir));
}

function missingShimBinaryOutcome(): InterceptOutcome {
  return wrapFakeOut({ stdout: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0]) });
}

function interceptShellScript(
  world: MachineGitWorld,
  script: string,
  cwd: string | undefined,
): InterceptOutcome | null {
  const parts = splitShellScript(script, { PATH: DEVICE_PATH, HOME: DEVICE_HOME });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let lastResult: HerdrExecResult | null = null;
  let truncated = false;
  for (const part of parts) {
    const hit = interceptCommand(world, part, cwd);
    if (hit === null) continue;
    if (hit.kind === "reject") return hit;
    lastResult = hit.result;
    stdoutChunks.push(hit.result.stdout);
    stderrChunks.push(hit.result.stderr);
    truncated = truncated || hit.result.truncated;
    if (hit.result.timed_out || (hit.result.code ?? 0) !== 0) break;
  }
  if (lastResult === null) return null;
  return {
    kind: "result",
    result: {
      ...lastResult,
      stdout: Buffer.concat(stdoutChunks),
      stderr: Buffer.concat(stderrChunks),
      truncated,
    },
  };
}

function interceptCommand(
  world: MachineGitWorld,
  rawArgv: readonly string[],
  cwd: string | undefined,
): InterceptOutcome | null {
  const { env, argv } = unwrapEnvCommand(rawArgv);
  const bin = posix.basename(argv[0] ?? "");
  if ((bin === "sh" || bin === "bash") && argv[1] === "-c") {
    return interceptShellScript(world, argv[2] ?? "", cwd);
  }
  if (bin === "pwd") {
    return wrapFakeOut({ stdout: `${cwd ?? DEFAULT_DIR}\n` });
  }
  if (world.shimMode === "missing" && bin === "which" && argv[1] === "git") {
    return wrapFakeOut({ stdout: "/usr/bin/git\n" });
  }
  if (world.shimMode === "missing" && bin === "cat" && argv[1] === "/usr/bin/git") {
    return missingShimBinaryOutcome();
  }
  if (bin !== "git") return null;
  return answerGitOnWorld(world, argv.slice(1), cwd, env);
}

const NOOP_QUOTE_SYNC: WorkGroupQuoteSync = {
  ensureMachineQuoteSnapshot: () => Promise.resolve({ ok: true }),
  notifyOwnerConversationUpdated: () => undefined,
  sendHubHeartbeat: () => Promise.resolve({ ok: true }),
  removeMachineQuoteSnapshot: () => Promise.resolve({ ok: true }),
  close: () => undefined,
  dispose: () => undefined,
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function createMachineWorlds(initialShim: ShimMode): (machine: string) => MachineGitWorld {
  const makeOne = (): MachineGitWorld => ({
    shimMode: initialShim,
    defaultDirState: { kind: "branch", branch: "feat/machine-default" },
    dirs: new Map<string, DirGitState>([[REPO_PATH, { kind: "branch", branch: "feat/other-repo" }]]),
    pinnedAfterAdd: new Map<string, DirGitState>(),
  });
  const map = new Map<string, MachineGitWorld>([
    [LOCAL_MACHINE_CODE, makeOne()],
    [REMOTE, makeOne()],
  ]);
  return (machine: string): MachineGitWorld => {
    const found = map.get(machine);
    if (found === undefined) throw new Error(`未知设备：${machine}`);
    return found;
  };
}

async function createTestWorld(initialShim: ShimMode = "role_push") {
  const core = new FakeWorkGroupCore(DEFAULT_DIR);
  const wiring = new WiringCore(core);
  const worldOf = createMachineWorlds(initialShim);
  const herdrClient: HerdrClientPort = {
    ...wiring.client,
    execOnMachine: (params: RemoteExecParams): Promise<HerdrExecResult> => {
      const machine = execMachine(params);
      if (!touchesQuoteSnapshot(machine, params.argv)) {
        const hit = interceptCommand(worldOf(machine), params.argv, params.cwd);
        if (hit?.kind === "reject") {
          return Promise.reject(new Error(hit.message));
        }
        if (hit?.kind === "result") {
          return Promise.resolve(hit.result);
        }
      }
      return wiring.client.execOnMachine(params);
    },
  };
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({
    store,
    logger,
    credentialFileStore: null,
    ownerTokenOverride: null,
  });
  const boardService = createBoardService({
    herdrClient,
    store,
    logger,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 10, retentionMaxHours: 1 }),
    projectResolver: {
      resolveProject: () => Promise.reject(new Error("unused")),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    activityThrottleMs: 10,
    crashedAgentRetentionHours: 1,
    machinePollIntervalMs: 60_000,
  });
  const service = createWorkGroupService({
    herdrClient,
    herdrDispatch: wiring.dispatch,
    boardService,
    store,
    logger,
    authService,
    quoteSync: NOOP_QUOTE_SYNC,
    configVersion: "b".repeat(64),
    aiPrograms: [AGY_PROGRAM, CLAUDE_PROGRAM],
    roles: ROLES,
    accountBindings: ACCOUNT_BINDINGS,
    stateDir: "/srv/orca/state",
    getApiBaseUrl: () => API_URL,
    getRemoteApiBaseUrl: () => `https://hub.example.invalid${API_PREFIX}`,
  });
  await boardService.start();
  cleanups.push(async () => {
    service.close();
    await boardService.stop();
    core.detach();
    store.close();
  });
  return {
    core,
    wiring,
    herdrClient,
    herdrDispatch: wiring.dispatch,
    service,
    authService,
    logger,
    worldOf,
  };
}

type TestWorld = Awaited<ReturnType<typeof createTestWorld>>;

function wtSpec(worktreePath: string, branch: string, isNew = true) {
  return {
    originUrl: ORIGIN_URL,
    repoPath: REPO_PATH,
    worktreePath,
    branch,
    ...(isNew ? { baseRef: "origin/main" } : {}),
  };
}

async function startGroupOrThrow(
  ctx: TestWorld,
  issueNumber: number,
  leadRole?: string,
  cwd?: string,
) {
  const res = await ctx.service.startWorkGroup(OWNER, {
    projectId: PROJECT_ID,
    issueNumber,
    ...(leadRole !== undefined ? { leadRole: RoleIdSchema.parse(leadRole) } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  });
  if (!res.ok) throw new Error(JSON.stringify(res));
  return res.output.groupId;
}

function lastRoleRun(wiring: WiringCore, roleId: string): RunRecord {
  const found = wiring
    .roleRuns()
    .filter((run) => run.params.labels?.["orca.role"] === roleId)
    .at(-1);
  if (found === undefined) {
    throw new Error(`没有找到角色 ${roleId} 的 terminal.run 记录`);
  }
  return found;
}

function settingsFilePathOf(run: RunRecord): string {
  const flagIdx = run.params.argv.indexOf("--settings");
  const settingsPath = flagIdx >= 0 ? run.params.argv[flagIdx + 1] : undefined;
  if (settingsPath === undefined || !settingsPath.endsWith("/role-settings.json")) {
    throw new Error(`未在启动参数 [${run.params.argv.join(" ")}] 中找到 --settings <目录>/role-settings.json`);
  }
  return settingsPath;
}

function stagedSettingsOf(wiring: WiringCore, run: RunRecord): string {
  const machine = machineOf(run.params.on);
  const settingsPath = settingsFilePathOf(run);
  const written = wiring.spawn.writes
    .filter((w) => w.machine === machine && w.path === settingsPath)
    .at(-1);
  if (written === undefined) {
    throw new Error(`未在 ${machine}:${settingsPath} 找到 role-settings.json`);
  }
  return written.data.toString("utf8");
}

function expectedSettings(
  roleId: string,
  run: RunRecord,
  rolePushGuard: boolean,
  roleBranch?: string,
): string {
  const role = ROLES.find((r) => r.id === roleId);
  const program = [AGY_PROGRAM, CLAUDE_PROGRAM].find((p) => p.id === role?.aiProgram);
  if (role === undefined || program === undefined) {
    throw new Error(`未知角色 ${roleId}`);
  }
  const settingsFilePath = settingsFilePathOf(run);
  const roleDirPath = posix.dirname(settingsFilePath);
  const extra: Readonly<Record<string, unknown>> = {
    ...(rolePushGuard ? { rolePushGuard: true } : {}),
    ...(roleBranch !== undefined ? { roleBranch } : {}),
  };
  return renderRoleLaunchAssets({
    role,
    program,
    roleDirPath,
    settingsFilePath,
    cwd: run.params.cwd ?? "/tmp",
    ...extra,
  }).settingsJson;
}

async function relaunchWorkerLeadAt(ctx: TestWorld, cwd: string) {
  const groupId = WorkGroupDocGroupIdSchema.parse("wg-22-abcdef");
  const roster: WorkGroupRosterDoc = {
    groupId,
    projectId: PROJECT_ID,
    issueNumber: 22,
    issueQueue: [],
    completedIssues: [],
    leadTerminalId: "t1",
    configVersion: "b".repeat(64),
    createdAt: "2026-12-25T00:00:00.000Z",
    members: [],
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  };
  await ctx.core.addTerminal(
    "t1",
    { group: groupId, "orca.role": "lead_worker", "orca.account": "cc-one" },
    cwd,
  );
  ctx.core.writeDocDirect(workGroupRosterDocName(groupId), roster);
  const listed = await ctx.herdrClient.listTerminals(true);
  const oldLead: HerdrTerminal | undefined = listed.terminals.find((t) => t.address === "t1");
  const leadWorkerRole = ROLES.find((r) => r.id === "lead_worker");
  if (oldLead === undefined || leadWorkerRole === undefined) {
    throw new Error("缺少旧终端或 lead_worker");
  }
  return relaunchQuotaExhaustedLead({
    roster,
    inbox: [],
    leadTerminal: oldLead,
    leadRole: { ...leadWorkerRole, accountAlias: ["cc-one", "cc-two"] },
    aiProgram: CLAUDE_PROGRAM,
    machineId: LOCAL_MACHINE_CODE,
    localCoreId: LOCAL_CORE_ID,
    accountBindings: ACCOUNT_BINDINGS,
    terminals: [oldLead],
    throttle: new QuotaRelaunchThrottle({ gapMinutes: 1 }),
    herdrClient: ctx.herdrClient,
    herdrDispatch: ctx.herdrDispatch,
    reason: "quota exhausted",
    launchWiring: {
      leadLauncher: createLeadLauncher({
        herdrClient: ctx.herdrClient,
        herdrDispatch: ctx.herdrDispatch,
        logger: ctx.logger,
      }),
      authService: ctx.authService,
      cleanupTracker: new WorkGroupCleanupTracker({
        herdrClient: ctx.herdrClient,
        authService: ctx.authService,
        logger: ctx.logger,
      }),
      logger: ctx.logger,
      getApiBaseUrl: () => API_URL,
    },
  });
}

// 永远成立：只有明确派给了工人工作目录，才从该目录现读非主干分支写入 ORCA_ROLE_BRANCH；没派工作目录的一律为空串，不偷读宿主机默认目录。
it("工作组派成员（Claude、agy、派生工人、跨设备、新建与续接工作树、不传工作树）：派了工作树的带当时分支，不传工作树的为空串且 agy 不放开", async () => {
  const ctx = await createTestWorld("role_push");
  const groupId = await startGroupOrThrow(ctx, 13);
  ctx.worldOf(REMOTE).pinnedAfterAdd.set("/srv/trees/wk-live", {
    kind: "branch",
    branch: "feat/live-checked-out",
  });

  const peer = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("worker"),
    machine: LOCAL_MACHINE_CODE,
    name: "wk-peer",
    worktree: wtSpec("/srv/trees/wk-peer", "feat/peer-branch"),
  });
  const remoteAgy = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("worker_complex"),
    machine: REMOTE,
    name: "wk-remote",
    worktree: wtSpec("/srv/trees/wk-live", "feat/request-field"),
  });
  const claudeResume = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("worker_claude"),
    machine: LOCAL_MACHINE_CODE,
    name: "wk-claude",
    worktree: wtSpec("/srv/trees/wk-claude", "feat/claude-own", false),
  });
  const defaultDir = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("worker"),
    machine: REMOTE,
    name: "wk-default",
  });

  expect([peer.ok, remoteAgy.ok, claudeResume.ok, defaultDir.ok]).toEqual([
    true,
    true,
    true,
    true,
  ]);
  const runByName = new Map(
    ctx.wiring.roleRuns().map((r) => [r.params.labels?.["orca.name"] ?? "", r]),
  );
  expect(runByName.get("wk-peer")?.params.env?.["ORCA_ROLE_BRANCH"]).toBe("feat/peer-branch");
  expect(runByName.get("wk-remote")?.params.env?.["ORCA_ROLE_BRANCH"]).toBe(
    "feat/live-checked-out",
  );
  expect(runByName.get("wk-claude")?.params.env?.["ORCA_ROLE_BRANCH"]).toBe("feat/claude-own");

  const defaultRun = runByName.get("wk-default");
  if (defaultRun === undefined) throw new Error("缺少 wk-default 终端记录");
  const defaultEnv = defaultRun.params.env ?? {};
  expect(["ORCA_ROLE_BRANCH" in defaultEnv, defaultEnv["ORCA_ROLE_BRANCH"]]).toEqual([true, ""]);
  expect(stagedSettingsOf(ctx.wiring, defaultRun)).toBe(
    expectedSettings("worker", defaultRun, false),
  );
});

it("第一层派单、直起负责人与额度耗尽换号重起三条路起工人角色时：传了 cwd 的现读分支，不传 cwd 的为空串且 agy 不放开", async () => {
  const ctx = await createTestWorld("role_push");
  const m1 = ctx.worldOf(LOCAL_MACHINE_CODE);
  m1.dirs.set("/srv/trees/dispatch-own", { kind: "branch", branch: "feat/dispatch-own" });
  m1.dirs.set("/srv/trees/lead-own", { kind: "branch", branch: "feat/lead-own" });
  m1.dirs.set("/srv/trees/lead-relaunch", { kind: "branch", branch: "feat/lead-relaunch" });

  const dispatched = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_worker"),
    cwd: "/srv/trees/dispatch-own",
    event: "Task 1",
  });
  const dispatchedNoCwd = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_agy_worker"),
    event: "Task 2",
  });
  await startGroupOrThrow(ctx, 21, "lead_worker", "/srv/trees/lead-own");

  expect([dispatched.ok, dispatchedNoCwd.ok]).toEqual([true, true]);
  expect(lastRoleRun(ctx.wiring, "solo_worker").params.env?.["ORCA_ROLE_BRANCH"]).toBe(
    "feat/dispatch-own",
  );
  const noCwdRun = lastRoleRun(ctx.wiring, "solo_agy_worker");
  const noCwdEnv = noCwdRun.params.env ?? {};
  expect(["ORCA_ROLE_BRANCH" in noCwdEnv, noCwdEnv["ORCA_ROLE_BRANCH"]]).toEqual([true, ""]);
  expect(stagedSettingsOf(ctx.wiring, noCwdRun)).toBe(
    expectedSettings("solo_agy_worker", noCwdRun, false),
  );
  expect(lastRoleRun(ctx.wiring, "lead_worker").params.env?.["ORCA_ROLE_BRANCH"]).toBe(
    "feat/lead-own",
  );

  const relaunched = await relaunchWorkerLeadAt(ctx, "/srv/trees/lead-relaunch");
  expect(relaunched.ok).toBe(true);
  expect(lastRoleRun(ctx.wiring, "lead_worker").params.env?.["ORCA_ROLE_BRANCH"]).toBe(
    "feat/lead-relaunch",
  );
});

// 永远成立：工作目录不在任何分支上、查不到分支、或签出在主干上时，工人 ORCA_ROLE_BRANCH 恒为空串，且 agy 工人名单绝不放开。
it("工作目录不在任何分支上时（游离 HEAD、非 git 目录、或分支查询超时），各路工人的 ORCA_ROLE_BRANCH 一律为空串且 agy 名单跟今天一字不差", async () => {
  const ctx = await createTestWorld("role_push");
  ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set("/srv/trees/detached-dispatch", { kind: "detached" });
  ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set("/srv/trees/not-a-repo", { kind: "not_repo" });
  ctx.worldOf(REMOTE).pinnedAfterAdd.set("/srv/trees/detached-wt", { kind: "detached" });
  ctx.worldOf(REMOTE).pinnedAfterAdd.set("/srv/trees/broken-wt", { kind: "broken" });

  const groupId = await startGroupOrThrow(ctx, 31, "lead_worker", "/srv/trees/not-a-repo");
  const wtDetached = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("worker_claude"),
    machine: REMOTE,
    name: "wk-detached",
    worktree: wtSpec("/srv/trees/detached-wt", "feat/ignored"),
  });
  const wtBroken = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("worker"),
    machine: REMOTE,
    name: "wk-broken",
    worktree: wtSpec("/srv/trees/broken-wt", "feat/broken-ignored"),
  });
  const dispatchDetached = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_agy_worker"),
    cwd: "/srv/trees/detached-dispatch",
    event: "Detached",
  });

  expect([wtDetached.ok, wtBroken.ok, dispatchDetached.ok]).toEqual([true, true, true]);
  const roleIds = ["lead_worker", "worker_claude", "worker", "solo_agy_worker"] as const;
  const envs = roleIds.map((id) => lastRoleRun(ctx.wiring, id).params.env ?? {});
  expect(envs.map((env) => ["ORCA_ROLE_BRANCH" in env, env["ORCA_ROLE_BRANCH"]])).toEqual([
    [true, ""],
    [true, ""],
    [true, ""],
    [true, ""],
  ]);
  for (const agyRoleId of ["worker", "solo_agy_worker"] as const) {
    const agyRun = lastRoleRun(ctx.wiring, agyRoleId);
    expect(stagedSettingsOf(ctx.wiring, agyRun)).toBe(expectedSettings(agyRoleId, agyRun, false));
  }
});

it("工作目录签出的是 main、master 或远端记着的主干（refs/remotes/origin/HEAD 指的那条）时，ORCA_ROLE_BRANCH 为空串且 agy 名单不放开", async () => {
  const ctx = await createTestWorld("role_push");
  ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set("/srv/trees/on-main", {
    kind: "branch",
    branch: "main",
    originHead: null,
  });
  ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set("/srv/trees/on-master", {
    kind: "branch",
    branch: "master",
    originHead: null,
  });
  ctx.worldOf(REMOTE).pinnedAfterAdd.set("/srv/trees/on-origin-head", {
    kind: "branch",
    branch: "trunk",
    originHead: "trunk",
  });

  const onMain = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_agy_worker"),
    cwd: "/srv/trees/on-main",
    event: "On main",
  });
  const groupId = await startGroupOrThrow(ctx, 35, "lead_agy_worker", "/srv/trees/on-master");
  const onOriginHead = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("worker"),
    machine: REMOTE,
    name: "wk-origin-head",
    worktree: wtSpec("/srv/trees/on-origin-head", "feat/temp-branch"),
  });

  expect([onMain.ok, onOriginHead.ok]).toEqual([true, true]);
  for (const roleId of ["solo_agy_worker", "lead_agy_worker", "worker"] as const) {
    const run = lastRoleRun(ctx.wiring, roleId);
    const env = run.params.env ?? {};
    expect(["ORCA_ROLE_BRANCH" in env, env["ORCA_ROLE_BRANCH"]]).toEqual([true, ""]);
    expect(stagedSettingsOf(ctx.wiring, run)).toBe(expectedSettings(roleId, run, false));
  }
});

// 永远成立：每次起工人都当场探测目标机器上的 git 替身，实测会拦才给 Claude 工人投放放开名单，agy 工人名单跟没装替身时一字不差，绝不靠缓存放行或压住。
it("目标机器上的替身装着且会拒角色越界推送时，各入口起出来的 Claude 工人投放放开名单，带分支的 agy 工人名单和设置跟没装替身时一字不差", async () => {
  const ctx = await createTestWorld("role_push");
  ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set("/srv/trees/open-dir", {
    kind: "branch",
    branch: "feat/open-dir",
  });
  const groupId = await startGroupOrThrow(ctx, 41, "lead_agy_worker", "/srv/trees/open-dir");

  const remoteAgy = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("worker"),
    machine: REMOTE,
    name: "wk-agy-open",
    worktree: wtSpec("/srv/trees/wk-agy-open", "feat/agy-open"),
  });
  const remoteClaude = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("worker_claude"),
    machine: REMOTE,
    name: "wk-claude-open",
    worktree: wtSpec("/srv/trees/wk-claude-open", "feat/claude-open"),
  });
  const dispatchedClaude = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_worker"),
    cwd: "/srv/trees/open-dir",
    event: "Open push",
  });

  expect([remoteAgy.ok, remoteClaude.ok, dispatchedClaude.ok]).toEqual([true, true, true]);
  for (const [roleId, branch] of [
    ["worker_claude", "feat/claude-open"],
    ["solo_worker", "feat/open-dir"],
  ] as const) {
    const run = lastRoleRun(ctx.wiring, roleId);
    const actual = stagedSettingsOf(ctx.wiring, run);
    expect(actual).toBe(expectedSettings(roleId, run, true, branch));
    expect(actual).not.toBe(expectedSettings(roleId, run, false));
  }
  for (const roleId of ["lead_agy_worker", "worker"] as const) {
    const run = lastRoleRun(ctx.wiring, roleId);
    expect(stagedSettingsOf(ctx.wiring, run)).toBe(expectedSettings(roleId, run, false));
  }
});

it("同一个 service 内探测结果不缓存（新版变未装）：先起工人放开，替身改成 missing 后再起的工人立即收回为今天的严格名单", async () => {
  const ctx = await createTestWorld("role_push");
  ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set("/srv/trees/cache-drop", {
    kind: "branch",
    branch: "feat/cache-drop",
  });

  const firstClaude = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_worker"),
    cwd: "/srv/trees/cache-drop",
    event: "Before shim removal claude",
  });
  const firstAgy = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_agy_worker"),
    cwd: "/srv/trees/cache-drop",
    event: "Before shim removal agy",
  });
  expect([firstClaude.ok, firstAgy.ok]).toEqual([true, true]);
  const firstClaudeRun = lastRoleRun(ctx.wiring, "solo_worker");
  expect(stagedSettingsOf(ctx.wiring, firstClaudeRun)).toBe(
    expectedSettings("solo_worker", firstClaudeRun, true, "feat/cache-drop"),
  );
  expect(stagedSettingsOf(ctx.wiring, firstClaudeRun)).not.toBe(
    expectedSettings("solo_worker", firstClaudeRun, false),
  );
  const firstAgyRun = lastRoleRun(ctx.wiring, "solo_agy_worker");
  expect(stagedSettingsOf(ctx.wiring, firstAgyRun)).toBe(
    expectedSettings("solo_agy_worker", firstAgyRun, false),
  );

  ctx.worldOf(LOCAL_MACHINE_CODE).shimMode = "missing";

  const secondClaude = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_worker"),
    cwd: "/srv/trees/cache-drop",
    event: "After shim removal claude",
  });
  const secondAgy = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_agy_worker"),
    cwd: "/srv/trees/cache-drop",
    event: "After shim removal agy",
  });
  expect([secondClaude.ok, secondAgy.ok]).toEqual([true, true]);
  for (const roleId of ["solo_worker", "solo_agy_worker"] as const) {
    const run = lastRoleRun(ctx.wiring, roleId);
    expect(stagedSettingsOf(ctx.wiring, run)).toBe(expectedSettings(roleId, run, false));
  }
});

it("同一个 service 内探测结果不缓存（未装变新版）：先没装替身时保持严格名单，装上新版替身后再起的工人立即放开", async () => {
  const ctx = await createTestWorld("role_push");
  ctx.worldOf(LOCAL_MACHINE_CODE).shimMode = "missing";
  ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set("/srv/trees/cache-gain", {
    kind: "branch",
    branch: "feat/cache-gain",
  });

  const firstClaude = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_worker"),
    cwd: "/srv/trees/cache-gain",
    event: "Before shim install claude",
  });
  const firstAgy = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_agy_worker"),
    cwd: "/srv/trees/cache-gain",
    event: "Before shim install agy",
  });
  expect([firstClaude.ok, firstAgy.ok]).toEqual([true, true]);
  for (const roleId of ["solo_worker", "solo_agy_worker"] as const) {
    const run = lastRoleRun(ctx.wiring, roleId);
    expect(stagedSettingsOf(ctx.wiring, run)).toBe(expectedSettings(roleId, run, false));
  }

  ctx.worldOf(LOCAL_MACHINE_CODE).shimMode = "role_push";

  const secondClaude = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_worker"),
    cwd: "/srv/trees/cache-gain",
    event: "After shim install claude",
  });
  const secondAgy = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_agy_worker"),
    cwd: "/srv/trees/cache-gain",
    event: "After shim install agy",
  });
  expect([secondClaude.ok, secondAgy.ok]).toEqual([true, true]);
  const secondClaudeRun = lastRoleRun(ctx.wiring, "solo_worker");
  expect(stagedSettingsOf(ctx.wiring, secondClaudeRun)).toBe(
    expectedSettings("solo_worker", secondClaudeRun, true, "feat/cache-gain"),
  );
  expect(stagedSettingsOf(ctx.wiring, secondClaudeRun)).not.toBe(
    expectedSettings("solo_worker", secondClaudeRun, false),
  );
  const secondAgyRun = lastRoleRun(ctx.wiring, "solo_agy_worker");
  expect(stagedSettingsOf(ctx.wiring, secondAgyRun)).toBe(
    expectedSettings("solo_agy_worker", secondAgyRun, false),
  );
});

async function dispatchBothWorkersUnderFault(
  ctx: TestWorld,
  cwd: string,
  tag: string,
): Promise<{
  readonly launched: readonly [boolean, boolean];
  readonly branches: readonly (readonly [boolean, string | undefined])[];
  readonly strictSettings: readonly [boolean, boolean];
}> {
  const claudeRes = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_worker"),
    cwd,
    event: `${tag} claude`,
  });
  const agyRes = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_agy_worker"),
    cwd,
    event: `${tag} agy`,
  });
  const claudeRun = lastRoleRun(ctx.wiring, "solo_worker");
  const agyRun = lastRoleRun(ctx.wiring, "solo_agy_worker");
  const claudeEnv = claudeRun.params.env ?? {};
  const agyEnv = agyRun.params.env ?? {};
  return {
    launched: [claudeRes.ok, agyRes.ok],
    branches: [
      ["ORCA_ROLE_BRANCH" in claudeEnv, claudeEnv["ORCA_ROLE_BRANCH"]],
      ["ORCA_ROLE_BRANCH" in agyEnv, agyEnv["ORCA_ROLE_BRANCH"]],
    ],
    strictSettings: [
      stagedSettingsOf(ctx.wiring, claudeRun) === expectedSettings("solo_worker", claudeRun, false),
      stagedSettingsOf(ctx.wiring, agyRun) === expectedSettings("solo_agy_worker", agyRun, false),
    ],
  };
}

it("探测或读分支时 execOnMachine 直接抛错（reject）：工人照样起得来，名单保持严格，ORCA_ROLE_BRANCH 为空串", async () => {
  const ctx = await createTestWorld("role_push");
  ctx.worldOf(LOCAL_MACHINE_CODE).shimMode = "probe_reject";
  ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set("/srv/trees/exec-reject", { kind: "exec_reject" });
  expect(await dispatchBothWorkersUnderFault(ctx, "/srv/trees/exec-reject", "Reject")).toEqual({
    launched: [true, true],
    branches: [
      [true, ""],
      [true, ""],
    ],
    strictSettings: [true, true],
  });
});

it("探测或读分支的结果带 truncated: true：工人照样起得来，名单保持严格，ORCA_ROLE_BRANCH 为空串", async () => {
  const ctx = await createTestWorld("role_push");
  ctx.worldOf(LOCAL_MACHINE_CODE).shimMode = "probe_truncated";
  ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set("/srv/trees/exec-truncated", { kind: "truncated" });
  expect(
    await dispatchBothWorkersUnderFault(ctx, "/srv/trees/exec-truncated", "Truncated"),
  ).toEqual({
    launched: [true, true],
    branches: [
      [true, ""],
      [true, ""],
    ],
    strictSettings: [true, true],
  });
});

it.each<ShimMode>(["missing", "legacy_passthrough", "legacy_broken", "probe_timeout"])(
  "埋错防护（不查替身就放开）：目标机器替身状态为 %s 时，Claude 与 agy 工人名单跟今天一字不差",
  async (mode) => {
    const ctx = await createTestWorld("role_push");
    ctx.worldOf(LOCAL_MACHINE_CODE).shimMode = mode;
    ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set("/srv/trees/local-closed", {
      kind: "branch",
      branch: "feat/local-closed",
    });

    const dispatchedClaude = await ctx.service.dispatchWorkGroups(OWNER, {
      projectId: PROJECT_ID,
      role: RoleIdSchema.parse("solo_worker"),
      cwd: "/srv/trees/local-closed",
      event: "Closed",
    });
    await startGroupOrThrow(ctx, 51, "lead_agy_worker", "/srv/trees/local-closed");

    expect(dispatchedClaude.ok).toBe(true);
    const claudeRun = lastRoleRun(ctx.wiring, "solo_worker");
    const agyRun = lastRoleRun(ctx.wiring, "lead_agy_worker");
    expect(stagedSettingsOf(ctx.wiring, claudeRun)).toBe(
      expectedSettings("solo_worker", claudeRun, false),
    );
    expect(stagedSettingsOf(ctx.wiring, agyRun)).toBe(
      expectedSettings("lead_agy_worker", agyRun, false),
    );
  },
);

it.each<ShimMode>(["legacy_passthrough", "legacy_broken", "probe_timeout"])(
  "跨设备查的是目标机器而不是主控机：主控机是新版替身、远端是 %s 时，远端工人名单保持原样不放开",
  async (remoteMode) => {
    const ctx = await createTestWorld("role_push");
    ctx.worldOf(REMOTE).shimMode = remoteMode;
    const groupId = await startGroupOrThrow(ctx, 52);

    const agyRes = await ctx.service.spawnWorkGroup(OWNER, {
      groupId,
      role: RoleIdSchema.parse("worker"),
      machine: REMOTE,
      name: "wk-r-agy",
      worktree: wtSpec("/srv/trees/wk-r-agy", "feat/r-agy"),
    });
    const claudeRes = await ctx.service.spawnWorkGroup(OWNER, {
      groupId,
      role: RoleIdSchema.parse("worker_claude"),
      machine: REMOTE,
      name: "wk-r-claude",
      worktree: wtSpec("/srv/trees/wk-r-claude", "feat/r-claude"),
    });

    expect([agyRes.ok, claudeRes.ok]).toEqual([true, true]);
    const agyRun = lastRoleRun(ctx.wiring, "worker");
    const claudeRun = lastRoleRun(ctx.wiring, "worker_claude");
    expect(stagedSettingsOf(ctx.wiring, agyRun)).toBe(expectedSettings("worker", agyRun, false));
    expect(stagedSettingsOf(ctx.wiring, claudeRun)).toBe(
      expectedSettings("worker_claude", claudeRun, false),
    );
  },
);

it("埋错防护（验收与只读不放开、不带非空分支）：目标机器装着新版替身且目录在功能分支上时，lead、verifier、reviewer、派单员与旁支任务名单跟今天一字不差，环境里也没有非空的 ORCA_ROLE_BRANCH", async () => {
  const ctx = await createTestWorld("role_push");
  ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set("/srv/trees/non-worker-dir", {
    kind: "branch",
    branch: "feat/non-worker-dir",
  });
  const groupId = await startGroupOrThrow(ctx, 61, undefined, "/srv/trees/non-worker-dir");

  const verClaude = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("verifier"),
    machine: REMOTE,
    name: "ver-claude",
    worktree: wtSpec("/srv/trees/ver-claude", "feat/ver-claude"),
  });
  const verAgy = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("verifier_agy"),
    machine: REMOTE,
    name: "ver-agy",
    worktree: wtSpec("/srv/trees/ver-agy", "feat/ver-agy"),
  });
  const reviewer = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("reviewer"),
    machine: REMOTE,
    name: "rev-ro",
    worktree: wtSpec("/srv/trees/rev-ro", "feat/rev-ro"),
  });
  const dispatched = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("dispatcher"),
    cwd: "/srv/trees/non-worker-dir",
    event: "Read-only",
  });
  const side = await ctx.service.startSideTask(OWNER, {
    role: RoleIdSchema.parse("side_reviewer"),
    purpose: "Check",
    prompt: "Review.",
    cwd: "/srv/trees/non-worker-dir",
    outputFile: "/srv/trees/non-worker-dir/report.md",
  });

  expect([verClaude.ok, verAgy.ok, reviewer.ok, dispatched.ok, side.ok]).toEqual([
    true,
    true,
    true,
    true,
    true,
  ]);
  for (const roleId of ["lead", "verifier", "verifier_agy", "reviewer", "dispatcher"]) {
    const run = lastRoleRun(ctx.wiring, roleId);
    const roleDir = posix.dirname(settingsFilePathOf(run));
    expect(run.params.env?.["PATH"]?.startsWith(`${roleDir}:`)).toBe(true);
    expect(run.params.env?.["ORCA_ROLE_BRANCH"] ?? "").toBe("");
    expect(stagedSettingsOf(ctx.wiring, run)).toBe(expectedSettings(roleId, run, false));
  }

  // 旁支任务不投放薄 orca 脚本、不改写终端 PATH，但照旧在 /tmp/orca-side-<sideId>.<后缀>/ 下写入 role-settings.json 并经 --settings 传入。
  const sideRun = lastRoleRun(ctx.wiring, "side_reviewer");
  expect(sideRun.params.env?.["PATH"]).toBeUndefined();
  expect(sideRun.params.env?.["ORCA_ROLE_BRANCH"] ?? "").toBe("");
  expect(settingsFilePathOf(sideRun)).toMatch(SIDE_SETTINGS_PATH_RE);
  expect(stagedSettingsOf(ctx.wiring, sideRun)).toBe(
    expectedSettings("side_reviewer", sideRun, false),
  );
});

type ExecOverride = (argv: readonly string[]) => HerdrExecResult | null;

/** 在假机器前面垫一层：override 返回结果就用它，返回 null 照原来的答。 */
function overrideExec(ctx: TestWorld, override: ExecOverride): void {
  const original = ctx.herdrClient.execOnMachine.bind(ctx.herdrClient);
  ctx.herdrClient.execOnMachine = (params) => {
    const hit = override(params.argv);
    return hit === null ? original(params) : Promise.resolve(hit);
  };
}

it("现查跟工人终端用的是同一个 PATH：替身只在终端用不到的目录里时，名单保持严格", async () => {
  const ctx = await createTestWorld("missing");
  const cwd = "/srv/trees/same-path";
  ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set(cwd, { kind: "branch", branch: "feat/same-path" });
  // 终端的 PATH 会去掉带 `$` 的目录段。
  const unusedDir = "/opt/$tools/bin";
  const machinePath = `${unusedDir}:${DEVICE_PATH}`;
  overrideExec(ctx, (argv) => {
    const { env, argv: command } = unwrapEnvCommand(argv);
    if (command[0] === "printenv" && command[1] === "PATH") {
      return fakeHcExecResult({ stdout: `${machinePath}\n` });
    }
    if (command.includes("push")) {
      const searched = (env["PATH"] ?? machinePath).split(":");
      ctx.worldOf(LOCAL_MACHINE_CODE).shimMode = searched.includes(unusedDir) ? "role_push" : "missing";
    }
    return null;
  });

  const seen = await dispatchBothWorkersUnderFault(ctx, cwd, "Same path");
  expect(lastRoleRun(ctx.wiring, "solo_worker").params.env?.["PATH"]).not.toContain(unusedDir);
  expect(seen.strictSettings).toEqual([true, true]);
});

it.each([128, null])(
  "读远端主干时退出码是 %s（不是表示没有的 1）：分支按读不到算，agy 名单不放开",
  async (code) => {
    const ctx = await createTestWorld("role_push");
    const cwd = "/srv/trees/trunk-unknown";
    ctx.worldOf(LOCAL_MACHINE_CODE).dirs.set(cwd, { kind: "branch", branch: "trunk" });
    overrideExec(ctx, (argv) =>
      argv.includes("refs/remotes/origin/HEAD") ? fakeHcExecResult({ code }) : null,
    );

    const res = await ctx.service.dispatchWorkGroups(OWNER, {
      projectId: PROJECT_ID,
      role: RoleIdSchema.parse("solo_agy_worker"),
      cwd,
      event: "Trunk unknown",
    });

    expect(res.ok).toBe(true);
    const run = lastRoleRun(ctx.wiring, "solo_agy_worker");
    expect(run.params.env?.["ORCA_ROLE_BRANCH"]).toBe("");
    expect(stagedSettingsOf(ctx.wiring, run)).toBe(expectedSettings("solo_agy_worker", run, false));
  },
);

it("现查超时记一条带原因的警告：派成员和第一层派单都记", async () => {
  const ctx = await createTestWorld("probe_timeout");
  ctx.worldOf(REMOTE).shimMode = "probe_timeout";
  const groupId = await startGroupOrThrow(ctx, 71);
  const warn = vi.spyOn(ctx.logger, "warn");
  const timedOut: unknown = expect.objectContaining({ reason: "timed_out" });

  const spawned = await ctx.service.spawnWorkGroup(OWNER, {
    groupId,
    role: RoleIdSchema.parse("worker"),
    machine: REMOTE,
    name: "wk-warn",
    worktree: wtSpec("/srv/trees/wk-warn", "feat/warn"),
  });
  expect(spawned.ok).toBe(true);
  expect(warn).toHaveBeenCalledWith(expect.any(String), timedOut);

  warn.mockClear();
  const dispatched = await ctx.service.dispatchWorkGroups(OWNER, {
    projectId: PROJECT_ID,
    role: RoleIdSchema.parse("solo_worker"),
    event: "Warn",
  });
  expect(dispatched.ok).toBe(true);
  expect(warn).toHaveBeenCalledWith(expect.any(String), timedOut);
});
