// #1547 验收夹具：临时目录里的真仓库、真 origin、真工作目录；一台「机器」就是一个子目录，execOnMachine 在本机真跑命令。
// - origin 是个普通仓库，它检出的分支就是主干：在里面提交，就是「别人合进了主干」。各台机器的仓库不会自己知道，要扫描时去取。
// - 命令里出现别的机器的目录、或机器名对不上，一律当场报错：在错的机器上跑了命令不会蒙混过去。
// - git 带隔离环境：不读本机全局配置，作者是假的；不联网，不碰真的工作目录。
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { LOCAL_MACHINE_CODE, MachineCodeSchema } from "@orca-board/contract";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrTerminalSchema, type HerdrExecResult, type HerdrMachineState, type HerdrTerminal, type RemoteExecParams } from "../adapters/herdr-types.ts";
import { isolatedGitEnv } from "../testing/work-groups-supervisor-git-test-fixture.ts";
import {
  scanChangedFiles, type ChangedFile, type ChangedFilesRepo, type IgnoredChange, type MachineChangedFiles, type RegisteredWorktree,
  type ScanChangedFilesInput, type WorktreeChanges, type WorktreeOwner,
} from "./work-group-changed-files.ts";
import type { LiveView } from "./work-group-gc-rules.ts";

const MS_PER_SECOND = 1_000;
const MAX_OUTPUT_BYTES = 64 * 1_024 * 1_024;
const COMMAND_NOT_RUN = 127;
const LINES_PER_FILE = 40;

/** 给某台机器的命令换个结果：`run` 是真跑那条命令。 */
type Fault = (run: () => Promise<HerdrExecResult>) => Promise<HerdrExecResult>;
interface LabMachine extends ChangedFilesRepo { readonly name: string; readonly dir: string }
export interface MachineEntry { readonly machineCode: string; readonly name: string; readonly state: HerdrMachineState }

/** 40 行的文件；`edits` 把第几行换成什么。改动隔得够远，几处改动互不挨着。 */
export function lines(edits: Readonly<Record<number, string>> = {}): string {
  return [...Array.from({ length: LINES_PER_FILE }).keys()].map((at) => `${edits[at + 1] ?? `line ${String(at + 1)}`}\n`).join("");
}

export function machineCtx(entries: readonly MachineEntry[]): LiveView["machineCtx"] {
  const known = entries.map(({ machineCode, name, state }) => ({ machineCode: MachineCodeSchema.parse(machineCode), hcMachineName: name, hcMachineId: `id-${name}`, state }));
  return { byCode: new Map(known.map((entry) => [entry.machineCode, entry])), byName: new Map(known.map((entry) => [entry.hcMachineName, entry])) };
}

export function resultOf(results: readonly MachineChangedFiles[], machineCode: string): MachineChangedFiles {
  const [found, ...rest] = results.filter((result) => result.machineCode === machineCode);
  if (found === undefined || rest.length > 0) throw new Error(`expected exactly one result for ${machineCode}: ${JSON.stringify(results)}`);
  return found;
}

function runProgram(params: RemoteExecParams): Promise<HerdrExecResult> {
  const [program = "", ...args] = params.argv;
  return new Promise((resolve) => {
    const child = execFile(
      program, args,
      { env: isolatedGitEnv(), encoding: "buffer", maxBuffer: MAX_OUTPUT_BYTES, timeout: params.timeoutSeconds * MS_PER_SECOND, ...(params.cwd !== undefined ? { cwd: params.cwd } : {}) },
      (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof err.code === "number" ? err.code : COMMAND_NOT_RUN;
        resolve(fakeHcExecResult({ stdout, stderr, code, timedOut: err?.killed === true }));
      },
    );
    // 命令没读完输入就退出时，写端会报 EPIPE；结果以退出码为准。
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(Buffer.from(params.inputBase64 ?? "", "base64"));
  });
}

