// 旁支任务角色目录的验收夹具：一个「真的会落盘」的假核心，本机、远端各一块自己的磁盘。
//
// - 每条 machine.exec 都起真的子进程去跑（mkdir、chmod、mktemp、install、stat、sh -c … 都行，不挑命令），
//   umask 在子进程里设，不碰测试进程自己的。
// - file.write 照 hc 0.1.23 实测的行为：不认权限参数；缺的目录顺手补上；新文件、新目录只看核心的 umask；
//   同名文件已在就沿用它原来的权限；路径里有软链接就跟着走。
// - 被测代码看到的 /tmp 是 <磁盘>/tmp：进去的路径换成真的，出来的 stdout、stderr 换回 /tmp，所以不会往真的 /tmp 里写。
//   只有经核心做的事才落在这块磁盘上；命令里出现磁盘以外的绝对路径，夹具直接拒绝。
// - 每一步做完都给 /tmp 拍一张快照（类型、权限、大小），先后顺序看快照，不看时间。
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type { AiProgramEntry, RoleEntry, StartSideTaskOutput } from "@orca-board/contract";
import { onTestFinished } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, HerdrMachineView, HerdrRunParams, RemoteExecParams } from "../adapters/herdr-types.ts";
import { startSideTaskOp } from "../service/work-group-side.ts";
import { makeDeps } from "../service/work-group-side-test-fixture.ts";

export type Where = "local" | "remote";
export type PlantKind = "open directory" | "private directory" | "symlink";

export const REMOTE_NAME = "box2";
export const SIDE_PROMPT = "Side task body that only this account may read.";
const REMOTE: HerdrMachineView = { name: REMOTE_NAME, target: "ssh://box2", id: "box2-id", host: "box2", version: "1", state: "connected" };
const SETTINGS_NAME = "role-settings.json";
const WHY_RE = /exist|already|symlink|symbolic link|已存在|已经|软链/iu;

interface DiskEntry {
  readonly path: string;
  readonly kind: "dir" | "file" | "other";
  readonly mode: number;
  readonly size: number;
}

interface Step {
  readonly text: string;
  readonly after: readonly DiskEntry[];
}

interface Planted {
  readonly path: string;
  readonly before: string;
}

interface Launch {
  readonly params: HerdrRunParams;
  readonly tree: readonly DiskEntry[];
}

const permBits = (mode: number): string => (mode & 0o7777).toString(8).padStart(4, "0");

/** 一台机器的磁盘：<base>/tmp 当 /tmp，<base>/home 当 HOME，<base>/state 当 Hub 数据目录。 */
class MachineDisk {
  readonly base: string;
  readonly steps: Step[] = [];
  planted: Planted | null = null;
  readonly #umask: string;
  readonly #plant: { readonly step: number; readonly kind: PlantKind } | null;

  constructor(base: string, umask: number, plant: { readonly step: number; readonly kind: PlantKind } | null) {
    this.base = base;
    this.#umask = permBits(umask);
    this.#plant = plant;
    for (const dir of [base, this.home, this.stateDir, join(base, "tmp")]) mkdirSync(dir);
    chmodSync(join(base, "tmp"), 0o1777);
  }

  get home(): string { return join(this.base, "home"); }
  get stateDir(): string { return join(this.base, "state"); }

  toReal(text: string): string {
    return text.split(this.base).map((part) => part.replaceAll(/(?<![\w./-])\/tmp(?![\w.-])/gu, `${this.base}/tmp`)).join(this.base);
  }

  toVirtual(text: string): string {
    return text.replaceAll(`${this.base}/tmp`, "/tmp");
  }

  exec(params: RemoteExecParams): HerdrExecResult {
    const real = params.argv.map((arg) => this.toReal(arg));
    const stray = real.slice(1).find((arg) => arg.startsWith("/") && !arg.startsWith(`${this.base}/`));
    if (stray !== undefined) return fakeHcExecResult({ code: 1, stderr: `fixture refuses a path outside its own disk: ${stray}` });
    const cwd = params.cwd === undefined ? this.home : this.toReal(params.cwd);
    return this.#step(params.argv.join(" "), () => this.#run('exec "$@"', real, cwd, Buffer.from(params.inputBase64 ?? "", "base64")));
  }

