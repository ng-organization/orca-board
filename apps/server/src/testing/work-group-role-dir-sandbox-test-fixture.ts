// 验收测试夹具：角色临时目录的投放，落在一个真的沙盒目录里。
//
// 投放时发给目标机器的命令（mkdir / chmod / touch / sh -c …）在沙盒里真跑，file.write 真写文件，所以测试只看最后
// 目录里有什么，不认具体用哪条命令、经哪个端口写标记。只有四样是假的：
// - `printenv PATH` 回固定值；`mktemp -d …/orca-role.*` 在沙盒里建目录（或每次回同一个目录、或回一个指定的坏路径）；
// - `uname` 回 `os`（直接调用与 sh 脚本里调用都一样）；
// - `fault`：碰到标记文件或 uname 的调用按指定方式失败（退出 1 / 超时 / 端口直接拒绝），不真跑。
// 命令里出现沙盒以外的绝对路径一律报错，不碰这台机器的其它目录。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { HerdrFileWriteParams, HerdrFileWriteResult } from "../adapters/herdr-cross-machine-types.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";

export const MARKER = ".metadata_never_index";
const LOCAL = "m1";
const SYSTEM_PATH = "/usr/bin:/bin";

export interface SandboxFault {
  /** 哪类调用失败：碰到标记文件的，或问系统名的。 */
  readonly at: "marker" | "uname";
  readonly how: "exit" | "timeout" | "reject";
}

interface SandboxCall {
  readonly machine: string;
  /** 命令的 argv 用空格连起来；file.write 是 `file.write <路径>`。 */
  readonly text: string;
}

export interface SandboxOptions {
  readonly os: "Darwin" | "Linux";
  /** 每次 mktemp 都回同一个目录（用来重复投放）。 */
  readonly reuseRoleDir?: boolean;
  /** mktemp 回这个路径；此后所有命令只记录、不执行。 */
  readonly reportedRoleDir?: string;
  readonly fault?: SandboxFault;
}

const cleanups: (() => void)[] = [];
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

/** 把主控机的 process.platform 换成 `platform`，`resetSandboxes` 时还原。 */
export function setHostPlatform(platform: "darwin" | "linux"): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true, enumerable: true, writable: false });
}

export function resetSandboxes(): void {
  if (realPlatform !== undefined) Object.defineProperty(process, "platform", realPlatform);
  while (cleanups.length > 0) cleanups.pop()?.();
}

export class RoleDirSandbox {
  readonly root: string;
  readonly calls: SandboxCall[] = [];
  readonly roleDirs: string[] = [];
  private readonly shimDir: string;
  private readonly options: SandboxOptions;

  constructor(options: SandboxOptions) {
    this.options = options;
    this.root = mkdtempSync(join(tmpdir(), "orca-role-sandbox-"));
    cleanups.push(() => { rmSync(this.root, { recursive: true, force: true }); });
    this.shimDir = join(this.root, "bin");
    mkdirSync(this.shimDir);
    writeFileSync(join(this.shimDir, "uname"), `#!/bin/sh\necho ${options.os}\n`, { mode: 0o755 });
  }

  /** 最近一次投放出的角色目录。 */
  get roleDir(): string {
    const dir = this.roleDirs.at(-1);
    if (dir === undefined) throw new Error("no role directory was created in the sandbox");
    return dir;
  }

  get markerPath(): string {
    return join(this.roleDir, MARKER);
  }

  callsWith(text: string): readonly SandboxCall[] {
    return this.calls.filter((call) => call.text.includes(text));
  }

  async exec(params: RemoteExecParams): Promise<HerdrExecResult> {
    const text = params.argv.join(" ");
    this.calls.push({ machine: params.onLocalCore === true ? LOCAL : params.machineName, text });
    const failed = await this.failure(text);
    if (failed !== null) return failed;
    const [bin = ""] = params.argv;
    if (text === "printenv PATH") return fakeHcExecResult({ stdout: `${SYSTEM_PATH}\n` });
    if (basename(bin) === "uname") return fakeHcExecResult({ stdout: `${this.options.os}\n` });
    if (basename(bin) === "mktemp") return fakeHcExecResult({ stdout: `${this.makeRoleDir()}\n` });
    return this.options.reportedRoleDir !== undefined ? fakeHcExecResult() : this.runForReal(params);
  }

  async writeFile(params: HerdrFileWriteParams): Promise<HerdrFileWriteResult> {
    const text = `file.write ${params.path}`;
    this.calls.push({ machine: params.on ?? LOCAL, text });
    if ((await this.failure(text)) !== null) throw new Error("fake file.write failure");
    const data = Buffer.from(params.dataBase64, "base64");
    if (this.options.reportedRoleDir === undefined) {
      this.assertInside(params.path);
      writeFileSync(params.path, data);
    }
    return { path: params.path, bytes: data.length };
  }

  private failure(text: string): Promise<HerdrExecResult | null> {
    const { fault } = this.options;
    if (fault === undefined || !text.includes(fault.at === "marker" ? MARKER : "uname")) return Promise.resolve(null);
    if (fault.how === "reject") return Promise.reject(new Error("fake machine.exec failure"));
    if (fault.how === "timeout") return Promise.resolve(fakeHcExecResult({ code: null, timedOut: true }));
    return Promise.resolve(fakeHcExecResult({ code: 1, stderr: "fake failure\n" }));
  }

  private makeRoleDir(): string {
    const { reportedRoleDir, reuseRoleDir } = this.options;
    if (reportedRoleDir !== undefined) return reportedRoleDir;
    const existing = this.roleDirs[0];
    const dir = reuseRoleDir === true && existing !== undefined ? existing : mkdtempSync(join(this.root, "orca-role."));
    this.roleDirs.push(dir);
    return dir;
  }

  private assertInside(path: string): void {
    if (!path.startsWith(`${this.root}/`)) throw new Error(`refusing to touch a path outside the sandbox: ${path}`);
  }

  private runForReal(params: RemoteExecParams): HerdrExecResult {
    const [bin = "", ...args] = params.argv;
    for (const arg of args) if (arg.startsWith("/")) this.assertInside(arg);
    const done = spawnSync(bin, args, {
      cwd: params.cwd ?? this.root,
      env: { HOME: this.root, PATH: `${this.shimDir}:${SYSTEM_PATH}` },
      ...(params.inputBase64 !== undefined ? { input: Buffer.from(params.inputBase64, "base64") } : {}),
    });
    if (done.error !== undefined) throw done.error;
    return fakeHcExecResult({ code: done.status, stdout: done.stdout, stderr: done.stderr });
  }

  /** 角色照常投放：凭证、orca 命令、设置文件都在角色目录里。 */
  hasRoleFiles(): boolean {
    return ["role-credential.json", "orca", "role-settings.json"].every((name) => existsSync(join(this.roleDir, name)));
  }
}