export class ChangedFilesLab {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1547-")));
  readonly origin = join(this.root, "origin");
  readonly terminals: HerdrTerminal[] = [];
  readonly registered: RegisteredWorktree[] = [];
  readonly ignored: IgnoredChange[] = [];
  /** 按机器代号注入故障。 */
  readonly faults = new Map<string, Fault>();
  readonly machineStates = new Map<string, HerdrMachineState>();
  liveViewFails = false;
  private readonly machines: LabMachine[] = [];
  private readonly trunk: string;

  constructor(files: Readonly<Record<string, string>>, trunk = "main") {
    this.trunk = trunk;
    mkdirSync(this.origin);
    this.git(this.origin, "init", "-q", "-b", trunk);
    this.git(this.origin, "config", "maintenance.auto", "false");
    this.git(this.origin, "config", "gc.auto", "0");
    this.landOnTrunk(files);
  }

  dispose(): void { rmSync(this.root, { recursive: true, force: true }); }

  git(dir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", dir, ...args], { env: isolatedGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  }

  /** 写进 `dir`，不提交；值为 null 就是删掉。 */
  write(dir: string, files: Readonly<Record<string, string | null>>): void {
    for (const [path, content] of Object.entries(files)) {
      const target = join(dir, path);
      if (content === null) { rmSync(target); continue; }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }

  /** 写进 `dir` 并提交，返回提交号。 */
  commit(dir: string, files: Readonly<Record<string, string | null>>): string {
    this.write(dir, files);
    this.git(dir, "add", "-A");
    this.git(dir, "commit", "-q", "-m", "change");
    return this.git(dir, "rev-parse", "HEAD");
  }

  /** 不建工作目录、不动任何文件，在 `parent` 后面造一个提交。说明要各不相同，不然提交号会撞。 */
  emptyCommit(dir: string, parent: string, message: string): string {
    return this.git(dir, "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", message);
  }

  /** 主干多一个提交；各台机器还不知道。 */
  landOnTrunk(files: Readonly<Record<string, string | null>>): string { return this.commit(this.origin, files); }

  /** 把 `from` 目录里 `ref` 的提交合进主干，提交号都会变。 */
  mergeToTrunk(from: string, how: "rebase" | "squash", ref = "HEAD"): void {
    const original = this.git(from, "rev-parse", ref);
    this.git(this.origin, "fetch", "-q", from, original);
    if (how === "rebase") {
      this.git(this.origin, "cherry-pick", `${this.trunk}..${original}`);
    } else {
      this.git(this.origin, "merge", "-q", "--squash", original);
      this.git(this.origin, "commit", "-q", "-m", "squashed");
    }
    if (this.git(this.origin, "rev-parse", "HEAD") === original) throw new Error("the merged commit should have a new id");
  }

  /** 加一台机器：从 origin 克隆一份。返回仓库目录。 */
  addMachine(machineCode: string): string {
    const name = machineCode === LOCAL_MACHINE_CODE ? LOCAL_MACHINE_CODE : `box-${machineCode}`;
    const dir = join(this.root, `on-${machineCode}`);
    const repoPath = join(dir, "repo");
    this.git(this.root, "clone", "-q", this.origin, repoPath);
    this.git(repoPath, "config", "maintenance.auto", "false");
    this.git(repoPath, "config", "gc.auto", "0");
    this.machines.push({ machineCode, name, dir, repoPath });
    return repoPath;
  }

  /** 加一个工作目录。给分支名就新建那条分支；`at` 单独给就不挂分支。 */
  addWorktree(name: string, spec: { readonly branch: string; readonly at?: string } | { readonly at: string }, machineCode: string = LOCAL_MACHINE_CODE): string {
    const { repoPath } = this.machine(machineCode);
    const path = this.worktreePath(name, machineCode);
    const start = spec.at ?? `origin/${this.trunk}`;
    this.git(repoPath, "worktree", "add", "-q", ...("branch" in spec ? ["--no-track", "-b", spec.branch] : ["--detach"]), path, start);
    return path;
  }

  worktreePath(name: string, machineCode: string = LOCAL_MACHINE_CODE): string { return join(this.machine(machineCode).dir, "wt", name); }

  addTerminal(address: string, cwd: string, extra: { readonly state?: "live" | "finished"; readonly foregroundCwd?: string } = {}): void {
    this.terminals.push(HerdrTerminalSchema.parse({
      address, cwd, state: extra.state ?? "live", created_ms: 0,
      ...(extra.foregroundCwd !== undefined ? { foreground: { pid: 1, name: "node", argv: ["node"], cwd: extra.foregroundCwd } } : {}),
    }));
  }

  scan(): Promise<readonly MachineChangedFiles[]> {
    const input: ScanChangedFilesInput = {
      repos: this.machines.map(({ machineCode, repoPath }) => ({ machineCode, repoPath })),
      registered: this.registered, ignored: this.ignored,
      readLiveView: () => (this.liveViewFails ? Promise.reject(new Error("connection lost")) : Promise.resolve(this.liveView())),
    };
    return scanChangedFiles({ client: { execOnMachine: (params) => this.exec(params) } }, input);
  }

  liveView(): LiveView {
    const entries = this.machines.map(({ machineCode, name }) => ({ machineCode, name, state: this.machineStates.get(machineCode) ?? "connected" }));
    return { terminals: this.terminals, machineCtx: machineCtx(entries) };
  }

  private machine(machineCode: string): LabMachine {
    const found = this.machines.find((machine) => machine.machineCode === machineCode);
    if (found === undefined) throw new Error(`no such machine: ${machineCode}`);
    return found;
  }

  private exec(params: RemoteExecParams): Promise<HerdrExecResult> {
    const machine = this.machines.find(({ name }) => name === params.machineName);
    if (machine === undefined) return Promise.reject(new Error(`no machine is called ${params.machineName}`));
    const text = [...params.argv, params.cwd ?? "", Buffer.from(params.inputBase64 ?? "", "base64").toString("utf8")].join("\n");
    const stranger = this.machines.find((other) => other !== machine && text.includes(`${other.dir}/`));
    if (stranger !== undefined) return Promise.reject(new Error(`a path of ${stranger.name} was used on ${machine.name}`));
    const run = (): Promise<HerdrExecResult> => runProgram(params);
    return this.faults.get(machine.machineCode)?.(run) ?? run();
  }
}

/** 一次扫描里一台机器的结果，按目录取。 */
export class KnownMachine {
  readonly worktrees: readonly WorktreeChanges[];

  constructor(results: readonly MachineChangedFiles[], machineCode: string = LOCAL_MACHINE_CODE) {
    const result = resultOf(results, machineCode);
    if (result.state !== "known") throw new Error(`${machineCode} should be known: ${JSON.stringify(result)}`);
    this.worktrees = result.worktrees;
  }

  /** 这个目录改过的文件；目录没列出来就是 null。 */
  paths(worktreePath: string): readonly string[] | null { return this.find(worktreePath)?.files.map(({ path }) => path) ?? null; }

  owner(worktreePath: string): WorktreeOwner | null { return this.find(worktreePath)?.owner ?? null; }

  file(worktreePath: string, path: string): ChangedFile {
    const found = this.find(worktreePath)?.files.find((file) => file.path === path);
    if (found === undefined) throw new Error(`${path} is not listed for ${worktreePath}: ${JSON.stringify(this.worktrees)}`);
    return found;
  }

  private find(worktreePath: string): WorktreeChanges | undefined {
    const [found, ...rest] = this.worktrees.filter((worktree) => worktree.worktreePath === worktreePath);
    if (rest.length > 0) throw new Error(`${worktreePath} is listed more than once`);
    return found;
  }
}

/** `dir` 底下每个文件的内容和改动时间；`skip` 收到相对路径，返回 true 就不看。 */
export function snapshotFiles(dir: string, skip: (path: string) => boolean = () => false): Readonly<Record<string, string>> {
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory());
  return Object.fromEntries(entries.flatMap((entry) => {
    const full = join(entry.parentPath, entry.name);
    const path = relative(dir, full);
    if (skip(path)) return [];
    return [[path, `${createHash("sha256").update(readFileSync(full)).digest("hex")} ${String(lstatSync(full).mtimeMs)}`]];
  }));
}
