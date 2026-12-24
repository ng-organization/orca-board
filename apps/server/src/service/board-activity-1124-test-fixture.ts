// #1124 验收测试夹具：内存里的假 herdr-core（终端各字段由测试给、可推状态事件与重连快照；
// 共享文档 doc.get / doc.set 与 terminal.send 沿用 #805 假核心），经 createCoreBoardAndWorkGroups 起真看板与工作组服务。
// 编排配置走 loadOrchestrationConfig（本机覆写可带 [limits]），时钟由测试拨（clock.nowMs）。
// 测试只读 boardService.listAgents 的 JSON（按字段名取值），不碰工人内部函数。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  deriveLocalProjectId, deriveRemoteProjectId, parseJson, type ProjectSummary, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { z } from "zod";
import { loadServerConfig } from "../adapters/config.ts";
import type { GithubMergeAdapter } from "../adapters/github-merge.ts";
import type { HerdrClientHandlers, HerdrClientPort, HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { ProcessTreeCpuProbe } from "../adapters/process-cpu-probe.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createCoreBoardAndWorkGroups } from "../server-bootstrap.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createAuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import { createBoardStallJudge, type BoardStallJudgeOptions } from "./board-stall-judgement.part.ts";

export const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
export const MIN = 60_000;
const REPO_CWD = "/work/repo";
export const iso = (ms: number): string => new Date(ms).toISOString();

/** 按字段名读 JSON 对象里的值（不是对象时为 undefined）。 */
export function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

const repoId = deriveRemoteProjectId("git@github.com:acme/widgets.git");
if (repoId === null) throw new Error("expected a valid remote project id");
export const REPO_PROJECT_ID = repoId;

/** 一个已识别的 Claude 终端：默认 3 小时前进入 working、4 小时前创建。 */
export function terminal(address: string, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address, name: address, parent: null, labels: {}, argv: ["claude"], cwd: REPO_CWD,
    state: "live", created_ms: NOW - 240 * MIN, title: "", turn: 1, reported: true,
    status: { state: "working", app: "claude-code", msg: "Reading files" }, status_ms: NOW - 180 * MIN,
    foreground: null, ...patch,
  };
}

export const GROUP = "wg-1124-abc123";

/** 工作组负责人 t1：带组号与 lead 角色标签，3 小时前进入 working 后再没动静。 */
export function leadTerminal(): HerdrTerminal {
  return terminal("t1", { name: "lead-1124", labels: { group: GROUP, "orca.role": "lead", "orca.name": "lead-1124" } });
}

/** 负责人 t1 派出的组内手下，2 分钟前进入当前状态。 */
export function memberTerminal(address: string, name: string, status: HerdrTerminal["status"]): HerdrTerminal {
  return terminal(address, {
    name, parent: "t1", labels: { group: GROUP, "orca.role": "worker", "orca.name": name }, status, status_ms: NOW - 2 * MIN,
  });
}

export function rosterDoc(configVersion: string, members: readonly string[]): WorkGroupRosterDoc {
  return {
    groupId: GROUP, projectId: REPO_PROJECT_ID, issueNumber: 1124, issueQueue: [], completedIssues: [], leadTerminalId: "m1:t1", configVersion,
    createdAt: iso(NOW - 240 * MIN), worktrees: [],
    scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
    members: members.map((address) => ({ terminalId: `m1:${address}`, address, role: "worker", deliveredReportSeq: 0 })),
  };
}

/** 共享文档里放好工作组索引、名册（负责人 m1:t1 + `members`）与 orca-merges 任务表。 */
export function plantGroup(core: SceneCore, configVersion: string, members: readonly string[], tasks: readonly unknown[]): void {
  core.base.writeDocDirect("owg-index", { groups: [GROUP] });
  core.base.writeDocDirect(`owg-${GROUP}`, rosterDoc(configVersion, members));
  core.base.writeDocDirect("orca-merges", { tasks });
}

/** cwd 在 /work/repo 下归到 GitHub 项目 widgets，其余按目录名归本机项目。 */
const RESOLVER: ProjectResolverPort = {
  resolveProject: (input): Promise<ProjectSummary> => Promise.resolve(
    input.cwd.startsWith(REPO_CWD)
      ? { kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: "widgets" }
      : { kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: basename(input.cwd) },
  ),
  lookupRemoteRepo: (projectId) => Promise.resolve(projectId === REPO_PROJECT_ID ? "github.com/acme/widgets" : null),
  clearCache: () => undefined,
};