  write(path: string, data: Buffer): void {
    const real = this.toReal(posix.resolve(this.home, path));
    const res = this.#step(`file.write ${path}`, () => this.#run('mkdir -p "$1" && cat > "$2"', [posix.dirname(real), real], this.home, data));
    if (res.code !== 0) throw new Error(`file.write failed: ${res.stderr.toString("utf8").trim()}`);
  }

  tree(): readonly DiskEntry[] {
    const found: DiskEntry[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir).sort()) {
        const full = join(dir, name);
        const st = lstatSync(full);
        const kind = st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
        found.push({ path: this.toVirtual(full), kind, mode: st.mode & 0o7777, size: st.size });
        if (kind === "dir") walk(full);
      }
    };
    walk(join(this.base, "tmp"));
    return found;
  }

  read(path: string): string {
    return readFileSync(this.toReal(path), "utf8");
  }

  modeOf(path: string): string {
    return permBits(lstatSync(this.toReal(path)).mode);
  }

  /** 预放的东西现在是什么样：自己的类型和权限、（跟着链接走以后）目录的权限和里面的名字。 */
  describe(path: string): string {
    const real = this.toReal(path);
    const own = lstatSync(real, { throwIfNoEntry: false });
    if (own === undefined) return "gone";
    const target = statSync(real);
    return `${own.isSymbolicLink() ? "symlink" : "directory"} ${permBits(target.mode)} [${readdirSync(real).join(", ")}]`;
  }

  #run(script: string, args: readonly string[], cwd: string, input: Buffer): HerdrExecResult {
    const res = spawnSync("/bin/sh", ["-c", `umask ${this.#umask}; ${script}`, "sh", ...args], {
      cwd, input, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: this.home, TMPDIR: join(this.base, "tmp"), LC_ALL: "C" },
    });
    if (res.error !== undefined) throw res.error;
    return fakeHcExecResult({
      code: res.status, stdout: this.toVirtual(res.stdout.toString("utf8")), stderr: this.toVirtual(res.stderr.toString("utf8")),
    });
  }

  #step(text: string, act: () => HerdrExecResult): HerdrExecResult {
    if (this.#plant?.step === this.steps.length) this.#plantInto(text, this.#plant.kind);
    const res = act();
    this.steps.push({ text, after: this.tree() });
    return res;
  }

  /** 名字由系统当场随机取的（mktemp 模板），别人没法抢先放，就不放。 */
  #plantInto(text: string, kind: PlantKind): void {
    const path = /\/tmp\/[^\s/'"]+/u.exec(text)?.[0];
    if (path === undefined || /X{3,}/u.test(path)) return;
    const real = this.toReal(path);
    const dir = kind === "symlink" ? join(this.base, "someone-elses") : real;
    mkdirSync(dir);
    chmodSync(dir, kind === "open directory" ? 0o777 : 0o700);
    if (kind === "symlink") symlinkSync(dir, real);
    this.planted = { path, before: this.describe(path) };
  }
}

export interface SideRunOptions {
  readonly where: Where;
  readonly umask: number;
  readonly program?: AiProgramEntry;
  readonly plant?: { readonly step: number; readonly kind: PlantKind };
}

export interface SideRun {
  /** 起成了就是结果，没起成就是给人看的报错。 */
  readonly output: StartSideTaskOutput | null;
  readonly error: string;
  readonly launches: readonly Launch[];
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly disk: MachineDisk;
  /** 不该碰的那台机器上做过的事。 */
  readonly elsewhere: readonly Step[];
}

function pickRole(program: AiProgramEntry | undefined, roles: readonly RoleEntry[]): RoleEntry {
  const researcher = roles.find((role) => role.id === "researcher");
  if (researcher === undefined) throw new Error("fixture roles have no researcher");
  return program === undefined ? researcher : { ...researcher, aiProgram: program.id };
}

