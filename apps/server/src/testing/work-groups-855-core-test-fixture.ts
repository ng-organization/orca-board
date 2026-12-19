// #855 验收测试夹具：在 #805 的假 herdr-core 外面包一层，补上派角色要碰的几样：
// - terminal.run：记下每次参数（on / caller / parent / labels / env / cwd），新终端进 #805 假核心的终端列表并推 created 事件；
//   远端（on = 设备名）地址记成 `<设备名>/tN`，本机记成 `tN`；`failRuns = true` 时报 herdr spawn_failed。
// - file.write：写进假设备内存文件系统，记下写到哪台设备、什么路径、什么内容、写入那一刻所在目录的权限。
// - machine.exec：交给 FakeDevices 按真机命令应答（见 work-groups-855-device-test-fixture.ts）。
// - doc.set：写之前先回调 `beforeDocSet`，测试用它看「收件箱落盘那一刻本地标签是否已贴上」。
import type { HerdrFileWriteParams, HerdrFileWriteResult } from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { HerdrClientPort, HerdrRunParams, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";
import { FakeDevices } from "./work-groups-855-device-test-fixture.ts";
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

function machineOf(on: string | undefined): string {
  return on === undefined || on === "m1" ? "m1" : on;
}

export class SpawnCore {
  readonly devices = new FakeDevices();
  readonly runs: RunRecord[] = [];
  readonly writes: FileWriteRecord[] = [];
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  failRuns = false;
  beforeDocSet: ((name: string) => void) | null = null;
  private readonly base: FakeWorkGroupCore;
  private readonly quoteTargets = new FakeFleet({ box2: { os: "Darwin" } });
  private count = 0;

  constructor(base: FakeWorkGroupCore) {
    this.base = base;
    this.client = {
      ...base.client,
      readFile: (params) => this.quoteTargets.client.readFile(params),
      execOnMachine: (params) =>
        params.onLocalCore !== true &&
        params.machineName !== "m1" &&
        (params.argv.some((a) => a.includes("hub-quote-snapshot")) ||
          (params.argv[0] === "printenv" && params.argv[1] === "HOME"))
          ? this.quoteTargets.client.execOnMachine(params)
          : Promise.resolve(this.devices.exec(params)),
    };
    this.dispatch = {
      ...base.dispatch,
      runTerminal: (params) => this.run(params),
      writeFile: (params) =>
        machineOf(params.on) !== "m1" && params.path.includes("hub-quote-snapshot")
          ? this.quoteTargets.dispatch.writeFile(params)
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
    this.count += 1;
    const local = `t${String(100 + this.count)}`;
    const machine = machineOf(params.on);
    const address = machine === "m1" ? local : `${machine}/${local}`;
    this.runs.push({ params, address });
    await this.base.addTerminal(address, params.labels ?? {});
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
