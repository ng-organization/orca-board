// 工作组测试共用夹具：在假 herdr-core 外面包一层，补上派角色要碰的几样：
// - terminal.run：记下每次参数（on / caller / parent / labels / env / cwd），新终端进假核心的终端列表并推 created 事件；
//   远端（on = 设备名）地址记成 `<设备名>/tN`，本机记成 `tN`；`failRuns = true` 时报 herdr spawn_failed。
// - file.write：写进假设备内存文件系统，记下写到哪台设备、什么路径、什么内容、写入那一刻所在目录的权限。
// - machine.exec：交给 FakeDevices 按真机命令应答（见 work-group-devices-test-fixture.ts）。
// - 原话纯哈希快照：发往远端、argv 或路径里带 hub-quote-snapshot 的 machine.exec / file.write，远端的 printenv HOME，
//   以及 file.read，都转给 `quote`（只有 box2 一台 macOS 的 FakeFleet）。这处转发只在这里写，WiringCore 直接用它。
// - doc.set：写之前先回调 `beforeDocSet`，测试用它看「收件箱落盘那一刻本地标签是否已贴上」。
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import type { HerdrFileWriteParams, HerdrFileWriteResult } from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { HerdrClientPort, HerdrRunParams, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import { REMOTE, type FakeWorkGroupCore } from "./work-group-core-test-fixture.ts";
import { FakeDevices } from "./work-group-devices-test-fixture.ts";
import { FakeFleet } from "./work-groups-874-fleet-test-fixture.ts";

export interface FileWriteRecord {
  readonly machine: string;
  readonly path: string;
  readonly data: Buffer;
  /** 写入那一刻所在目录已有的权限；目录原本不存在（由 file.write 顺手补出）时为 null。 */
  readonly parentMode: number | null;
}

export interface RunRecord {
  readonly params: HerdrRunParams;
  /** 新终端在主控机视角的地址；起终端失败时为 null。 */
  readonly address: string | null;
}

const QUOTE_SNAPSHOT_MARK = "hub-quote-snapshot";

/** `on` 指向哪台设备：不给就是主控机。 */
export function machineOf(on: string | undefined): string {
  return on ?? LOCAL_MACHINE_CODE;
}

/** 发往 `machine` 的这次调用（argv 各项或文件路径）是不是在碰远端的原话快照私有目录。 */
export function touchesQuoteSnapshot(machine: string, words: readonly string[]): boolean {
  return machine !== LOCAL_MACHINE_CODE && words.some((word) => word.includes(QUOTE_SNAPSHOT_MARK));
}

/** machine.exec 落在哪台设备上。 */
export function execMachine(params: RemoteExecParams): string {
  return params.onLocalCore === true ? LOCAL_MACHINE_CODE : params.machineName;
}

/** 远端的家目录也由快照那台假设备回答：快照就落在它下面。 */
function asksRemoteHome(machine: string, argv: readonly string[]): boolean {
  return machine !== LOCAL_MACHINE_CODE && argv[0] === "printenv" && argv[1] === "HOME";
}

export class SpawnCore {
  readonly devices = new FakeDevices();
  readonly quote = new FakeFleet({ [REMOTE]: { os: "Darwin" } });
  readonly runs: RunRecord[] = [];
  readonly writes: FileWriteRecord[] = [];
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  failRuns = false;
  beforeDocSet: ((name: string) => void) | null = null;
  private readonly base: FakeWorkGroupCore;
  private count = 0;

  constructor(base: FakeWorkGroupCore) {
    this.base = base;
    this.client = {
      ...base.client,
      readFile: (params) => this.quote.client.readFile(params),
      execOnMachine: (params) => {
        const machine = execMachine(params);
        return touchesQuoteSnapshot(machine, params.argv) || asksRemoteHome(machine, params.argv)
          ? this.quote.client.execOnMachine(params)
          : Promise.resolve(this.devices.exec(params));
      },
    };
    this.dispatch = {
      ...base.dispatch,
      runTerminal: (params) => this.run(params),
      writeFile: (params) =>
        touchesQuoteSnapshot(machineOf(params.on), [params.path])
          ? this.quote.dispatch.writeFile(params)
          : Promise.resolve(this.write(params)),
      setDoc: (params) => {
        this.beforeDocSet?.(params.name);
        return base.dispatch.setDoc?.(params) ?? Promise.reject(new Error("fake core has no doc.set"));
      },
    };
  }

  /** 成功起来的终端（按起的先后）。 */
  started(): readonly (RunRecord & { readonly address: string })[] {
    return this.runs.filter((run): run is RunRecord & { readonly address: string } => run.address !== null);
  }

  /** `machine` 上路径在 `dir` 及其下面、还留着的文件与目录。 */
  leftovers(machine: string, dir: string): readonly string[] {
    return this.devices.fs.under(machine, dir);
  }

  private async run(params: HerdrRunParams): Promise<HerdrTerminal> {
    if (this.failRuns) {
      this.runs.push({ params, address: null });
      throw new HerdrRpcError(-32000, "spawn_failed", { kind: "spawn_failed" });
    }
    if (this.base.herdrRules && params.name !== undefined && this.base.isNameTaken(params.name)) {
      this.runs.push({ params, address: null });
      throw new HerdrRpcError(-32000, "name_taken", { kind: "name_taken" });
    }
    this.count += 1;
    const local = `t${String(100 + this.count)}`;
    const machine = machineOf(params.on);
    const address = machine === LOCAL_MACHINE_CODE ? local : `${machine}/${local}`;
    this.runs.push({ params, address });
    const placement = this.base.herdrRules
      ? { name: params.name, parent: params.caller ?? params.parent ?? null, outliveParent: params.outliveParent === true }
      : undefined;
    await this.base.addTerminal(address, params.labels ?? {}, undefined, placement);
    const listed = await this.base.client.listTerminals(true);
    const created = listed.terminals.find((t) => t.address === address);
    if (created === undefined) throw new Error(`fake core lost terminal ${address}`);
    return created;
  }

  private write(params: HerdrFileWriteParams): HerdrFileWriteResult {
    const machine = machineOf(params.on);
    const data = Buffer.from(params.dataBase64, "base64");
    const written = this.devices.fs.write(machine, params.path, data, params.cwd);
    this.writes.push({ machine, path: written.path, data, parentMode: written.parentMode });
    return { path: written.path, bytes: data.length };
  }
}
