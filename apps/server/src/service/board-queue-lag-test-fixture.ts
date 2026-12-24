// board-queue-lag.* 几份测试共用的造法：真看板 + 假 herdr-core（在 #1109 的 FakeHerdrClient 上加两样：
// 远程命令「过多久才回」、改标签），AI 终端沿用 #1124 的 terminal()，时间全用假时钟推。
// 远程命令默认只管多久回、回的内容是空的，不认命令格式；要真内容的测试自己给 respond（见 integration 那份）。
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  AgentIdSchema, ConversationSessionIdSchema, deriveLocalProjectId, type AgentSummary, type Segment5BoardEvent,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { vi } from "vitest";
import type { SessionLocateResult, SessionLocatorPort } from "../adapters/conversation-types.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrExecResult, HerdrMachineView, HerdrReadResult, HerdrSetTerminalLabelsParams, HerdrStatus, HerdrTerminal, RemoteExecParams,
} from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { MIN, NOW, driveStallRounds, iso, terminal, type StallRounds } from "./board-activity-1124-test-fixture.ts";
import { FakeHerdrClient, boxMachine } from "./board-service-agent-writes-test-fixture.ts";
import { createBoardService, type BoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

/** 查一轮的间隔：产品默认值，写死在这里，不读任何配置。 */
export const POLL_MS = 5_000;
/** 状态变化最晚多久要写出去。 */
export const PROMPT_MS = 1_000;
/** 量晚了多少时最多等这么久，再久就按「没写出来」算。 */
const LAG_CAP_MS = 300_000;
const STEP_MS = 100;
const QUIET_TURNS = 3;

/** 一直不回的远程读。 */
export const NEVER = Number.POSITIVE_INFINITY;
export const BOX = boxMachine("connected");
/** 第二台远端机器。 */
export const BOX_B: HerdrMachineView = { ...BOX, name: "box-b", target: "ssh-box-b", id: "uuid-box-b", host: "box-b-host" };

interface PendingRead { readonly machine: string; readonly startedMs: number; readonly finish: () => void }

export interface RemoteReadRecord {
  readonly machine: string;
  readonly atMs: number;
  readonly stdoutBytes: number;
}

export class LagCore extends FakeHerdrClient {
  /** 每台机器一次远程命令要多久才回；没列出的当场回。改了马上对在等的也生效。 */
  readonly readDelayMs = new Map<string, number>();
  readonly reads: RemoteReadRecord[] = [];
  respond: (params: RemoteExecParams) => HerdrExecResult = () => fakeHcExecResult();
  private readonly waiting = new Set<PendingRead>();
  private readonly deliveries: Promise<void>[] = [];

  /** 读得到、什么都没停在屏上。读不到屏的 Claude 终端看板不标「已完成待接手」。 */
  readTerminalScreen = (): Promise<HerdrReadResult> => Promise.resolve({ text: "", complete: true, how: "plain" });

  override execOnMachine(params?: RemoteExecParams): Promise<HerdrExecResult> {
    if (params === undefined) return super.execOnMachine();
    return new Promise<HerdrExecResult>((resolve) => {
      const startedMs = Date.now();
      const read: PendingRead = {
        machine: params.machineName, startedMs,
        finish: () => {
          this.waiting.delete(read);
          const result = this.respond(params);
          this.reads.push({ machine: params.machineName, atMs: startedMs, stdoutBytes: result.stdout.length });
          resolve(result);
        },
      };
      this.waiting.add(read);
      this.finishDueReads();
    });
  }

  /** 到点的远程命令现在回。 */
  finishDueReads(): void {
    for (const read of [...this.waiting]) {
      if (Date.now() - read.startedMs >= (this.readDelayMs.get(read.machine) ?? 0)) read.finish();
    }
  }

  setTerminalLabels(params: HerdrSetTerminalLabelsParams): Promise<HerdrTerminal> {
    const current = this.find(params.terminal);
    return Promise.resolve(this.replace({ ...current, labels: { ...current.labels, ...params.labels } }));
  }

  setStatus(address: string, status: HerdrStatus): void {
    this.replace({ ...this.find(address), status, status_ms: Date.now() });
    this.push("status", address, { status, status_ms: Date.now() });
  }

  setLabels(address: string, labels: Readonly<Record<string, string>>): void {
    const next = this.replace({ ...this.find(address), labels: { ...labels } });
    this.push("labels", address, { labels: next.labels });
  }

  open(record: HerdrTerminal): void {
    this.terminals.push(record);
    this.push("created", record.address, record);
  }

  /** 正常退出（退出码 0），并从终端列表里消失。 */
  shut(address: string): void {
    this.terminals = this.terminals.filter((t) => t.address !== address);
    this.push("finished", address, { exit_code: 0, signal: null, reason: "exited", finished_ms: Date.now() });
  }

  /** 重连：把当前终端列表和机器状态整份推一遍。 */
  resync(): void {
    const { handlers, terminals, machines } = this;
    this.deliveries.push(Promise.resolve(handlers?.onSnapshot({ source: "reconnect", seq: 10_000, terminals, machines })));
  }

  /** 推出去的事件都被看板收完（收尾时用，漏掉的报错在这里冒出来）。 */
  async delivered(): Promise<void> { await Promise.all(this.deliveries); }

  private push(type: string, address: string, data: unknown): void {
    this.deliveries.push(this.emit(type, address, data));
  }

  private find(address: string): HerdrTerminal {
    const found = this.terminals.find((t) => t.address === address);
    if (found === undefined) throw new Error(`fake core has no terminal ${address}`);
    return found;
  }

  private replace(next: HerdrTerminal): HerdrTerminal {
    this.terminals = this.terminals.map((t) => (t.address === next.address ? next : t));
    return next;
  }
}

/** 一道门：关上以后，等在门口的都停住，开了才放行。 */
class Gate {
  private readonly shutKeys = new Map<string, { readonly opened: Promise<void>; readonly open: () => void }>();

  shut(key: string): void {
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    this.shutKeys.set(key, { opened, open });
  }

  open(key: string): void {
    this.shutKeys.get(key)?.open();
    this.shutKeys.delete(key);
  }

  openAll(): void { for (const key of [...this.shutKeys.keys()]) this.open(key); }
  async pass(key: string): Promise<void> { await this.shutKeys.get(key)?.opened; }
}

export const cwdOf = (address: string): string => `/work/${address}`;

/** 正在干活的 Claude：每个 AI 一个自己的目录；默认 3 小时前开始干活。 */
export function worker(address: string, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return terminal(address, { cwd: cwdOf(address), ...patch });
}

export const DONE: HerdrStatus = { state: "done", app: "claude-code", msg: "Finished" };

/** 往对话文件末尾加一条 `atMs` 时刻的记录，文件修改时间也拨到那一刻。 */
export function writeRecord(filePath: string, atMs: number, text = "step"): void {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify({ type: "assistant", timestamp: iso(atMs), text })}\n`);
  utimesSync(filePath, atMs / 1_000, atMs / 1_000);
}

const cleanups: (() => void | Promise<void>)[] = [];

export function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-queue-lag-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

export function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"], now: NOW });
}

export async function stopScenes(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
  vi.useRealTimers();
}

/** 时钟不动，让已经排着的异步活（含本机读文件）全部跑完。 */
export async function settle(): Promise<void> {
  let quietTurns = 0;
  while (quietTurns < QUIET_TURNS) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    const readingFiles = process.getActiveResourcesInfo().some((kind) => kind.startsWith("FSReq") || kind === "CloseReq");
    quietTurns = readingFiles ? 0 : quietTurns + 1;
  }
}

export interface LagScene {
  readonly core: LagCore;
  readonly board: BoardService;
  /** 这个看板用的库，判定要从里面认 AI。 */
  readonly store: StoragePort;
  /** 看板推给页面的事件，按先后。 */
  readonly events: Segment5BoardEvent[];
  /** 按工作目录卡住「认项目」（跑 git）：状态更新那条队会停在这一步。 */
  readonly projectGate: Gate;
  /** 按工作目录卡住「找对话文件」：等于这个 AI 的对话还没读完。 */
  readonly locateGate: Gate;
}

export interface LagSceneOptions {
  readonly core: LagCore;
  /** 工作目录 → 对话文件；没列出的找不到对话文件。 */
  readonly files?: ReadonlyMap<string, string>;
  readonly logger?: ServerLogger;
}

function createLocator(files: ReadonlyMap<string, string>, gate: Gate): SessionLocatorPort {
  return {
    locate: async (target): Promise<SessionLocateResult> => {
      await gate.pass(target.cwd);
      const filePath = files.get(target.cwd);
      if (filePath === undefined) return { kind: "empty" };
      const sessionId = ConversationSessionIdSchema.parse(basename(target.cwd));
      return { kind: "located", session: { provider: target.provider, sessionId, filePath, fullFilePath: null, fileExists: true } };
    },
  };
}

/** 造好看板，还没启动。 */
export function createLagScene(options: LagSceneOptions): LagScene {
  const { core } = options;
  const projectGate = new Gate();
  const locateGate = new Gate();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const board = createBoardService({
    herdrClient: core, store, logger: options.logger ?? createNoopLogger(),
    projectResolver: {
      resolveProject: async ({ machineCode, cwd }) => {
        await projectGate.pass(cwd);
        return { kind: "local", id: deriveLocalProjectId(machineCode, "/work"), machineCode, name: "work" };
      },
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 5_000, retentionMaxHours: 24 }),
    sessionLocator: createLocator(options.files ?? new Map(), locateGate),
    activityThrottleMs: 0, crashedAgentRetentionHours: 24, machinePollIntervalMs: POLL_MS,
  });
  const scene: LagScene = { core, board, store, events: [], projectGate, locateGate };
  cleanups.push(async () => {
    core.readDelayMs.clear();
    core.finishDueReads();
    for (const gate of [projectGate, locateGate]) gate.openAll();
    await board.stop();
    await core.delivered();
    store.close();
  });
  return scene;
}

/** 启动看板、接上定时判定并开始收事件；不等启动做完，由测试推时钟。 */
export function startScene(scene: LagScene): void {
  const orchestration = loadOrchestrationConfig({ localOverrideToml: "\n" });
  let rounds: StallRounds | null = null;
  cleanups.push(async () => { await rounds?.stop(); });
  // 和服务器里一样：看板启动完，判定插件才起，它的定时器排在看板自己的后面。
  const started = scene.board.start().then(async () => {
    rounds = driveStallRounds({
      herdrClient: scene.core, boardService: scene.board, store: scene.store,
      getOrchestration: () => orchestration, now: () => new Date(),
    }, POLL_MS);
    await rounds.runRound();
  });
  const collecting = (async () => {
    for await (const event of scene.board.subscribeEvents(undefined)) scene.events.push(event);
  })();
  cleanups.unshift(async () => { await started; await collecting; });
}

/** 时钟往前走 `ms`，每 0.1 秒停一下，把到点的远程命令和排着的异步活跑完。 */
export async function runFor(scene: LagScene, ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += STEP_MS) {
    vi.advanceTimersByTime(STEP_MS);
    scene.core.finishDueReads();
    await settle();
  }
}

/** 从现在起过多久 `seen` 才成立（毫秒，精确到 0.1 秒）；超过 5 分钟就停在 5 分钟。 */
export async function lagUntil(scene: LagScene, seen: () => boolean): Promise<number> {
  await settle();
  let lagMs = 0;
  while (!seen() && lagMs < LAG_CAP_MS) {
    await runFor(scene, STEP_MS);
    lagMs += STEP_MS;
  }
  return lagMs;
}

/** 看板列表里这个编号（如 m1:t1）的 AI。 */
export function listed(scene: LagScene, id: string): AgentSummary | undefined {
  const agentId = AgentIdSchema.parse(id);
  return scene.board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents).find((a) => a.id === agentId);
}

/** 本机 `perMachine` 个加 box 上 `perMachine` 个，都在干活，都有对话文件；返回终端和对话文件。 */
export function twoMachines(perMachine: number): { readonly terminals: HerdrTerminal[]; readonly files: Map<string, string> } {
  const root = makeTempDir();
  const numbers = [...Array(perMachine).keys()].map((i) => String(i + 1));
  const addresses = [...numbers.map((n) => `t${n}`), ...numbers.map((n) => `box/t${n}`)];
  const files = new Map(addresses.map((a) => [cwdOf(a), join(root, `${a}.jsonl`)]));
  for (const file of files.values()) writeRecord(file, NOW - MIN);
  return { terminals: addresses.map((a) => worker(a)), files };
}
