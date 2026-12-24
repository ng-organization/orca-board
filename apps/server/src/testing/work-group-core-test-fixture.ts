// 工作组测试共用夹具：一台内存里的假 herdr-core（主控机 m1 + 远端 box2）。
// 只模拟后台会碰到的几样：共享文档 doc.get / doc.set（带 version CAS，冲突报 HerdrRpcError conflict）、
// 终端列表与设备状态、事件推送（初始/重连快照与实时事件）、terminal.send / kill / rm / wait。
// 测试只看这里记下的调用和文档内容，不绑工人内部函数名。
import type { HerdrDocSetParams, HerdrDocSetResult, HerdrWaitParams, HerdrWaitResult } from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type {
  HerdrClientHandlers, HerdrClientPort, HerdrMachineView, HerdrSendParams, HerdrTerminal,
} from "../adapters/herdr-types.ts";

/** 远端设备的名字与 herdr-core 设备 id；LOCAL_CORE_ID 是主控机自己的设备 id。 */
export const REMOTE = "box2";
export const REMOTE_ID = "box2-core-id";
export const LOCAL_CORE_ID = "hub-core-id";
type MachineState = HerdrMachineView["state"];

/** 起终端时定下、之后不变的三样。 */
export interface Placement {
  readonly name: string | undefined;
  readonly parent: string | null;
  readonly outliveParent: boolean;
}

export interface DocEntry {
  readonly value: unknown;
  readonly version: number;
}

export interface DocSetRecord {
  readonly name: string;
  readonly version: number;
  readonly value: unknown;
  readonly outcome: "ok" | "conflict";
}

/** 模拟「另一个写入方」抢先写进去的内容：拿到当前文档，返回它写入的新值。 */
type ConcurrentWriter = (current: DocEntry) => unknown;

/** 看板编号转 herdr 地址：m1:t1 → t1，m2:t1 → box2/t1；已是地址的原样返回。 */
export function toAddress(id: string): string {
  if (id.startsWith("m1:")) return id.slice(3);
  if (id.startsWith("m2:")) return `${REMOTE}/${id.slice(3)}`;
  return id;
}

function conflictError(): HerdrRpcError {
  return new HerdrRpcError(-32000, "conflict", { kind: "conflict" });
}

export class FakeWorkGroupCore {
  readonly docs = new Map<string, DocEntry>();
  readonly docSets: DocSetRecord[] = [];
  readonly sends: HerdrSendParams[] = [];
  readonly kills: string[] = [];
  readonly removes: string[] = [];
  readonly waits: HerdrWaitParams[] = [];
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  private readonly terminals = new Map<string, HerdrTerminal>();
  private readonly concurrent = new Map<string, ConcurrentWriter[]>();
  private readonly alwaysConflict = new Set<string>();
  private readonly cwd: string;
  private remoteState: MachineState = "connected";
  private handlers: HerdrClientHandlers | null = null;
  private seq = 1;
  private readonly outliving = new Set<string>();
  /**
   * 打开后照真的 herdr-core（隔离会话里实测过）：终端结束时它的下级默认跟着结束（跨设备也一样），起的时候带了
   * outlive_parent 才留下；活终端不许重名；给结束了的终端发话会被拒。默认关着。
   */
  herdrRules = false;

  constructor(cwd: string) {
    this.cwd = cwd;
    this.client = this.buildClient();
    this.dispatch = this.buildDispatch();
  }

  readDoc(name: string): DocEntry {
    return this.docs.get(name) ?? { value: null, version: 0 };
  }

  /** 测试直接改文档（像别的写入方那样版本号加一）。 */
  writeDocDirect(name: string, value: unknown): void {
    this.docs.set(name, { value, version: this.readDoc(name).version + 1 });
  }

  /** 下一次后台写 `name` 时，先让另一个写入方写入 `writer` 的结果，再给后台报 conflict。 */
  injectConcurrentWrite(name: string, writer: ConcurrentWriter): void {
    this.concurrent.set(name, [...(this.concurrent.get(name) ?? []), writer]);
  }

  /** 之后每次写 `name` 都冲突（每次都有别人抢先改了版本）。 */
  conflictForever(name: string): void {
    this.alwaysConflict.add(name);
  }

