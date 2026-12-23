// 验收测试夹具：起人以后把任务送到（负责人用精简版 orca 起工人）。
// 在 #855 的假 herdr-core（SpawnCore）外面再包一层，只补一样东西：角色终端的状态会随时间变。
//
// - 状态只由「终端起来多久了」算出（phases）。列终端、起终端的返回、等终端、事件推送和快照都从同一处算，走哪个入口读到的都一样。
// - terminal.wait 照 herdr-core 0.1.23 的接口说明：从没报过状态的算还在干；不在干就立刻返回；到点返回 ended=false、reason=timeout。
// - terminal.send 照真机：从没报过状态的不拦（started 为 null），报了 blocked 的拒收；sendSteps 按次序决定每次发话的结局。
// - git worktree add 到已经存在的目录时照真 git 失败（#855 假设备原本会当成功）。
//
// 时间：runTimed / spawnTimed 用 vitest 假时间把 60 秒、15 秒快进过去。被测代码照常用全局 setTimeout / Date.now（调用时取）就会跟着走。
import { WorkGroupRosterDocSchema, type WorkGroupRosterDoc } from "@orca-board/contract";
import { vi } from "vitest";
import type { HerdrWaitParams, HerdrWaitResult } from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type {
  HerdrClientHandlers, HerdrClientPort, HerdrSendParams, HerdrSendResult, HerdrStatus, HerdrTerminal, RemoteExecParams,
} from "../adapters/herdr-types.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { createHarness, type Harness } from "./work-groups-805-test-fixture.ts";
import type { FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";
import { SpawnCore } from "./work-groups-855-core-test-fixture.ts";
import { ORIGIN_URL } from "./work-groups-855-device-test-fixture.ts";
import { allSlotRefs, spawn, type SpawnHarness } from "./work-groups-855-test-fixture.ts";

type SeenState = HerdrStatus["state"] | "unreported" | "exited";

export interface Phase {
  /** 从终端起来（或从那次发话）算起的毫秒数。 */
  readonly afterMs: number;
  readonly state: SeenState;
  readonly turn?: number;
}

export interface SendStep {
  /** 给了就报这个错，一个字也没送到。 */
  readonly error?: Error;
  readonly started?: boolean | null;
  /** 送进去以后终端的状态；不给时：开始干了就一直在干，没开始干就保持原样。 */
  readonly then?: readonly Phase[];
}

interface SendAttempt {
  readonly address: string;
  readonly text: string;
  readonly state: SeenState;
  /** 终端起来以后多久发的。 */
  readonly atMs: number;
}

interface Track {
  readonly bornAt: number;
  since: number;
  phases: readonly Phase[];
  /** 已经推过事件的那一段。 */
  announced: Phase | null;
}

const IDLE_AT_ONCE: readonly Phase[] = [{ afterMs: 0, state: "idle" }];

export function rpcError(kind: string, message: string = kind): HerdrRpcError {
  return new HerdrRpcError(-32000, message, { kind });
}

/** 输出还没稳定：什么都没打进去（herdr-core 0.1.23 的原话）。 */
export function stillStarting(): HerdrRpcError {
  return rpcError("unavailable", "t101 is still starting: its output has not settled; nothing was typed; check hc read t101");
}

class DeliveryCore {
  readonly attempts: SendAttempt[] = [];
  /** 各角色终端第一次被停掉时，离它起来过了多久。 */
  readonly stoppedAtMs = new Map<string, number>();
  /** 之后起的角色终端照这条时间线走。 */
  plan: readonly Phase[] = IDLE_AT_ONCE;
  /** 第 n 次发话的结局；用完以后都算正常送到。 */
  sendSteps: SendStep[] = [];
  screen = "";
  onAttempt: ((attempt: SendAttempt) => void) | null = null;
  private readonly base: FakeWorkGroupCore;
  private readonly devices: SpawnCore["devices"];
  /** 包之前的两个端口。 */
  private readonly client: HerdrClientPort;
  private readonly dispatch: HerdrDispatchPort;
  private readonly tracks = new Map<string, Track>();
  private nextTick = Promise.withResolvers<undefined>();
  private handlers: HerdrClientHandlers | null = null;
  private seq = 0;

  /** 直接换掉 `inner` 两个端口上的方法，#855 夹具里拿 SpawnCore 的帮手都照用。 */
  constructor(base: FakeWorkGroupCore, inner: SpawnCore) {
    this.base = base;
    this.devices = inner.devices;
    this.client = { ...inner.client };
    this.dispatch = { ...inner.dispatch };
    const client: Partial<HerdrClientPort> = {
      start: (handlers) => this.client.start(this.wrapHandlers(handlers)),
      listTerminals: async (all) => {
        const listed = await this.client.listTerminals(true);
        const terminals = listed.terminals.map((t) => this.view(t)).filter((t) => all === true || t.state === "live");
        return { ...listed, terminals };
      },
      execOnMachine: (params) => this.exec(params),
      waitTerminal: (params) => this.wait(params),
      readTerminalScreen: async (params) => {
        await this.require(params.terminal);
        const text = params.lines === undefined ? this.screen : this.screen.split("\n").slice(-params.lines).join("\n");
        return { text, complete: true, how: "plain" };
      },
    };
    const dispatch: Partial<HerdrDispatchPort> = {
      runTerminal: async (params) => this.view(await this.dispatch.runTerminal(params)),
      sendToTerminal: (params) => this.send(params),
      killTerminal: (params) => {
        this.noteStop(params.terminal);
        return this.dispatch.killTerminal?.(params) ?? Promise.reject(rpcError("not_found"));
      },
      removeTerminal: (params) => {
        this.noteStop(params.terminal);
        return this.dispatch.removeTerminal?.(params) ?? Promise.reject(rpcError("not_found"));
      },
    };
    Object.assign(inner.client, client);
    Object.assign(inner.dispatch, dispatch);
  }

  private noteStop(address: string): void {
    const track = this.tracks.get(address);
    if (track !== undefined && !this.stoppedAtMs.has(address)) this.stoppedAtMs.set(address, Date.now() - track.bornAt);
  }

  private phaseOf(track: Track): Phase {
    const elapsed = Date.now() - track.since;
    return track.phases.filter((p) => p.afterMs <= elapsed).at(-1) ?? { afterMs: 0, state: "unreported" };
  }

  private enter(track: Track, phases: readonly Phase[]): void {
    track.since = Date.now();
    track.phases = phases;
    track.announced = phases.find((p) => p.afterMs === 0) ?? null;
  }

  /** 时间每走一步由 runTimed 调一次：状态变了的推事件（跟列终端读到的一致），再叫醒正在 terminal.wait 的。 */
  async tick(): Promise<void> {
    for (const [address, track] of this.tracks) {
      const phase = this.phaseOf(track);
      if (!track.phases.includes(phase) || track.announced === phase) continue;
      track.announced = phase;
      await this.announce(address, phase);
    }
    const waiting = this.nextTick;
    this.nextTick = Promise.withResolvers<undefined>();
    waiting.resolve(undefined);
  }

  private async announce(address: string, phase: Phase): Promise<void> {
    const seen = await this.find(address);
    if (seen === undefined) return;
    if (phase.state === "exited") {
      await this.base.finish(address);
      return;
    }
    const machine = address.includes("/") ? { machine: address.slice(0, address.indexOf("/")) } : {};
    this.seq += 1;
    await this.handlers?.onEvent({
      seq: this.seq, type: "status", terminal: address, ...machine,
      data: { status: seen.status, reported: seen.reported, status_ms: seen.status_ms },
    });
  }

  private trackOf(terminal: HerdrTerminal): Track | null {
    if (terminal.labels["orca.role"] === undefined) return null;
    const known = this.tracks.get(terminal.address);
    if (known !== undefined) return known;
    const track: Track = { bornAt: Date.now(), since: Date.now(), phases: [], announced: null };
    this.tracks.set(terminal.address, track);
    this.enter(track, this.plan);
    return track;
  }

  private view(terminal: HerdrTerminal): HerdrTerminal {
    const track = this.trackOf(terminal);
    if (track === null || terminal.state === "finished") return terminal;
    const { state, turn = 1, afterMs } = this.phaseOf(track);
    if (state === "exited") return { ...terminal, state: "finished", finished_ms: Date.now(), exit_code: 0, reason: "exited", status: null };
    if (state === "unreported") return { ...terminal, turn: 0, reported: false, status: null, status_ms: null };
    return { ...terminal, turn, reported: true, status: { state, app: "agy" }, status_ms: track.since + afterMs };
  }

  private wrapHandlers(handlers: HerdrClientHandlers): HerdrClientHandlers {
    this.handlers = handlers;
    return {
      ...handlers,
      onSnapshot: (snapshot) => {
        this.seq += 1;
        return handlers.onSnapshot({ ...snapshot, seq: this.seq, terminals: snapshot.terminals.map((t) => this.view(t)) });
      },
      onEvent: async (event) => {
        this.seq += 1;
        const seq = this.seq;
        const created = event.type === "created" ? await this.find(event.terminal ?? "") : undefined;
        await handlers.onEvent({ ...event, seq, data: created ?? event.data });
      },
    };
  }

  private async find(address: string): Promise<HerdrTerminal | undefined> {
    const found = (await this.client.listTerminals(true)).terminals.find((t) => t.address === address);
    return found === undefined ? undefined : this.view(found);
  }

  private async require(address: string): Promise<HerdrTerminal> {
    const found = await this.find(address);
    if (found === undefined) throw rpcError("not_found");
    return found;
  }

  private async wait(params: HerdrWaitParams): Promise<HerdrWaitResult> {
    const address = params.terminal ?? "";
    const deadline = Date.now() + (params.timeout ?? 180) * 1_000;
    for (;;) {
      const seen = await this.require(address);
      const common = { terminal: address, turn: seen.turn, status: seen.status?.state ?? null };
      if (seen.state === "finished") return { ...common, ended: true, reason: "exit", exit_code: seen.exit_code };
      if (seen.reported && seen.status?.state !== "working") return { ...common, ended: true, reason: "status" };
      if (Date.now() >= deadline) return { ...common, ended: false, reason: "timeout" };
      await this.nextTick.promise;
    }
  }

  private async send(params: HerdrSendParams): Promise<HerdrSendResult> {
    const seen = await this.require(params.terminal);
    const track = this.trackOf(seen);
    if (track === null) return this.dispatch.sendToTerminal(params);
    const { state } = this.phaseOf(track);
    const attempt: SendAttempt = { address: params.terminal, text: params.text, state, atMs: Date.now() - track.bornAt };
    this.attempts.push(attempt);
    this.onAttempt?.(attempt);
    if (seen.state === "finished") throw rpcError("finished");
    if (state === "blocked") throw rpcError("blocked");
    const step = this.sendSteps.shift() ?? {};
    if (step.error !== undefined) throw step.error;
    await this.dispatch.sendToTerminal(params);
    const started = step.started === undefined ? (seen.reported ? true : null) : step.started;
    const next = step.then ?? (started === true ? [{ afterMs: 0, state: "working", turn: seen.turn + 1 } as const] : undefined);
    if (next !== undefined) this.enter(track, next);
    return { started, status: seen.status?.state ?? null, turn: seen.turn };
  }

  private exec(params: RemoteExecParams): ReturnType<HerdrClientPort["execOnMachine"]> {
    const target = params.argv[params.argv.indexOf("--") + 1] ?? "";
    const adds = params.argv.includes("worktree") && params.argv.includes("add");
    if (adds && this.devices.fs.get(params.machineName, target) !== undefined) {
      return Promise.resolve(fakeHcExecResult({ code: 128, stderr: `fatal: '${target}' already exists\n` }));
    }
    return this.client.execOnMachine(params);
  }
}

export interface DeliveryHarness extends SpawnHarness {
  readonly delivery: DeliveryCore;
}

export async function createDeliveryHarness(): Promise<DeliveryHarness> {
  const h = await createHarness();
  const inner = new SpawnCore(h.core);
  const delivery = new DeliveryCore(h.core, inner);
  return { ...h, spawn: inner, delivery };
}

export function worktreeInput(tag: string): Readonly<Record<"originUrl" | "repoPath" | "worktreePath" | "branch" | "baseRef", string>> {
  return {
    originUrl: ORIGIN_URL, repoPath: "/srv/orca/repos/repo",
    worktreePath: `/srv/orca/worktrees/${tag}`, branch: `feat/${tag}`, baseRef: "origin/main",
  };
}

export function rosterOf(h: Harness, groupId: string): WorkGroupRosterDoc {
  return WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${groupId}`).value);
}

const FAKED = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] as const;
const STEP_MS = 250;
const LIMIT_MS = 120_000;
/** 让真的网络收发走一轮（setImmediate 没被换成假的）。 */
const realTurn = (): Promise<void> => new Promise((done) => { setImmediate(done); });

/**
 * 用假时间跑一个会起人的动作：终端没起来之前按真实快慢走，起来以后快进，状态跟着变。
 * 假时间一直开到测试收尾（afterEach 里 vi.useRealTimers）。
 */
export async function runTimed<T>(h: DeliveryHarness, action: () => Promise<T>): Promise<T> {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: [...FAKED], now: Date.now() });
  const runsBefore = h.spawn.runs.length;
  const state = { answered: false };
  const pending = action().finally(() => { state.answered = true; });
  for (let spentMs = 0; !state.answered && spentMs < LIMIT_MS;) {
    const step = h.spawn.runs.length > runsBefore ? STEP_MS : 0;
    spentMs += step;
    await vi.advanceTimersByTimeAsync(Math.max(step, 1));
    await h.delivery.tick();
    await realTurn();
  }
  return pending;
}

export function spawnTimed(h: DeliveryHarness, server: RunningServer, groupId: string, body: unknown): Promise<ApiResult> {
  return runTimed(h, () => spawn(server, groupId, body));
}

export interface Footprint {
  readonly roster: WorkGroupRosterDoc;
  readonly slots: readonly string[];
  readonly terminals: readonly string[];
}

/** 起人会动到的共享状态：名册、名额、终端。起之前拍一份，失败撤掉以后应一模一样。 */
export async function footprint(h: DeliveryHarness, server: RunningServer, groupId: string): Promise<Footprint> {
  const listed = await h.core.client.listTerminals(true);
  return { roster: rosterOf(h, groupId), slots: await allSlotRefs(server), terminals: listed.terminals.map((t) => t.address) };
}
