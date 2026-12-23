// 「换了编排配置不用重启后台」的测试夹具：两份真 TOML（经真的 loadOrchestrationConfig 加载）、一个能中途换掉的「当前配置」、
// 以及用假 herdr-core（#805 + #910 两层）和内存 SQLite 搭起来的后台服务。不起真子进程、不连外网。
//
// 约定的接口（工人照此实现，只在这里和 orchestration-config-holder.test.ts 开头写）：
// - 各服务的创建参数多一个可选项 getOrchestration，用时现取：
//     createWorkGroupService({ ..., getOrchestration?: () => LiveOrchestrationTables })
//     createQuestionService({ ..., getOrchestration?: () => Pick<LiveOrchestrationTables, "roles"> })
//     createQuotaService({ ..., getOrchestration?: () => Pick<LiveOrchestrationTables, "accountBindings"> })
//     createCoreBoardAndWorkGroups({ ..., orchestration, getOrchestration? })：原样转给工作组服务。
//   巡检由工作组服务自己创建，怎么把当前配置交给它由工人定，测试只经 waitAllWorkGroups 看结果。
// - 传了 getOrchestration 就以它为准，原来的 configVersion / roles / aiPrograms / workflow / accountBindings 不再看；
//   没传就照旧用那几项（现有测试都不传，行为不变）。这里两样都传，静态那几项永远是启动时的旧配置。
// - 一次操作只取一次：操作开头取到哪一份，就用到这次操作结束；巡检是每一轮开头取一次。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, DEFAULT_ORCHESTRATION_LIMITS, ProjectIdSchema, type Identity } from "@orca-board/contract";
import { loadOrchestrationConfig, type LoadedOrchestrationConfig } from "@orca-board/host-runtime";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { createAuthService, type AuthService } from "../service/auth-service.ts";
import { createBoardService, type BoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createWorkGroupService, type WorkGroupService } from "../service/work-group-service.ts";
import { FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";
import type { RunRecord } from "./work-groups-855-core-test-fixture.ts";
import { LOCAL_CORE_ID, WiringCore } from "./work-groups-910-core-test-fixture.ts";

export const OWNER: Identity = { kind: "owner" };
export const LIVE_PROJECT = ProjectIdSchema.parse("repo:0123456789abcdef");
export const LIVE_API_BASE = ["http", "://", "127.0.0.1:47821", API_PREFIX].join("");
/** 巡检的定时器在测试里不许自己响，只由测试触发。 */
const PATROL_NEVER_SECONDS = 86_400;

const SWITCHED_ROLES = ["lead", "worker", "dispatcher", "researcher"] as const;

function accountBinding(alias: string, adapter: string, ref: string): string {
  return ["[[account_bindings]]", `machine_id = "${LOCAL_CORE_ID}"`, `account_alias = "${alias}"`, `adapter = "${adapter}"`, `account_ref = "${ref}"`].join("\n");
}

const AGY_MODELS = '[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]';

/** 启动时那份：几个角色都用 agy，账号 acct-old 对应换号工具里的 1 号。 */
export const OLD_TOML = [
  AGY_MODELS,
  ...SWITCHED_ROLES.map((id) => `[roles.${id}]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\naccount_alias = "acct-old"`),
  accountBinding("acct-old", "agy_swap", "1"),
].join("\n");

/** 换上的那份：四张表全变。acct-old 还在，但改对应 9 号，用来看账号表是从哪一份取的。 */
export const NEW_TOML = [
  AGY_MODELS,
  '[ai_programs.extra_ai]\nmode = "cli"\nadapter = "custom"\ncommand = ["extra-ai"]\nstatus_reporting = "unknown"\nmodel_vendor_rules = { claude = "anthropic" }',
  ...SWITCHED_ROLES.map((id) => `[roles.${id}]\nai_program = "claude_code"\nmodel = "claude-opus-5-5"\naccount_alias = "acct-new"`),
  '[roles.captain]\nlayer = 1\ndisplay_name = "Captain"\nsummary = "Only exists in the new config."\ninvocation = "cli"\nai_program = "claude_code"\nmodel = "claude-opus-5-5"\ncan_spawn_children = true\ntool_policy = "read_only"',
  '[workflow.collect]\nchecks = ["model_id_available"]',
  accountBinding("acct-new", "cswap", "2"),
  accountBinding("acct-old", "agy_swap", "9"),
].join("\n");

/** 起出来的终端用的 AI 程序、模型、账号短名，以及命令里真正跑的换号工具和号。 */
export interface LaunchView {
  readonly program: string | undefined;
  readonly model: string | undefined;
  readonly account: string | undefined;
  readonly accountCommand: string;
}

export const OLD_LAUNCH: LaunchView = { program: "agy", model: "gemini-4-neon-high", account: "acct-old", accountCommand: "agy-swap run 1" };
export const NEW_LAUNCH: LaunchView = { program: "claude_code", model: "claude-opus-5-5", account: "acct-new", accountCommand: "cswap run 2" };

function launchView(run: RunRecord): LaunchView {
  const labels = run.params.labels ?? {};
  return {
    program: labels["orca.provider"], model: labels["orca.model"], account: labels["orca.account"],
    accountCommand: run.params.argv.slice(0, 3).join(" "),
  };
}

export interface LiveConfig {
  current: LoadedOrchestrationConfig;
  readonly initial: LoadedOrchestrationConfig;
  readonly next: LoadedOrchestrationConfig;
}

export async function loadLiveConfig(oldToml: string = OLD_TOML, newToml: string = NEW_TOML): Promise<LiveConfig> {
  const initial = await loadOrchestrationConfig({ localOverrideToml: oldToml });
  const next = await loadOrchestrationConfig({ localOverrideToml: newToml });
  return { current: initial, initial, next };
}

export interface Gate {
  readonly promise: Promise<void>;
  readonly open: () => void;
}

export function createGate(): Gate {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return { promise: promise.then(() => undefined), open: () => { resolve(undefined); } };
}

export interface HeldCall {
  /** 后台已经发出这次调用、正停在里面。 */
  readonly entered: Promise<void>;
  readonly release: () => void;
}

/** 在 herdr 端口外包一层：holdNext 之后的第一次列终端或在设备上跑命令会停住，直到 release。 */
export function holdableClient(inner: HerdrClientPort): { readonly client: HerdrClientPort; readonly holdNext: () => HeldCall } {
  let armed: { readonly entered: Gate; readonly released: Gate } | null = null;
  const pause = async (): Promise<void> => {
    const held = armed;
    if (held === null) return;
    armed = null;
    held.entered.open();
    await held.released.promise;
  };
  return {
    client: {
      ...inner,
      listTerminals: async (all) => { await pause(); return inner.listTerminals(all); },
      execOnMachine: async (params) => { await pause(); return inner.execOnMachine(params); },
    },
    holdNext: () => {
      const held = { entered: createGate(), released: createGate() };
      armed = held;
      return { entered: held.entered.promise, release: held.released.open };
    },
  };
}

const cleanups: (() => Promise<void> | void)[] = [];

export async function runLiveConfigCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export function onLiveConfigCleanup(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

export function makeLiveTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-live-config-"));
  onLiveConfigCleanup(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

export const OTHER_PROJECT_RESOLVER: ProjectResolverPort = {
  resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
  lookupRemoteRepo: () => Promise.resolve(null),
  clearCache: () => undefined,
};

export interface LiveBoard {
  readonly logger: ServerLogger;
  readonly store: StoragePort;
  readonly authService: AuthService;
  readonly boardService: BoardService;
}

/** 内存 SQLite、凭证服务和看板服务，接在给定的假 herdr-core 上。 */
export async function startLiveBoard(core: FakeWorkGroupCore, client: HerdrClientPort): Promise<LiveBoard> {
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  authService.ensureOwnerToken();
  const boardService = createBoardService({
    herdrClient: client, projectResolver: OTHER_PROJECT_RESOLVER, store, logger,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1 }),
    activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  onLiveConfigCleanup(async () => { await boardService.stop(); core.detach(); store.close(); });
  return { logger, store, authService, boardService };
}

type HerdrPorts = Pick<WiringCore, "client" | "dispatch">;

/** 只创建一次的工作组服务，读 live.current；静态参数永远是启动时那份。 */
export async function createLiveWorkGroupService(
  core: FakeWorkGroupCore, ports: HerdrPorts, live: LiveConfig, now?: () => Date,
): Promise<WorkGroupService> {
  const board = await startLiveBoard(core, ports.client);
  const service = createWorkGroupService({
    herdrClient: ports.client, herdrDispatch: ports.dispatch, boardService: board.boardService, store: board.store,
    configVersion: live.initial.version, roles: live.initial.roles, aiPrograms: live.initial.aiPrograms,
    workflow: live.initial.workflow, accountBindings: live.initial.accountBindings,
    getOrchestration: () => live.current,
    supervisorLimits: { ...DEFAULT_ORCHESTRATION_LIMITS, supervisorIntervalSeconds: PATROL_NEVER_SECONDS },
    authService: board.authService, stateDir: "/srv/orca-state", getApiBaseUrl: () => LIVE_API_BASE,
    allowInsecureRemoteSpawnUrl: true, logger: board.logger, ...(now !== undefined ? { now } : {}),
  });
  onLiveConfigCleanup(() => { service.close(); });
  return service;
}

export interface LiveWorkGroups {
  readonly core: FakeWorkGroupCore;
  readonly wiring: WiringCore;
  readonly service: WorkGroupService;
  readonly holdNext: () => HeldCall;
  /** 某个角色起过的终端，按先后。 */
  readonly launches: (role: string) => readonly LaunchView[];
}

export async function setupLiveWorkGroups(live: LiveConfig): Promise<LiveWorkGroups> {
  const core = new FakeWorkGroupCore("/tmp/orca-live-config-work");
  await core.addTerminal("m1:t1");
  const wiring = new WiringCore(core);
  const held = holdableClient(wiring.client);
  const service = await createLiveWorkGroupService(core, { client: held.client, dispatch: wiring.dispatch }, live);
  return {
    core, wiring, service, holdNext: held.holdNext,
    launches: (role) =>
      wiring.roleRuns().filter((run) => run.params.labels?.["orca.role"] === role).map(launchView),
  };
}