  setDocCount(name: string): number {
    return this.docSets.filter((rec) => rec.name === name).length;
  }

  sendsTo(idOrAddress: string): readonly HerdrSendParams[] {
    const address = toAddress(idOrAddress);
    return this.sends.filter((send) => toAddress(send.terminal) === address);
  }

  /** `cwd` 不给时用构造时的工作目录（按单收要放一个 cwd 在工作目录里的活终端）。 */
  async addTerminal(
    id: string, labels: Readonly<Record<string, string>> = {}, cwd: string = this.cwd, placement?: Placement,
  ): Promise<void> {
    const address = toAddress(id);
    const plain = this.record(address, labels, cwd);
    const record = placement === undefined ? plain : { ...plain, name: placement.name ?? plain.name, parent: placement.parent };
    if (placement?.outliveParent === true) this.outliving.add(address);
    this.terminals.set(address, record);
    if (this.isVisible(address)) await this.emit("created", address, record);
  }

  async setLabels(id: string, labels: Readonly<Record<string, string>>): Promise<void> {
    const address = toAddress(id);
    const existing = this.requireTerminal(address);
    const merged = { ...existing, labels: { ...existing.labels, ...labels } };
    this.terminals.set(address, merged);
    if (this.isVisible(address)) await this.emit("labels", address, { labels: merged.labels, record: merged });
  }

  async finish(id: string): Promise<void> {
    const address = toAddress(id);
    const finishedMs = Date.now();
    this.terminals.set(address, { ...this.requireTerminal(address), state: "finished", finished_ms: finishedMs, exit_code: 0 });
    await this.emit("finished", address, { reason: "exited", exit_code: 0, finished_ms: finishedMs });
    if (this.herdrRules) await this.endChildren(address);
  }

  isNameTaken(name: string): boolean {
    return [...this.terminals.values()].some((t) => t.state === "live" && t.name === name);
  }

  private async endChildren(parent: string): Promise<void> {
    for (const child of [...this.terminals.values()]) {
      if (child.state !== "live" || child.parent !== parent || this.outliving.has(child.address)) continue;
      const finishedMs = Date.now();
      this.terminals.set(child.address, { ...child, state: "finished", finished_ms: finishedMs, reason: "killed" });
      await this.emit("finished", child.address, { reason: "killed", finished_ms: finishedMs });
      await this.endChildren(child.address);
    }
  }

  /** 终端被 rm 掉：从列表消失，并推一条 removed 事实事件（退出清理靠它）。 */
  async remove(id: string): Promise<void> {
    const address = toAddress(id);
    this.terminals.delete(address);
    await this.emit("removed", address, null);
  }

  /** 终端从 herdr-core 消失（rm 掉），然后推一份重连快照。 */
  async drop(id: string): Promise<void> {
    this.terminals.delete(toAddress(id));
    await this.snapshot("reconnect");
  }

  /** 远端设备状态变化；不在线时它的终端不再出现在列表和快照里。推一份重连快照。 */
  async setRemoteState(state: MachineState): Promise<void> {
    this.remoteState = state;
    await this.snapshot("reconnect");
  }

  /** 后台停掉后断开事件推送，下一个后台 start 时再接上。 */
  detach(): void {
    this.handlers = null;
  }

  async snapshot(source: "initial" | "reconnect"): Promise<void> {
    if (this.handlers === null) return;
    this.seq += 1;
    await this.handlers.onSnapshot({
      source,
      seq: this.seq,
      terminals: this.visible(true),
      machines: this.machines(),
      localCore: { id: LOCAL_CORE_ID, name: "hub-core" },
    });
  }

  private async emit(type: string, address: string, data: unknown): Promise<void> {
    if (this.handlers === null) return;
    this.seq += 1;
    const machine = address.startsWith(`${REMOTE}/`) ? { machine: REMOTE } : {};
    await this.handlers.onEvent({ seq: this.seq, type, terminal: address, ...machine, data });
  }

  private isVisible(address: string): boolean {
    return !address.startsWith(`${REMOTE}/`) || this.remoteState === "connected";
  }

