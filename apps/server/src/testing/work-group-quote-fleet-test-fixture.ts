// 原话快照同步的假远端设备 + 按 ES6 class 写的假 HerdrClientPort / HerdrDispatchPort。
// 纯内存，设备名、路径都是假的；测试台与断言见 service/work-group-quote-sync-test-fixture.ts。
//
// 假端口（两个都是 class 实例，方法靠 `this.#fleet` 读状态：被解构成裸函数或 `{ ...port }` 浅拷贝后一调就抛 TypeError）：
//   FakeRemoteClient.listMachines()  → 各假设备的 HerdrMachineView（name = id = 设备名；state 照设定；不含主控机 m1）
//   FakeRemoteClient.execOnMachine({ machineName, argv, cwd?, timeoutSeconds })
//       → 在该设备上执行（词表见 remote-fs / remote-shell 两个夹具；cwd 缺省 = 该设备家目录）；
//         结果一律经 fakeHcExecResult 生成；设备设了 timedOut 故障时什么都不做、回 timed_out = true
//   FakeRemoteClient.readFile({ path, on, cwd? })  → herdr file.read：按文本读回（只适合读元数据这类小文本）
//   FakeRemoteDispatch.writeFile({ path, dataBase64, on, cwd? })
//       → herdr file.write：相对路径从 cwd（缺省 = 该设备家目录）算；缺的上层目录自动补（0755）；新文件 0644、已有文件就地改写
//   FakeRemoteDispatch.sendToTerminal / runTerminal → 同步原话用不着，调了记违规并拒绝
//   对 m1（onLocalCore: true、machineName = "m1"、writeFile 不带 on）或不认识的设备一律拒绝并记违规；
//   state 不是 connected 的设备一律拒绝（模拟断线）。
// 每台设备记下：execs（每条 argv）、writes（路径、字节数、写时上层目录权限、是否「数据块」）、fs.moves（每次 mv）。
// 「数据块」= 内容不是 JSON 文档的 writeFile（快照分片 / 快照临时文件）；元数据 JSON 不算。
// 设备故障开关（device.faults / device.fs.faults）：
//   failChunkWrite = n     第 n 次数据块 writeFile 抛错（传输中途断开；此前写成功的分片留在远端，等实现自己清）
//   corruptChunkWrite = n  第 n 次数据块 writeFile 落盘时翻转一个字节（远端复验摘要必然不符）
//   timedOut             每条 machine.exec 都超时
//   fs.faults.readOnlyHome / fs.faults.ignoreChmod  见 remote-fs 夹具
import { posix } from "node:path";
import { LOCAL_MACHINE_CODE, parseJson } from "@orca-board/contract";
import { z } from "zod";
import type {
  HerdrFileReadParams, HerdrFileReadResult, HerdrFileWriteParams, HerdrFileWriteResult,
} from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientPort, HerdrExecResult, HerdrMachineState, HerdrMachineView, HerdrSendResult, HerdrTerminal, RemoteExecParams,
} from "../adapters/herdr-types.ts";
import { FakeRemoteFs } from "./work-group-quote-remote-fs-test-fixture.ts";
import { runRemoteCommand } from "./work-group-quote-remote-shell-test-fixture.ts";

export interface WriteRecord {
  readonly path: string;
  readonly size: number;
  /** 写入那一刻上层目录的权限（不存在为 null）。 */
  readonly parentMode: number | null;
  /** 内容不是 JSON 文档（即快照字节）。 */
  readonly chunk: boolean;
}

export interface DeviceSpec {
  readonly state?: HerdrMachineState;
  readonly os?: "Darwin" | "Linux";
}

export class FakeDevice {
  readonly name: string;
  readonly os: "Darwin" | "Linux";
  state: HerdrMachineState;
  listed = true;
  chunkWrites = 0;
  /** 任何端口调用（不管设备连没连上）指向本设备的次数。 */
  attempts = 0;
  readonly fs: FakeRemoteFs;
  readonly execs: (readonly string[])[] = [];
  readonly writes: WriteRecord[] = [];
  readonly faults: { failChunkWrite: number | null; corruptChunkWrite: number | null; timedOut: boolean } = {
    failChunkWrite: null, corruptChunkWrite: null, timedOut: false,
  };

  constructor(name: string, spec: DeviceSpec) {
    this.name = name;
    this.os = spec.os ?? "Linux";
    this.state = spec.state ?? "connected";
    this.fs = new FakeRemoteFs(`/home/orca-${name}`);
  }
}

function isJsonDocument(data: Buffer): boolean {
  if (data.length === 0 || data.length > 64 * 1024 || data[0] !== 0x7b) return false;
  try {
    parseJson(data.toString("utf8"), z.record(z.string(), z.unknown()));
    return true;
  } catch (err: unknown) {
    if (err instanceof Error) return false;
    throw err;
  }
}

function settle<T>(run: () => T): Promise<T> {
  try {
    return Promise.resolve(run());
  } catch (err: unknown) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
}

