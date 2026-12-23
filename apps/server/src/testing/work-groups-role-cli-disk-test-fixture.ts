// 验收测试夹具：假设备上的角色目录用真文件。
//
// - 角色目录（/tmp/orca-role.*、/tmp/orca-side-*）和 /srv/decoy 落在真目录里，每台假设备一份；碰到这些路径的
//   machine.exec 真的跑（路径换成对应的真目录），所以怎么换都行：file.write、临时文件再 mv、sh -c 都认。
// - file.write 照 herdr-core 0.1.23 实试的样子：整份换（新 inode）、已有文件权限不变、新文件 0644、缺的目录会补出来。
// - 终端记录里的 argv / name / parent 跟 terminal.run 给的一致（#805 假核心原本一律记成 claude）。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import type { HerdrFileWriteParams, HerdrFileWriteResult } from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrMachineView, HerdrRunParams, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import { REMOTE } from "./work-group-core-test-fixture.ts";
import type { SpawnCore } from "./work-group-spawn-core-test-fixture.ts";

export const MASTER = "m1";
/** 只有这几处落在真目录里。 */
const ON_DISK = /(^|[\s"'=:(])(\/(?:tmp|srv\/decoy)(?=\/|$|[\s"');:]))/gu;
const CHANGES_FILES = /\b(?:mv|cp|tee|install|ln|dd|rsync|touch|truncate|mktemp)\b|>/u;

export function machineOf(on: string | undefined): string {
  return on ?? MASTER;
}

/** 一个文件的样子：内容、权限、是不是同一份（inode）、什么时候写的。 */
export interface FileFace {
  readonly path: string;
  readonly text: string;
  readonly mode: number;
  readonly ino: number;
  readonly mtimeMs: number;
}

interface Op {
  readonly machine: string;
  /** 这一步碰到的路径与命令原文。 */
  readonly text: string;
  readonly changes: boolean;
}

/** 后台断在这一步：`reached` 是走到了，`cut` 是后台没了（这一步和之后的全部报连不上）。 */
interface Cut {
  readonly at: "before" | "after";
  readonly dir: string;
  readonly reached: PromiseWithResolvers<undefined>;
}

export class RoleDisk {
  /** 每一步之后，盯着的那份 orca 的样子（没了记 null）。 */
  readonly seen: (FileFace | null)[] = [];
  readonly spawnCore: SpawnCore;
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  private readonly root: string;
  private readonly refused = new Set<string>();
  private watched: { readonly machine: string; readonly path: string } | null = null;
  private cut: Cut | null = null;
  private gone = false;
  private remote: HerdrMachineView["state"] = "connected";

  constructor(inner: SpawnCore, root: string) {
    this.spawnCore = inner;
    this.root = root;
    for (const machine of [MASTER, REMOTE]) mkdirSync(join(root, machine, "tmp"), { recursive: true });
    this.client = {
      ...inner.client,
      execOnMachine: (params) => this.exec(params),
      readFile: async (params) => {
        const real = this.real(machineOf(params.on), params.path);
        if (real === params.path) return inner.client.readFile?.(params) ?? Promise.reject(this.lost());
        this.assertUp(machineOf(params.on));
        const text = this.orNotFound(params.path, () => readFileSync(real, "utf8"));
        const lines = text.split("\n").length;
        return { text, first: 1, last: lines, lines };
      },
    };
    this.dispatch = {
      ...inner.dispatch,
      runTerminal: async (params) => this.launched(params, await inner.dispatch.runTerminal(params)),
      writeFile: (params) => this.write(params),
    };
  }

  /** 假设备上的路径对应的真路径；不归这里管的原样返回。 */
  real(machine: string, path: string): string {
    return path.replace(ON_DISK, (...[, before = "", top = ""]: readonly string[]) => `${before}${join(this.root, machine, top)}`);
  }

  /** 远端 box2 连上 / 连不上。 */
  setRemote(state: HerdrMachineView["state"]): void {
    this.remote = state;
  }

  /** 这个目录从现在起写不进去，读照常。 */
  refuseWrites(dir: string): void {
    this.refused.add(dir);
  }

  watch(machine: string, path: string): void {
    this.watched = { machine, path };
    this.seen.length = 0;
    this.look();
  }

  /** 后台换到 `dir` 里第一个会改文件的那一步就没了：`before` 是这步没做成，`after` 是做成了、后台没等到回话。 */
  cutAtFirstChange(dir: string, at: Cut["at"]): Promise<undefined> {
    this.cut = { at, dir, reached: Promise.withResolvers<undefined>() };
    return this.cut.reached.promise;
  }

  /** 后台又起来了，设备照常应答。 */
  mend(): void {
    this.cut = null;
    this.gone = false;
  }

  face(machine: string, path: string): FileFace | null {
    const real = this.real(machine, path);
    if (!existsSync(real)) return null;
    const { mode, ino, mtimeMs } = statSync(real);
    return { path, text: readFileSync(real, "utf8"), mode: mode & 0o777, ino, mtimeMs };
  }

  /** `dir` 下全部文件的样子，按路径排；目录不在时为 null。 */
  tree(machine: string, dir: string): readonly FileFace[] | null {
    const real = this.real(machine, dir);
    if (!existsSync(real)) return null;
    return readdirSync(real, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => posix.join(dir, join(entry.parentPath, entry.name).slice(real.length + 1)))
      .sort((a, b) => a.localeCompare(b))
      .flatMap((path) => this.face(machine, path) ?? []);
  }

  put(machine: string, path: string, text: string, mode: number): void {
    const real = this.real(machine, path);
    mkdirSync(dirname(real), { recursive: true, mode: 0o700 });
    writeFileSync(real, text, { mode });
  }

  drop(machine: string, dir: string): void {
    rmSync(this.real(machine, dir), { recursive: true, force: true });
  }

  private lost(): HerdrRpcError {
    return new HerdrRpcError(-32000, `machine ${REMOTE} is not connected`, { kind: "unavailable" });
  }

  private assertUp(machine: string): void {
    if (this.gone || (machine === REMOTE && this.remote !== "connected")) throw this.lost();
  }

  private orNotFound<T>(path: string, read: () => T): T {
    try {
      return read();
    } catch (err: unknown) {
      throw new HerdrRpcError(-32000, `cannot open ${path}: No such file or directory (os error 2)`, { kind: "not_found", cause: err });
    }
  }

  private look(): void {
    if (this.watched !== null) this.seen.push(this.face(this.watched.machine, this.watched.path));
  }

  private denies(op: Op): boolean {
    return op.changes && [...this.refused].some((dir) => op.text.includes(dir));
  }

  /** 一步操作：先看设备在不在、后台是不是正好断在这里，再真做，做完看一眼盯着的那份。 */
  private async step<T>(op: Op, act: () => Promise<T>): Promise<T> {
    this.assertUp(op.machine);
    const cut = op.changes && this.cut !== null && op.text.includes(this.cut.dir) ? this.cut : null;
    if (cut?.at === "before") throw this.die(cut);
    const result = await act();
    this.look();
    if (cut !== null) throw this.die(cut);
    return result;
  }

  private die(cut: Cut): HerdrRpcError {
    this.gone = true;
    cut.reached.resolve(undefined);
    return new HerdrRpcError(-32000, "connection closed", { kind: "unavailable" });
  }

  private write(params: HerdrFileWriteParams): Promise<HerdrFileWriteResult> {
    const machine = machineOf(params.on);
    const real = this.real(machine, params.path);
    if (real === params.path) return this.spawnCore.dispatch.writeFile?.(params) ?? Promise.reject(this.lost());
    const op: Op = { machine, text: params.path, changes: true };
    return this.step(op, () => {
      if (this.denies(op)) throw new HerdrRpcError(-32000, `cannot write ${params.path}: Permission denied (os error 13)`, { kind: "io" });
      const data = Buffer.from(params.dataBase64, "base64");
      mkdirSync(dirname(real), { recursive: true });
      const target = existsSync(real) ? realpathSync(real) : real;
      const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o644;
      const temp = `${target}.hc-write`;
      writeFileSync(temp, data, { mode });
      renameSync(temp, target);
      return Promise.resolve({ path: params.path, bytes: data.length });
    });
  }

  private exec(params: RemoteExecParams): Promise<HerdrExecResult> {
    const machine = params.onLocalCore === true ? MASTER : params.machineName;
    const text = params.argv.join(" ");
    const mapped = params.argv.map((arg) => this.real(machine, arg));
    if (text.includes("hub-quote-snapshot") || mapped.every((arg, i) => arg === params.argv[i])) {
      return this.spawnCore.client.execOnMachine(params);
    }
    const op: Op = { machine, text, changes: CHANGES_FILES.test(text) };
    return this.step(op, () => {
      if (this.denies(op)) return Promise.resolve(fakeHcExecResult({ code: 1, stderr: `${params.argv[0] ?? ""}: ${text}: Permission denied\n` }));
      return this.really(machine, mapped);
    });
  }

  private really(machine: string, argv: readonly string[]): Promise<HerdrExecResult> {
    const base = join(this.root, machine);
    const [bin = "", ...args] = argv;
    return new Promise((done) => {
      execFile(bin, args, { cwd: base, env: { PATH: "/usr/bin:/bin", HOME: base, TMPDIR: join(base, "tmp") }, timeout: 2_000 }, (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof err.code === "number" ? err.code : 127;
        done(fakeHcExecResult({ code, stdout: stdout.replaceAll(base, ""), stderr: stderr.replaceAll(base, "") }));
      });
    });
  }

  private launched(params: HerdrRunParams, created: HerdrTerminal): HerdrTerminal {
    return Object.assign(created, { argv: [...params.argv], name: params.name ?? created.name, parent: params.parent ?? null });
  }
}
