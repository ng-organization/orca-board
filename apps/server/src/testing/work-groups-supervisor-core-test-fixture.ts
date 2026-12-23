// #1030 验收夹具：在 #805 的假 herdr-core 外面包一层，补上后台巡检会碰到的几样：
// - 终端状态（status / status_ms 用可控时钟打时间戳，并推一条 status 事实事件，像 herdr-core 那样）；
// - 屏幕尾部文字（readTerminalScreen：额度提示框就靠它读出来）；
// - terminal.run 起新终端（换号重起时新负责人从这里出来，记下每次 run 的参数）。
// 共享文档、终端列表、send / kill / rm 仍走 #805 假 core；测试只看这里记下的调用，不绑工人内部函数名。
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { SpawnCore } from "./work-group-spawn-core-test-fixture.ts";
import {
  HerdrTerminalSchema,
  type HerdrClientHandlers, type HerdrClientPort, type HerdrFactEvent, type HerdrRunParams, type HerdrSendParams,
  type HerdrSnapshotPayload, type HerdrStatus, type HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { FakeWorkGroupCore, toAddress } from "./work-groups-805-core-test-fixture.ts";

const MS_PER_MINUTE = 60_000;
const FIRST_RUN_TERMINAL = 50;

/** 后台与假终端共用的可控时钟：只在测试里手动拨动。 */
export interface FakeClock {
  readonly now: () => Date;
  readonly nowMs: () => number;
  readonly advanceMinutes: (minutes: number) => void;
}

export function createFakeClock(): FakeClock {
  let current = Math.floor(Date.now() / 1_000) * 1_000;
  return {
    now: () => new Date(current),
    nowMs: () => current,
    advanceMinutes: (minutes) => {
      current += minutes * MS_PER_MINUTE;
    },
  };
}

type Overlay = Partial<Pick<HerdrTerminal, "status" | "status_ms" | "argv">>;

export interface RunRecord {
  readonly params: HerdrRunParams;
  readonly address: string;
}

export class SupervisorCore {
  readonly base: FakeWorkGroupCore;
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  readonly runs: RunRecord[] = [];
  private readonly clock: FakeClock;
  private readonly overlay = new Map<string, Overlay>();
  private readonly screens = new Map<string, string>();
  private handlers: HerdrClientHandlers | null = null;
  private nextTerminal = FIRST_RUN_TERMINAL;
  private eventSeq = 1_000_000;

  private readonly staging: SpawnCore;

  constructor(base: FakeWorkGroupCore, clock: FakeClock) {
    this.base = base;
    this.clock = clock;
    // 换号重起要投放设置和章程：写文件、跑命令借派角色那套假设备来答。
    this.staging = new SpawnCore(base);
    this.client = this.buildClient();
    this.dispatch = this.buildDispatch();
  }

  /** 终端屏幕尾部显示的文字（readTerminalScreen 读到的就是它）。 */
  setScreen(id: string, text: string): void {
    this.screens.set(toAddress(id), text);
  }

  /** 改终端状态，status_ms 取可控时钟当前值，并推一条 status 事实事件。 */
  async setStatus(id: string, state: HerdrStatus["state"], msg?: string): Promise<void> {
    const address = toAddress(id);
    const status: HerdrStatus = { state, app: "agy", ...(msg !== undefined ? { msg } : {}) };
    const statusMs = this.clock.nowMs();
    this.overlay.set(address, { ...this.overlay.get(address), status, status_ms: statusMs });
    this.eventSeq += 1;
    await this.handlers?.onEvent({ seq: this.eventSeq, type: "status", terminal: address, data: { status, status_ms: statusMs } });
  }

  sendsTo(id: string): readonly HerdrSendParams[] {
    return this.base.sendsTo(id);
  }

  /** 当前（叠加了状态之后的）终端；不存在时为 undefined。 */
  async terminal(id: string): Promise<HerdrTerminal | undefined> {
    const listed = await this.client.listTerminals(true);
    return listed.terminals.find((t) => t.address === toAddress(id));
  }

  private patch(terminal: HerdrTerminal): HerdrTerminal {
    const extra = this.overlay.get(terminal.address);
    return extra === undefined ? terminal : { ...terminal, ...extra };
  }

  private patchCreated(event: HerdrFactEvent): HerdrFactEvent {
    const parsed = HerdrTerminalSchema.safeParse(event.data);
    return parsed.success ? { ...event, data: this.patch(parsed.data) } : event;
  }

  private wrapHandlers(handlers: HerdrClientHandlers): HerdrClientHandlers {
    return {
      ...handlers,
      onSnapshot: (snapshot: HerdrSnapshotPayload) =>
        handlers.onSnapshot({ ...snapshot, terminals: snapshot.terminals.map((t) => this.patch(t)) }),
      onEvent: (event: HerdrFactEvent) => handlers.onEvent(event.type === "created" ? this.patchCreated(event) : event),
    };
  }

  private buildClient(): HerdrClientPort {
    const inner = this.base.client;
    return {
      ...inner,
      execOnMachine: (params) => this.staging.client.execOnMachine(params),
      start: (handlers) => {
        this.handlers = handlers;
        return inner.start(this.wrapHandlers(handlers));
      },
      listTerminals: async (all) => {
        const listed = await inner.listTerminals(all);
        return { ...listed, terminals: listed.terminals.map((t) => this.patch(t)) };
      },
      readTerminalScreen: (params) =>
        Promise.resolve({ text: this.screens.get(toAddress(params.terminal)) ?? "", complete: true, how: "fake-tail", why: null }),
    };
  }

  private async run(params: HerdrRunParams): Promise<HerdrTerminal> {
    this.nextTerminal += 1;
    const address = `t${String(this.nextTerminal)}`;
    this.overlay.set(address, { argv: [...params.argv], status: { state: "idle", app: "agy" }, status_ms: this.clock.nowMs() });
    this.runs.push({ params, address });
    await this.base.addTerminal(address, params.labels ?? {});
    const started = await this.terminal(address);
    if (started === undefined) throw new Error(`fake core lost freshly run terminal ${address}`);
    return started;
  }

  private buildDispatch(): HerdrDispatchPort {
    return {
      ...this.base.dispatch,
      writeFile: (params) => this.staging.dispatch.writeFile?.(params) ?? Promise.reject(new Error("fake core has no file.write")),
      runTerminal: (params) => this.run(params),
    };
  }
}