export async function runSideTask(options: SideRunOptions): Promise<SideRun> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-side-role-dir-")));
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const isLocal = options.where === "local";
  const disk = new MachineDisk(join(root, "target"), options.umask, options.plant ?? null);
  const other = new MachineDisk(join(root, "other"), options.umask, null);
  const pick = (local: boolean): MachineDisk => (local === isLocal ? disk : other);

  const base = makeDeps({ machines: [REMOTE], stateDir: pick(true).stateDir }).deps;
  const role = pickRole(options.program, base.roles);
  const aiPrograms = options.program === undefined ? base.aiPrograms : [...base.aiPrograms, options.program];
  const program = aiPrograms.find((entry) => entry.id === role.aiProgram);
  if (program === undefined) throw new Error(`fixture has no program ${role.aiProgram}`);
  const launches: Launch[] = [];
  const deps: typeof base = {
    ...base,
    aiPrograms,
    roles: base.roles.map((entry) => (entry.id === role.id ? role : entry)),
    herdrClient: {
      ...base.herdrClient,
      execOnMachine: (params) => Promise.resolve(pick(params.machineName !== REMOTE_NAME).exec(params)),
    },
    herdrDispatch: {
      ...base.herdrDispatch,
      writeFile: (params) => {
        const data = Buffer.from(params.dataBase64, "base64");
        pick(params.on !== REMOTE_NAME).write(params.path, data);
        return Promise.resolve({ path: params.path, bytes: data.length });
      },
      runTerminal: (params) => {
        launches.push({ params, tree: disk.tree() });
        return base.herdrDispatch.runTerminal(params);
      },
    },
  };
  const outcome = await startSideTaskOp(deps, {
    role: role.id, purpose: "Private role directory", prompt: SIDE_PROMPT, ...(isLocal ? {} : { machine: REMOTE_NAME }),
  }).then(
    (res) => (res.ok ? { output: res.output, error: "" } : { output: null, error: JSON.stringify(res) }),
    (err: unknown) => ({ output: null, error: err instanceof Error ? err.message : String(err) }),
  );
  return { ...outcome, launches, role, program, disk, elsewhere: other.steps };
}

/** 起终端那一刻的角色目录：放着设置文件的那个目录，和它里面的全部东西（路径写成相对的，目录自己是 "."）。 */
export function roleDirAtLaunch(run: SideRun): { readonly path: string; readonly entries: readonly DiskEntry[] } {
  const tree = run.launches[0]?.tree ?? [];
  const settings = tree.find((entry) => entry.path.endsWith(`/${SETTINGS_NAME}`));
  if (settings === undefined) throw new Error(`no ${SETTINGS_NAME} under /tmp when the terminal started; error: ${run.error}`);
  const path = posix.dirname(settings.path);
  const inside = tree.filter((entry) => entry.path === path || entry.path.startsWith(`${path}/`));
  return { path, entries: inside.map((entry) => ({ ...entry, path: entry.path === path ? "." : posix.relative(path, entry.path) })) };
}

export function modesOf(entries: readonly DiskEntry[], kind: DiskEntry["kind"]): Readonly<Record<string, string>> {
  return Object.fromEntries(entries.filter((entry) => entry.kind === kind).map((entry) => [entry.path, permBits(entry.mode)]));
}

/** 哪一步做完以后，/tmp 里有写了内容的文件，它外面却没有一层 0700 的目录挡着。 */
export function exposedSteps(run: SideRun): readonly string[] {
  return run.disk.steps.flatMap((step) => {
    const closed = step.after.filter((entry) => entry.kind === "dir" && entry.mode === 0o700).map((entry) => `${entry.path}/`);
    return step.after
      .filter((entry) => entry.kind === "file" && entry.size > 0 && !closed.some((dir) => entry.path.startsWith(dir)))
      .map((entry) => `after "${step.text}": ${entry.path}`);
  });
}

/** 角色目录头一次出现在磁盘上是第几步。 */
export function roleDirStep(run: SideRun): number {
  const { path } = roleDirAtLaunch(run);
  return run.disk.steps.findIndex((step) => step.after.some((entry) => entry.path === path));
}

/** 目录已经在、又不是自己建的：列出每一处没做对的；全对就是空的。 */
export function plantedProblems(run: SideRun): readonly string[] {
  const { planted } = run.disk;
  if (planted === null) return run.launches.length === 1 ? [] : [`nothing was planted, yet the side task did not start: ${run.error}`];
  const now = run.disk.describe(planted.path);
  return [
    ...(run.output !== null || run.launches.length > 0 ? ["the side task started anyway"] : []),
    ...(now !== planted.before ? [`the planted path changed from "${planted.before}" to "${now}"`] : []),
    ...(run.error.includes(planted.path) ? [] : [`the error does not name the directory: "${run.error}"`]),
    ...(WHY_RE.test(run.error) ? [] : [`the error does not say why: "${run.error}"`]),
  ];
}