  private visible(includeFinished: boolean): HerdrTerminal[] {
    return [...this.terminals.values()].filter(
      (t) => this.isVisible(t.address) && (includeFinished || t.state === "live"),
    );
  }

  private machines(): HerdrMachineView[] {
    return [{
      name: REMOTE, target: "ssh", id: REMOTE_ID, host: "box2.invalid", session: null,
      version: "0.1.23", state: this.remoteState,
    }];
  }

  private requireTerminal(address: string): HerdrTerminal {
    const found = this.terminals.get(address);
    if (found === undefined) throw new Error(`fake core has no terminal ${address}`);
    return found;
  }

  private record(address: string, labels: Readonly<Record<string, string>>, cwd: string): HerdrTerminal {
    const created = Date.now();
    return {
      address, name: address.replace("/", "-"), parent: null, labels: { ...labels }, argv: ["claude"], cwd,
      state: "live", created_ms: created, title: "", turn: 1, reported: true, pid: process.pid,
      status: { state: "idle", app: "claude-code" }, status_ms: created,
      foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd },
    };
  }

  private setDoc(params: HerdrDocSetParams): Promise<HerdrDocSetResult> {
    const current = this.readDoc(params.name);
    const writer = this.concurrent.get(params.name)?.shift();
    if (writer !== undefined || this.alwaysConflict.has(params.name)) {
      this.docs.set(params.name, { value: writer !== undefined ? writer(current) : current.value, version: current.version + 1 });
      this.docSets.push({ name: params.name, version: params.version, value: params.value, outcome: "conflict" });
      return Promise.reject(conflictError());
    }
    if (params.version !== current.version) {
      this.docSets.push({ name: params.name, version: params.version, value: params.value, outcome: "conflict" });
      return Promise.reject(conflictError());
    }
    this.docs.set(params.name, { value: params.value, version: current.version + 1 });
    this.docSets.push({ name: params.name, version: params.version, value: params.value, outcome: "ok" });
    return Promise.resolve({ version: current.version + 1 });
  }

  private wait(params: HerdrWaitParams): Promise<HerdrWaitResult> {
    this.waits.push(params);
    return Promise.resolve({ ended: true, reason: "finished", terminal: params.terminal ?? `${REMOTE}/t1`, exit_code: 0 });
  }

  private buildClient(): HerdrClientPort {
    return {
      start: async (handlers) => {
        this.handlers = handlers;
        await this.snapshot("initial");
      },
      listTerminals: (all) => Promise.resolve({ terminals: this.visible(all === true), hidden_finished: 0, machines: this.machines() }),
      listMachines: () => Promise.resolve(this.machines()),
      execOnMachine: () => Promise.resolve(fakeHcExecResult()),
      getDoc: (params) => Promise.resolve(this.readDoc(params.name)),
      waitTerminal: (params) => this.wait(params),
      isConnected: () => true,
      close: () => Promise.resolve(),
    };
  }

  private buildDispatch(): HerdrDispatchPort {
    return {
      sendToTerminal: (params) => {
        if (this.herdrRules && this.terminals.get(toAddress(params.terminal))?.state === "finished") {
          return Promise.reject(new HerdrRpcError(-32000, "finished", { kind: "finished" }));
        }
        this.sends.push(params);
        return Promise.resolve({ turn: 1 });
      },
      runTerminal: () => Promise.reject(new Error("fake core has no terminal.run; wrap it in SpawnCore")),
      killTerminal: (params) => {
        this.kills.push(toAddress(params.terminal));
        const existing = this.terminals.get(toAddress(params.terminal));
        if (existing === undefined) return Promise.reject(new HerdrRpcError(-32000, "not_found", { kind: "not_found" }));
        const killed: HerdrTerminal = { ...existing, state: "finished", finished_ms: Date.now(), reason: "killed" };
        this.terminals.set(existing.address, killed);
        return this.herdrRules ? this.endChildren(existing.address).then(() => killed) : Promise.resolve(killed);
      },
      removeTerminal: (params) => {
        this.removes.push(toAddress(params.terminal));
        this.terminals.delete(toAddress(params.terminal));
        return Promise.resolve({ removed: toAddress(params.terminal) });
      },
      setDoc: (params) => this.setDoc(params),
    };
  }
}
