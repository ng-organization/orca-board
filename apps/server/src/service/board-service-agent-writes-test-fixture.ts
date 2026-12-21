import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  deriveLocalProjectId,
  deriveRemoteProjectId,
  type AgentId,
  type AgentStatus,
  type ProjectSummary,
} from "@orca-board/contract";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrExecResult,
  HerdrListResult,
  HerdrMachineView,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AgentRecordWriteProbe } from "./agent-record-write-probe-test-fixture.ts";
import { HERDR_SEEN_LABEL, HERDR_WHERE_LABEL } from "./board-helpers.ts";
import { createBoardService, type BoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

// #1109 验收用：真实 BoardService + 假 herdrClient + 真实临时 SQLite 文件跑一段「第一次启动」的事件流。
// 三个 AI：本机 t1（换项目、改名、已读轮次变化）、远端 box/t2（已读轮次变化后异常退出）、
// 本机 t3（异常退出后重新活跃、标已读）；中间穿插大量纯 activity / size / title / foreground / 无关标签事件。
// 每一步前后记下 agent_records 这一行的写入次数和 updated_at，交给测试去判。

const T0_MS = Date.parse("2026-12-21T09:00:00.000Z");
export const T1 = AgentIdSchema.parse("m1:t1");
export const T2 = AgentIdSchema.parse("m2:t2");
export const T3 = AgentIdSchema.parse("m1:t3");

const betaRepoId = deriveRemoteProjectId("git@github.com:example/beta.git");
if (betaRepoId === null) throw new Error("expected a valid remote project id");
export const BETA_REPO_ID = betaRepoId;
export const ALPHA: ProjectSummary = {
  kind: "local", id: deriveLocalProjectId(LOCAL_MACHINE_CODE, "/work/alpha"), machineCode: LOCAL_MACHINE_CODE, name: "alpha",
};
export const GAMMA: ProjectSummary = {
  kind: "local", id: deriveLocalProjectId(LOCAL_MACHINE_CODE, "/work/gamma"), machineCode: LOCAL_MACHINE_CODE, name: "gamma",
};
const BETA: ProjectSummary = { kind: "remote_repo", id: BETA_REPO_ID, machineCode: null, name: "beta" };
const PROJECT_BY_CWD: ReadonlyMap<string, ProjectSummary> = new Map<string, ProjectSummary>([
  ["/work/alpha", ALPHA], ["/work/gamma", GAMMA], ["/srv/beta", BETA],
]);

interface Clock { ms: number }

export function createClock(): Clock {
  return { ms: T0_MS };
}

export function boxMachine(state: HerdrMachineView["state"]): HerdrMachineView {
  return { name: "box", target: "ssh-box", id: "uuid-box-1109", host: "box-host", session: "default", version: "0.1.23", state };
}

function claudeTerminal(params: {
  readonly address: string; readonly cwd: string; readonly where: string; readonly turn: number;
  readonly state: "working" | "done" | "idle";
}): HerdrTerminal {
  return {
    address: params.address, name: null, parent: null, labels: { [HERDR_WHERE_LABEL]: params.where },
    argv: ["claude"], cwd: params.cwd, state: "live", created_ms: T0_MS - 3_600_000, title: "claude",
    cols: 120, rows: 40, turn: params.turn, reported: true,
    status: { state: params.state, app: "claude-code", msg: "start" }, status_ms: T0_MS - 60_000,
    foreground: { pid: 4000, name: "claude", argv: ["claude"], cwd: params.cwd },
  };
}

export class FakeHerdrClient implements HerdrClientPort {
  handlers: HerdrClientHandlers | null = null;
  machines: HerdrMachineView[];
  terminals: HerdrTerminal[];
  private seq = 1;

  constructor(machines: HerdrMachineView[], terminals: HerdrTerminal[]) {
    this.machines = machines;
    this.terminals = terminals;
  }

  async start(handlers: HerdrClientHandlers): Promise<void> {
    this.handlers = handlers;
    await handlers.onSnapshot({ source: "initial", seq: this.seq, terminals: this.terminals, machines: this.machines });
  }
  listTerminals(): Promise<HerdrListResult> {
    return Promise.resolve({ terminals: this.terminals, hidden_finished: 0, machines: this.machines });
  }
  listMachines(): Promise<readonly HerdrMachineView[]> {
    return Promise.resolve(this.machines);
  }
  execOnMachine(): Promise<HerdrExecResult> {
    return Promise.resolve(fakeHcExecResult({ ms: 5 }));
  }
  isConnected(): boolean {
    return true;
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  async emit(type: string, terminal: string, data: unknown): Promise<void> {
    if (this.handlers === null) throw new Error("fake herdr client not started");
    this.seq += 1;
    await this.handlers.onEvent({ seq: this.seq, type, terminal, data });
  }
}

function createResolver(notReadyCwds: ReadonlySet<string>): ProjectResolverPort {
  return {
    resolveProject: (input) => {
      if (notReadyCwds.has(input.cwd)) return Promise.reject(new Error("project resolver not ready yet"));
      const project = PROJECT_BY_CWD.get(input.cwd);
      return project === undefined ? Promise.reject(new Error(`unknown cwd ${input.cwd}`)) : Promise.resolve(project);
    },
    lookupRemoteRepo: () => Promise.resolve(null),
    clearCache: () => undefined,
  };
}

export async function startBoard(params: {
  readonly store: StoragePort; readonly herdr: FakeHerdrClient; readonly clock: Clock;
  readonly notReadyCwds?: ReadonlySet<string>;
}): Promise<BoardService> {
  const now = (): Date => new Date(params.clock.ms);
  const service = createBoardService({
    herdrClient: params.herdr, projectResolver: createResolver(params.notReadyCwds ?? new Set()),
    store: params.store,
    eventBus: createBoardEventBus({ store: params.store, retentionMaxEvents: 5000, retentionMaxHours: 24, now }),
    logger: createNoopLogger(), activityThrottleMs: 100, crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000, now,
  });
  await service.start();
  return service;
}

interface AgentView {
  readonly projectId: string;
  readonly projectName: string;
  readonly name: string;
  readonly status: AgentStatus;
  readonly turnSeq: number;
}

export function agentView(service: BoardService, agentId: AgentId): AgentView | null {
  for (const project of service.listAgents({ kind: "owner" }).projects) {
    const agent = project.agents.find((a) => a.id === agentId);
    if (agent !== undefined) {
      return { projectId: project.id, projectName: project.name, name: agent.name, status: agent.status, turnSeq: agent.turnSeq };
    }
  }
  return null;
}

function currentTerminal(service: BoardService, agentId: AgentId): HerdrTerminal {
  const terminal = service.getAgentRuntime(agentId)?.terminal ?? null;
  if (terminal === null) throw new Error(`no runtime terminal for ${agentId}`);
  return terminal;
}

interface WriteStep {
  readonly step: string;
  readonly agentId: AgentId;
  readonly kind: "noop" | "change";
  readonly writesBefore: number;
  readonly writesAfter: number;
  readonly updatedAtBefore: string | null;
  readonly updatedAtAfter: string | null;
}

interface LifeContext {
  readonly probe: AgentRecordWriteProbe;
  readonly clock: Clock;
  readonly herdr: FakeHerdrClient;
  readonly service: BoardService;
  readonly steps: WriteStep[];
}

async function recordStep(
  ctx: LifeContext, step: string, agentId: AgentId, kind: WriteStep["kind"], act: () => Promise<void> | void,
): Promise<void> {
  const writesBefore = ctx.probe.writesFor(agentId);
  const updatedAtBefore = ctx.probe.updatedAtOf(agentId);
  await act();
  ctx.steps.push({
    step, agentId, kind, writesBefore, writesAfter: ctx.probe.writesFor(agentId),
    updatedAtBefore, updatedAtAfter: ctx.probe.updatedAtOf(agentId),
  });
}

async function emitAt(ctx: LifeContext, type: string, address: string, data: unknown): Promise<void> {
  ctx.clock.ms += 1_000;
  await ctx.herdr.emit(type, address, data);
}

function relabel(ctx: LifeContext, address: string, agentId: AgentId, extra: Readonly<Record<string, string>>): Promise<void> {
  return emitAt(ctx, "labels", address, { labels: { ...currentTerminal(ctx.service, agentId).labels, ...extra } });
}

/** 每轮推一条 activity、一条 size、一条 title、一条 foreground（pid 变、cwd 不变）、一条只改无关标签的事件。 */
function pureBurst(ctx: LifeContext, address: string, agentId: AgentId): Promise<void> {
  return recordStep(ctx, `${address} pure activity / size / title / foreground / unrelated label`, agentId, "noop", async () => {
    for (let i = 1; i <= 3; i += 1) {
      const before = currentTerminal(ctx.service, agentId);
      const state = before.status?.state ?? "idle";
      const msg = `${address} step ${String(i)}`;
      await emitAt(ctx, "status", address, { status: { state, app: "claude-code", msg }, status_ms: ctx.clock.ms });
      await emitAt(ctx, "size", address, { cols: 100 + i, rows: 30 + i });
      await emitAt(ctx, "title", address, { title: `claude · step ${String(i)}` });
      const cwd = before.foreground?.cwd ?? before.cwd;
      await emitAt(ctx, "foreground", address, { pid: 5000 + i, name: "claude", argv: ["claude"], cwd });
      await relabel(ctx, address, agentId, { "x.note": String(i) });
    }
  });
}

async function driveT1(ctx: LifeContext): Promise<void> {
  await recordStep(ctx, "t1 project change (cd into gamma)", T1, "change", () =>
    emitAt(ctx, "foreground", "t1", { pid: 6001, name: "claude", argv: ["claude"], cwd: "/work/gamma" }));
  await pureBurst(ctx, "t1", T1);
  await recordStep(ctx, "t1 rename (where -> home page)", T1, "change", () =>
    relabel(ctx, "t1", T1, { [HERDR_WHERE_LABEL]: "home page" }));
  await pureBurst(ctx, "t1", T1);
  await recordStep(ctx, "t1 herdr.seen up to 2", T1, "change", () => relabel(ctx, "t1", T1, { [HERDR_SEEN_LABEL]: "2" }));
  await recordStep(ctx, "t1 herdr.seen down to 1 (unchanged after MAX)", T1, "noop", () =>
    relabel(ctx, "t1", T1, { [HERDR_SEEN_LABEL]: "1" }));
  await pureBurst(ctx, "t1", T1);
  await recordStep(ctx, "t1 markAgentRead up to turn 3", T1, "change", () => {
    ctx.clock.ms += 1_000;
    ctx.service.markAgentRead(T1, 3);
  });
  await pureBurst(ctx, "t1", T1);
}

async function driveT2(ctx: LifeContext): Promise<void> {
  await recordStep(ctx, "box/t2 herdr.seen up to 1", T2, "change", () =>
    relabel(ctx, "box/t2", T2, { [HERDR_SEEN_LABEL]: "1" }));
  await pureBurst(ctx, "box/t2", T2);
  await recordStep(ctx, "box/t2 abnormal exit (crash record kept)", T2, "change", () =>
    emitAt(ctx, "finished", "box/t2", { exit_code: 1, signal: null, reason: "exited", finished_ms: ctx.clock.ms }));
}

async function driveT3(ctx: LifeContext): Promise<void> {
  await recordStep(ctx, "t3 abnormal exit (crash record kept)", T3, "change", () =>
    emitAt(ctx, "finished", "t3", { exit_code: 1, signal: null, reason: "exited", finished_ms: ctx.clock.ms }));
  await recordStep(ctx, "t3 live again (crash state cleared)", T3, "change", () =>
    emitAt(ctx, "restarted", "t3", {
      ...claudeTerminal({ address: "t3", cwd: "/work/alpha", where: "write docs", turn: 2, state: "done" }),
      created_ms: ctx.clock.ms,
    }));
  await pureBurst(ctx, "t3", T3);
  await recordStep(ctx, "t3 markAgentRead (latest turn)", T3, "change", () => {
    ctx.clock.ms += 1_000;
    ctx.service.markAgentRead(T3);
  });
  await pureBurst(ctx, "t3", T3);
}

interface PerAgent<T> {
  readonly t1: T;
  readonly t2: T;
  readonly t3: T;
}

interface FirstLife {
  readonly registrationWrites: PerAgent<number>;
  readonly steps: readonly WriteStep[];
  readonly viewsBeforeStop: PerAgent<AgentView | null>;
  readonly terminalsBeforeStop: PerAgent<HerdrTerminal>;
  readonly crashedAtOfT2: string | null;
}

/** 第一次启动：登记、推事件、逐步记写入次数，最后停掉服务并关掉 store（模拟服务要重启）。 */
export async function runFirstLife(probe: AgentRecordWriteProbe, clock: Clock): Promise<FirstLife> {
  const herdr = new FakeHerdrClient([boxMachine("connected")], [
    claudeTerminal({ address: "t1", cwd: "/work/alpha", where: "fix login", turn: 4, state: "done" }),
    claudeTerminal({ address: "box/t2", cwd: "/srv/beta", where: "run regression", turn: 2, state: "working" }),
    claudeTerminal({ address: "t3", cwd: "/work/alpha", where: "write docs", turn: 1, state: "idle" }),
  ]);
  const service = await startBoard({ store: probe.store, herdr, clock });
  const registrationWrites = { t1: probe.writesFor(T1), t2: probe.writesFor(T2), t3: probe.writesFor(T3) };
  const ctx: LifeContext = { probe, clock, herdr, service, steps: [] };
  await pureBurst(ctx, "t1", T1);
  await pureBurst(ctx, "box/t2", T2);
  await pureBurst(ctx, "t3", T3);
  await driveT1(ctx);
  await driveT2(ctx);
  await driveT3(ctx);
  const viewsBeforeStop = { t1: agentView(service, T1), t2: agentView(service, T2), t3: agentView(service, T3) };
  const terminalsBeforeStop = {
    t1: currentTerminal(service, T1), t2: currentTerminal(service, T2), t3: currentTerminal(service, T3),
  };
  const crashedAtOfT2 = probe.store.getAgentRecord(T2)?.crashedAt ?? null;
  await service.stop();
  probe.store.close();
  return { registrationWrites, steps: ctx.steps, viewsBeforeStop, terminalsBeforeStop, crashedAtOfT2 };
}