export class SceneCore {
  readonly base = new FakeWorkGroupCore(REPO_CWD);
  readonly clock = { nowMs: NOW };
  readonly client: HerdrClientPort;
  private readonly terminals = new Map<string, HerdrTerminal>();
  private handlers: HerdrClientHandlers | null = null;
  private seq = 100;

  constructor(terminals: readonly HerdrTerminal[]) {
    for (const t of terminals) this.terminals.set(t.address, t);
    this.client = {
      ...this.base.client,
      start: async (handlers) => {
        this.handlers = handlers;
        await this.reconnect("initial");
      },
      listTerminals: () => Promise.resolve({ terminals: this.list(), hidden_finished: 0, machines: [] }),
      listMachines: () => Promise.resolve([]),
      // 读得到、什么都没停在屏上。读不到屏的 Claude 终端看板不标「已完成待接手」。
      readTerminalScreen: () => Promise.resolve({ text: "", complete: true, how: "plain" }),
    };
  }

  private list(): HerdrTerminal[] {
    return [...this.terminals.values()];
  }

  /** 推一条 status 事实事件（状态或活动文字变化），终端列表同步更新；不给 statusMs 时沿用原 status_ms。 */
  async setStatus(address: string, status: HerdrStatus, statusMs?: number): Promise<void> {
    const existing = this.terminals.get(address);
    if (existing === undefined) throw new Error(`scene has no terminal ${address}`);
    const nextMs = statusMs ?? existing.status_ms ?? null;
    this.terminals.set(address, { ...existing, status, status_ms: nextMs });
    this.seq += 1;
    await this.handlers?.onEvent({ seq: this.seq, type: "status", terminal: address, data: { status, status_ms: nextMs } });
  }

  /** 给终端贴标签（并进原有的）并推一条 labels 事实事件，返回贴好的终端。 */
  async setLabels(address: string, labels: Readonly<Record<string, string>>): Promise<HerdrTerminal> {
    const existing = this.terminals.get(address);
    if (existing === undefined) throw new Error(`scene has no terminal ${address}`);
    const next = { ...existing, labels: { ...existing.labels, ...labels } };
    this.terminals.set(address, next);
    this.seq += 1;
    await this.handlers?.onEvent({ seq: this.seq, type: "labels", terminal: address, data: { labels: next.labels, record: next } });
    return next;
  }

  /** 推一份快照（内容与当前终端列表一致，没有任何变化）。 */
  async reconnect(source: "initial" | "reconnect" = "reconnect"): Promise<void> {
    this.seq += 1;
    await this.handlers?.onSnapshot({
      source, seq: this.seq, terminals: this.list(), machines: [], localCore: { id: "hub-core-id", name: "hub-core" },
    });
  }
}

export type StallRoundsOptions = Omit<BoardStallJudgeOptions, "knownCommands" | "logger"> &
  Pick<Parameters<typeof createBoardStallJudge>[0], "boardService">;

export interface StallRounds {
  /** 等手上那一轮做完，再判一轮。 */
  readonly runRound: () => Promise<void>;
  /** 停掉定时判定；哪一轮出过错就在这里抛出来。 */
  readonly stop: () => Promise<void>;
}

/** 假终端背后没有真进程；量真进程树会把跑测试的进程自己当成「后台在用 CPU」。 */
const IDLE_CPU: ProcessTreeCpuProbe = {
  sample: (roots) => Promise.resolve(roots.map(() => ({ active: false, summary: "test: idle", processes: [] }))),
};

/**
 * 「停住」和提示框的结论由判定插件每轮交给看板。只起看板服务的测试在这里照插件的做法接上：定时判一轮，
 * 上一轮没完就跳过（假时钟一次拨一小时时不会堆起几千轮）。出错要抛出来，不然「没标停住」的断言会因为根本没判而通过。
 */
export function driveStallRounds(options: StallRoundsOptions, everyMs: number): StallRounds {
  const judge = createBoardStallJudge({ cpuProbe: IDLE_CPU, ...options, knownCommands: [], logger: createNoopLogger() });
  let inFlight: Promise<void> | null = null;
  const failures: unknown[] = [];
  const begin = (): Promise<void> => {
    inFlight = judge.runRound()
      .catch((err: unknown) => { failures.push(err); })
      .finally(() => { inFlight = null; });
    return inFlight;
  };
  const timer = setInterval(() => {
    if (inFlight === null) begin().catch((err: unknown) => { failures.push(err); });
  }, everyMs);
  return {
    async runRound() {
      await inFlight;
      await begin();
    },
    async stop() {
      clearInterval(timer);
      await inFlight;
      if (failures.length > 0) throw new AggregateError(failures, "stall judgement round failed");
    },
  };
}