export class FakeFleet {
  readonly devices = new Map<string, FakeDevice>();
  readonly violations: string[] = [];
  readonly client: FakeRemoteClient;
  readonly dispatch: FakeRemoteDispatch;

  constructor(specs: Readonly<Record<string, DeviceSpec>>) {
    for (const [name, spec] of Object.entries(specs)) this.devices.set(name, new FakeDevice(name, spec));
    this.client = new FakeRemoteClient(this);
    this.dispatch = new FakeRemoteDispatch(this);
  }

  device(name: string): FakeDevice {
    const found = this.devices.get(name);
    if (found === undefined) throw new Error(`unknown fake device "${name}"`);
    return found;
  }

  reach(machine: string | undefined, via: string): FakeDevice {
    if (machine === undefined || machine === LOCAL_MACHINE_CODE) {
      this.violations.push(`${via} aimed at the hub (${LOCAL_MACHINE_CODE})`);
      throw new Error(`${via}: quote sync must never touch the hub itself`);
    }
    const dev = this.devices.get(machine);
    if (dev === undefined || !dev.listed) {
      this.violations.push(`${via} aimed at unknown machine "${machine}"`);
      throw new Error(`${via}: machine_unknown ${machine}`);
    }
    dev.attempts += 1;
    if (dev.state !== "connected") throw new Error(`${via}: machine ${machine} is ${dev.state}`);
    return dev;
  }
}

export class FakeRemoteClient implements Pick<HerdrClientPort, "execOnMachine" | "listMachines" | "readFile"> {
  readonly #fleet: FakeFleet;

  constructor(fleet: FakeFleet) {
    this.#fleet = fleet;
  }

  listMachines(): Promise<readonly HerdrMachineView[]> {
    const views = [...this.#fleet.devices.values()]
      .filter((d) => d.listed)
      .map((d) => ({ name: d.name, target: d.name, id: d.name, host: `${d.name}.lan`, version: "0.1.23", state: d.state }));
    return Promise.resolve(views);
  }

  execOnMachine(params: RemoteExecParams): Promise<HerdrExecResult> {
    return settle(() => {
      const dev = this.#fleet.reach(params.onLocalCore === true ? LOCAL_MACHINE_CODE : params.machineName, "machine.exec");
      dev.execs.push([...params.argv]);
      if (dev.faults.timedOut) return fakeHcExecResult({ timedOut: true, code: null, stderr: "timed out" });
      const ctx = { cwd: dev.fs.resolve(params.cwd ?? dev.fs.home), umask: 0o022, os: dev.os };
      const out = runRemoteCommand(dev.fs, params.argv, ctx);
      return fakeHcExecResult({ code: out.code, stdout: out.stdout, stderr: out.stderr });
    });
  }

  readFile(params: HerdrFileReadParams): Promise<HerdrFileReadResult> {
    return settle(() => {
      const dev = this.#fleet.reach(params.on, "file.read");
      const text = dev.fs.read(dev.fs.resolve(params.path, params.cwd)).toString("utf8");
      const lines = text.length === 0 ? 0 : text.replace(/\n$/u, "").split("\n").length;
      return { text, first: lines === 0 ? 0 : 1, last: lines, lines };
    });
  }
}

export class FakeRemoteDispatch implements HerdrDispatchPort {
  readonly #fleet: FakeFleet;

  constructor(fleet: FakeFleet) {
    this.#fleet = fleet;
  }

  sendToTerminal(): Promise<HerdrSendResult> {
    return this.#deny("terminal.send");
  }

  runTerminal(): Promise<HerdrTerminal> {
    return this.#deny("terminal.run");
  }

  writeFile(params: HerdrFileWriteParams): Promise<HerdrFileWriteResult> {
    return settle(() => this.#write(params));
  }

  #write(params: HerdrFileWriteParams): HerdrFileWriteResult {
    const dev = this.#fleet.reach(params.on, "file.write");
    const path = dev.fs.resolve(params.path, params.cwd);
    let data = Buffer.from(params.dataBase64, "base64");
    const chunk = !isJsonDocument(data);
    if (chunk) dev.chunkWrites += 1;
    const parent = posix.dirname(path);
    const parentMode = dev.fs.isDir(parent) ? (dev.fs.get(parent)?.mode ?? 0) & 0o7777 : null;
    dev.writes.push({ path, size: data.length, parentMode, chunk });
    if (chunk && dev.faults.failChunkWrite === dev.chunkWrites) throw new Error("file.write: connection reset by peer");
    if (chunk && dev.faults.corruptChunkWrite === dev.chunkWrites) {
      data = Buffer.from(data);
      data[data.length >> 1] = (data[data.length >> 1] ?? 0) ^ 0xff;
    }
    dev.fs.mkdir(parent, 0o755, true, 0o022);
    dev.fs.write(path, data, 0o644, false);
    return { path: params.path, bytes: data.length };
  }

  #deny<T>(method: string): Promise<T> {
    this.#fleet.violations.push(`unexpected ${method}`);
    return Promise.reject(new Error(`${method} is not part of quote snapshot sync`));
  }
}
