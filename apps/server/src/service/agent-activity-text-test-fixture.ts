// 看板左栏名字下面那行小字的验收夹具：一份各家 AI 程序的状态样本，加一个能一轮一轮喂的场景。
// 看板服务、假 herdr-core 都用 board-service-agent-writes-test-fixture.ts 现成的，这里只管「喂什么、按什么顺序喂」。
//
// 事件顺序照 herdr-core 真实的来：
//   - 轮次（turn）在状态每次离开 working 时加一，所以加一表示一轮结束，不表示新一轮开始；
//     第一轮正在干活时 turn 是 0，第一轮干完是 1，第二轮正在干活时还是 1；
//   - 先发 status，紧接着发 turn；窗口标题变了单独发 title；
//   - status_ms 只在状态那个词变了才变，只换 msg 不动它。
import { LOCAL_MACHINE_CODE, type AgentSummary } from "@orca-board/contract";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { FakeHerdrClient, createClock, startBoard } from "./board-service-agent-writes-test-fixture.ts";
import type { BoardService } from "./board-service.ts";

const CWD = "/work/alpha";
const ADDRESS = "t1";
const STEP_MS = 1_000;

/** 一个终端报上来、跟这行小字有关的几样。 */
export interface StatusSample {
  readonly turn: number;
  /** 终端窗口标题。 */
  readonly title: string;
  readonly status: HerdrStatus;
}

/**
 * 真实样本：2026-12-23 用 `hc get <地址> --json` 从在跑的终端只读取来，字段有无、句式、轮次照原样，
 * 标题和说明里的私人内容换成了假的（agy 那段原来是中文，夹具里不许写中文，换成了英文）。
 */
export const REAL_SAMPLES = {
  /** Claude Code 正在干活：带 msg，状态里没有 title。 */
  claudeWorking: {
    turn: 2, title: "Fix login redirect",
    status: { state: "working", app: "claude-code", msg: "Running checks and patches in queued batches" },
  },
  /** Claude Code 自己说完了、后台还有命令在跑：状态仍是 working，msg 是程序自带的一句。 */
  claudeBackground: {
    turn: 0, title: "Fix login redirect",
    status: { state: "working", app: "claude-code", msg: "1 shell still running" },
  },
  /** Claude Code 停着：没有 msg，只剩窗口标题。 */
  claudeDone: {
    turn: 9, title: "Fix login redirect",
    status: { state: "done", app: "claude-code" },
  },
  /** agy 停着：msg 是最后一段回复，状态里另带 title，窗口标题是「程序名 · 标题」。 */
  agyDone: {
    turn: 13, title: "Antigravity CLI · Fix login redirect",
    status: { state: "done", app: "antigravity", title: "Fix login redirect", msg: "The trial summary is ready: summary.md (13 lines)" },
  },
} as const satisfies Readonly<Record<string, StatusSample>>;

export const working = (msg?: string): HerdrStatus => ({
  state: "working", app: "claude-code", ...(msg !== undefined ? { msg } : {}),
});
export const DONE: HerdrStatus = { state: "done", app: "claude-code" };

function toTerminal(sample: StatusSample, nowMs: number): HerdrTerminal {
  const program = sample.status.app === "antigravity" ? "agy" : "claude";
  return {
    address: ADDRESS, name: "helper", parent: null, labels: {}, argv: [program], cwd: CWD, state: "live",
    created_ms: nowMs - 3_600_000, title: sample.title, turn: sample.turn, reported: true,
    status: sample.status, status_ms: nowMs - 60_000,
    foreground: { pid: 4100, name: program, argv: [program], cwd: CWD },
  };
}

const cleanups: (() => Promise<void> | void)[] = [];

export async function closeScenes(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

/** 一台看板后台盯着一个终端；喂事件，读看板拿到的这一行。 */
export class ActivityScene {
  private readonly clock = createClock();
  private readonly store: StoragePort = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  private terminal: HerdrTerminal;
  private herdr: FakeHerdrClient;
  private board: BoardService | null = null;

  private constructor(sample: StatusSample) {
    this.terminal = toTerminal(sample, this.clock.ms);
    this.herdr = new FakeHerdrClient([], [this.terminal]);
  }

  /** 起后台；`sample` 是后台第一次看到这个终端时的样子。 */
  static async open(sample: StatusSample): Promise<ActivityScene> {
    const scene = new ActivityScene(sample);
    cleanups.push(async () => {
      await scene.board?.stop();
      scene.store.close();
    });
    await scene.start();
    return scene;
  }

  private async start(): Promise<void> {
    this.herdr = new FakeHerdrClient([], [this.terminal]);
    this.board = await startBoard({ store: this.store, herdr: this.herdr, clock: this.clock });
  }

  /** 后台重启：库是同一个，终端还是现在这个样子。 */
  async restartBoard(): Promise<void> {
    await this.board?.stop();
    this.clock.ms += STEP_MS;
    await this.start();
  }

  /** 报一次状态；离开 working 时轮次加一，跟核心一样紧接着发 turn。 */
  async report(status: HerdrStatus): Promise<void> {
    this.clock.ms += STEP_MS;
    const before = this.terminal;
    const leavesWorking = before.status?.state === "working" && status.state !== "working";
    this.terminal = {
      ...before, status,
      turn: leavesWorking ? before.turn + 1 : before.turn,
      status_ms: before.status?.state === status.state ? before.status_ms : this.clock.ms,
    };
    await this.herdr.emit("status", ADDRESS, { status, reported: true, status_ms: this.terminal.status_ms });
    if (leavesWorking) await this.herdr.emit("turn", ADDRESS, { turn: this.terminal.turn, state: status.state });
  }

  /** 窗口标题事件（内容可以跟原来一样）。 */
  async retitle(title: string): Promise<void> {
    this.clock.ms += STEP_MS;
    this.terminal = { ...this.terminal, title };
    await this.herdr.emit("title", ADDRESS, { title });
  }

  /** 连接断过，中间的事件没收到，重连后拿到一份新快照。 */
  async reconnectWith(sample: StatusSample): Promise<void> {
    this.clock.ms += STEP_MS;
    this.terminal = {
      ...this.terminal, title: sample.title, turn: sample.turn, status: sample.status, status_ms: this.clock.ms,
    };
    await this.herdr.handlers?.onSnapshot({ source: "reconnect", seq: 1_000, terminals: [this.terminal], machines: [] });
  }

  passMinutes(minutes: number): void {
    this.clock.ms += minutes * 60_000;
  }

  nowIso(): string {
    return new Date(this.clock.ms).toISOString();
  }

  /** 交办人看板上的这个 AI。 */
  agent(): AgentSummary {
    const agents = this.board?.listAgents({ kind: "owner" }).projects.flatMap((project) => project.agents) ?? [];
    const found = agents.find((agent) => agent.terminalId === `${LOCAL_MACHINE_CODE}:${ADDRESS}`);
    if (found === undefined) throw new Error(`the board does not list ${ADDRESS}`);
    return found;
  }

  /** 名字下面那行显示什么；null 是留空。 */
  line(): string | null {
    return this.agent().activity;
  }
}