export interface SceneOptions {
  /** 本机编排覆写（如 `[limits]\nstall_minutes = 45`）。 */
  readonly toml?: string;
  readonly githubMergeAdapter?: GithubMergeAdapter;
  /** 只有标签时，占位进收件箱后等多久才叫醒负责人（毫秒）。 */
  readonly reportLabelWakeDelayMs?: number;
  /** 起服务前、读完编排配置后调用（拿当前配置版本写共享文档）。 */
  readonly beforeStart?: (configVersion: string) => void;
}

const cleanups: (() => void | Promise<void>)[] = [];

export async function stopScenes(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export async function bootScene(core: SceneCore, opts: SceneOptions = {}): Promise<BoardService> {
  return (await bootSceneServices(core, opts)).boardService;
}

/** 同 bootScene，另外给出工作组服务：测试要真的报做完、加单时用。 */
export async function bootSceneServices(
  core: SceneCore, opts: SceneOptions = {},
): Promise<Pick<ReturnType<typeof createCoreBoardAndWorkGroups>, "boardService" | "workGroupService">> {
  const root = mkdtempSync(join(tmpdir(), "orca-1124-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  authService.ensureOwnerToken();
  const orchestration = await loadOrchestrationConfig({ localOverrideToml: `${opts.toml ?? ""}\n` });
  opts.beforeStart?.(orchestration.version);
  const { boardService, workGroupService } = createCoreBoardAndWorkGroups({
    config: loadServerConfig({ homeDir: root, env: { HOME: root } }), orchestration, getOrchestration: () => orchestration,
    herdrClient: core.client, herdrDispatch: core.base.dispatch, projectResolver: RESOLVER,
    store, authService, getApiBaseUrl: () => "http://127.0.0.1:9/api", getRemoteApiBaseUrl: () => null,
    allowInsecureRemoteSpawnUrl: true, logger, homeOpt: { homeDir: root }, nowOpt: { now: () => new Date(core.clock.nowMs) },
    ...(opts.githubMergeAdapter !== undefined ? { githubMergeAdapter: opts.githubMergeAdapter, mergePollIntervalMs: 25 } : {}),
    ...(opts.reportLabelWakeDelayMs !== undefined ? { reportLabelWakeDelayMs: opts.reportLabelWakeDelayMs } : {}),
  });
  cleanups.push(async () => { workGroupService.close(); await boardService.stop(); store.close(); });
  await boardService.start();
  const rounds = driveStallRounds({
    herdrClient: core.client, boardService, store,
    getOrchestration: () => Promise.resolve(orchestration), now: () => new Date(core.clock.nowMs),
  }, 25);
  cleanups.push(rounds.stop);
  await rounds.runRound();
  return { boardService, workGroupService };
}

const AgentJsonSchema = z.looseObject({
  id: z.string(), terminalId: z.string(), name: z.string(), status: z.string(), statusSince: z.string(),
  activity: z.string().nullable(),
});
export type AgentJson = z.infer<typeof AgentJsonSchema>;
const ProjectJsonSchema = z.looseObject({ id: z.string(), name: z.string(), agents: z.array(AgentJsonSchema) });
const SnapshotJsonSchema = z.looseObject({ projects: z.array(ProjectJsonSchema) });
export type ProjectJson = z.infer<typeof ProjectJsonSchema>;

/** 交办人看到的看板快照（经 JSON 往返，和接口返回的一样）。 */
export function snapshotProjects(board: BoardService): readonly ProjectJson[] {
  return parseJson(JSON.stringify(board.listAgents({ kind: "owner" })), SnapshotJsonSchema).projects;
}

/** 快照里终端 `address`（主控机 m1）对应的 AI；不在快照里时报错。 */
export function agentOf(board: BoardService, address: string): AgentJson {
  const found = snapshotProjects(board).flatMap((p) => p.agents).find((a) => a.terminalId === `m1:${address}`);
  if (found === undefined) throw new Error(`snapshot has no agent for terminal m1:${address}`);
  return found;
}

/** AI 的 waitingOn.kind（没有 waitingOn 时为 null）。 */
export function waitingKindOf(agent: AgentJson): unknown {
  return field(agent["waitingOn"], "kind") ?? null;
}
