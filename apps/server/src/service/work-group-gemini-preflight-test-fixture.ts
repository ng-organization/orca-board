// Gemini App 预检的假设备：几台内存里的 macOS / Linux，回放预检要跑的只读命令；
// 只读词表之外的一切动作（安装、改设置、写文件、发文字、发按键……）都记成副作用，供测试判定「检查时绝不动手」「只往家目录装」。
// 新开终端里也一样：只认 agent-desktop status，跑别的命令就记。预检用不着的端口方法一调就记，并当场失败。
// 设备名、家目录、路径都是假的；不碰本机真实 herdr、真实 Gemini App。
//
// 只读命令（argv 原样执行，m1 = onLocalCore: true，其余按 machineName）：
//   uname → Darwin / Linux；printenv HOME → 家目录；ioreg → 锁屏时带 CGSSessionScreenIsLocked；
//   test <flag> <路径> → Gemini.app、技能文件、~/.local/bin/agent-desktop 照设备状态；which agent-desktop → 装了才有；
//   agent-desktop status → 旧父进程继承来的授权，恒为已授权，专门制造假阳性；别的子命令不算只读。
// 新开终端里的 agent-desktop status 按 herdrCoreAx 回 JSON；没装时退出码 127、屏幕是「command not found」。
// git clone / npm install 记成副作用，并当作装上了对应依赖。
import type { HerdrReadResult, HerdrExecResult, HerdrRunParams, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { HerdrWaitParams, HerdrWaitResult } from "../adapters/herdr-cross-machine-types.ts";
import { fakeHcExecResult, type FakeHcExecOutput } from "../adapters/herdr-exec-test-fixture.ts";
import {
  createGeminiAppPreflightChecker, type GeminiAppCheckItem, type GeminiAppPreflightChecker, type GeminiAppPreflightDeps,
} from "./work-group-gemini-preflight.ts";

export const HOME = "/Users/dev";
const LOCAL = "m1";

export interface MacFacts {
  os: "Darwin" | "Linux";
  geminiInstalled: boolean;
  geminiLoggedIn: boolean;
  /** 新开终端（Herdr Core.app 拉起）里 agent-desktop 看到的辅助功能授权。 */
  herdrCoreAx: boolean;
  locked: boolean;
  skill: boolean;
  agentDesktop: boolean;
}

const GOOD_MAC: Readonly<MacFacts> = {
  os: "Darwin", geminiInstalled: true, geminiLoggedIn: true, herdrCoreAx: true, locked: false, skill: true, agentDesktop: true,
};

/** 改掉某条命令的回答：返回 undefined 时照设备状态回；返回 Error 时这次调用直接失败（断线）。 */
type ExecOverride = (argv: readonly string[]) => FakeHcExecOutput | Error | undefined;

export interface FleetOptions {
  readonly exec?: ExecOverride;
  /** 新开终端的屏幕文字；缺省按 herdrCoreAx 回 agent-desktop 的 JSON。 */
  readonly screen?: string;
  readonly wait?: Partial<HerdrWaitResult>;
  /** 清理探测终端时 kill / remove 都报错。 */
  readonly cleanupDenied?: boolean;
  readonly deps?: Partial<GeminiAppPreflightDeps>;
}

function axJson(granted: boolean): string {
  const permissions = { accessibility: { state: granted ? "granted" : "denied" } };
  return `${JSON.stringify({ version: "2.7", ok: true, command: "status", data: { permissions, platform: "macos" } })}\n`;
}

function pathExists(f: MacFacts, path: string): boolean {
  if (path === "/Applications/Gemini.app") return f.geminiInstalled;
  if (path.startsWith(`${HOME}/.agents/skills/gemini-task-worker/`)) return f.skill;
  return path === `${HOME}/.local/bin/agent-desktop` && f.agentDesktop;
}

const isAxStatus = (argv: readonly string[]): boolean => argv.join(" ") === "agent-desktop status";

function readOnlyReply(f: MacFacts, argv: readonly string[]): FakeHcExecOutput | null {
  const [bin = "", ...args] = argv;
  const exists = (yes: boolean): FakeHcExecOutput => ({ code: yes ? 0 : 1 });
  const table: Readonly<Record<string, () => FakeHcExecOutput | null>> = {
    uname: () => ({ stdout: `${f.os}\n` }),
    printenv: () => ({ stdout: `${HOME}\n` }),
    ioreg: () => ({ stdout: `<plist><dict>${f.locked ? "<key>CGSSessionScreenIsLocked</key><true/>" : ""}</dict></plist>\n` }),
    test: () => exists(pathExists(f, args[1] ?? "")),
    which: () => exists(f.agentDesktop),
    "agent-desktop": () => (isAxStatus(argv) ? { stdout: axJson(true) } : null),
  };
  return table[bin]?.() ?? null;
}

/** 按 ES6 class 写：端口方法靠 `this.#fleet` 读状态，被解构成裸函数一调就抛 TypeError。 */
class FakeMacClient {
  readonly #fleet: FakeMacFleet;

  constructor(fleet: FakeMacFleet) {
    this.#fleet = fleet;
  }

  execOnMachine(params: RemoteExecParams): Promise<HerdrExecResult> {
    const machine = params.onLocalCore === true ? LOCAL : params.machineName;
    const reply = this.#fleet.exec(machine, params.argv);
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(fakeHcExecResult(reply));
  }

  waitTerminal(params: HerdrWaitParams): Promise<HerdrWaitResult> {
    return Promise.resolve({ terminal: params.terminal, ended: true, reason: "exited", exit_code: this.#fleet.installedOn(params.terminal) ? 0 : 127, ...this.#fleet.options.wait });
  }

  readTerminalScreen(params: { readonly terminal: string }): Promise<HerdrReadResult> {
    return Promise.resolve({ text: this.#fleet.screenOf(params.terminal), complete: true, how: "plain" });
  }
}

export class FakeMacFleet {
  readonly options: FleetOptions;
  readonly runs: HerdrRunParams[] = [];
  readonly killed: string[] = [];
  readonly removed: string[] = [];
  /** 只读词表之外的动作，形如「设备: 命令」。 */
  readonly sideEffects: string[] = [];
  readonly checker: GeminiAppPreflightChecker;
  readonly deps: GeminiAppPreflightDeps;
  readonly #facts: ReadonlyMap<string, MacFacts>;
  readonly #terminals = new Map<string, string>();

  /** 键是设备名（m1 = 主控机本机），值在「四项全过、依赖齐全」上覆盖。 */
  constructor(devices: Readonly<Record<string, Partial<MacFacts>>>, options: FleetOptions = {}) {
    this.options = options;
    this.#facts = new Map(Object.entries(devices).map(([name, patch]) => [name, { ...GOOD_MAC, ...patch }]));
    this.deps = {
      client: new FakeMacClient(this),
      dispatch: {
        runTerminal: (params) => Promise.resolve(this.#open(params)),
        killTerminal: ({ terminal }) => this.#clean("kill", this.killed, terminal, { ...terminalOf(terminal, { argv: [] }), state: "finished" }),
        removeTerminal: ({ terminal }) => this.#clean("remove", this.removed, terminal, { removed: terminal }),
        writeFile: ({ path, on }) => this.#forbid(on, `writeFile ${path}`),
        sendToTerminal: ({ terminal, text }) => this.#forbid(this.#terminals.get(terminal), `sendToTerminal ${text}`),
        sendTerminalKeys: ({ terminal, keys }) => this.#forbid(this.#terminals.get(terminal), `sendTerminalKeys ${keys.join(" ")}`),
        typeSlashCommand: ({ terminal, command }) => this.#forbid(this.#terminals.get(terminal), `typeSlashCommand ${command}`),
        clearTypedSlashCommand: ({ terminal }) => this.#forbid(this.#terminals.get(terminal), "clearTypedSlashCommand"),
        setDoc: ({ name, on }) => this.#forbid(on, `setDoc ${name}`),
      },
      isGeminiLoggedIn: ({ machine }) => Promise.resolve(this.#device(machine).geminiInstalled && this.#device(machine).geminiLoggedIn),
      ...options.deps,
    };
    this.checker = createGeminiAppPreflightChecker(this.deps);
  }

  exec(machine: string, argv: readonly string[]): FakeHcExecOutput | Error {
    const facts = this.#device(machine);
    const reply = readOnlyReply(facts, argv);
    if (reply === null) this.sideEffects.push(`${machine}: ${argv.join(" ")}`);
    const override = this.options.exec?.(argv);
    if (override !== undefined) return override;
    if (argv[0] === "git") facts.skill = true;
    if (argv[0] === "npm") facts.agentDesktop = true;
    return reply ?? {};
  }

  /** 不认识的终端（含没给地址）按没装算。 */
  installedOn(terminal: string | undefined): boolean {
    const machine = this.#terminals.get(terminal ?? "");
    return machine !== undefined && this.#device(machine).agentDesktop;
  }

  screenOf(terminal: string): string {
    if (!this.installedOn(terminal)) return "zsh: command not found: agent-desktop\n";
    return this.options.screen ?? axJson(this.#device(this.#terminals.get(terminal) ?? "").herdrCoreAx);
  }

  #device(machine: string): MacFacts {
    const found = this.#facts.get(machine);
    if (found === undefined) throw new Error(`unknown machine "${machine}"`);
    return found;
  }

  #open(params: HerdrRunParams): HerdrTerminal {
    this.runs.push(params);
    const machine = params.on ?? LOCAL;
    if (!isAxStatus(params.argv)) this.sideEffects.push(`${machine}: terminal ${params.argv.join(" ")}`);
    const address = `${machine === LOCAL ? "" : `${machine}/`}t${String(this.runs.length + 100)}`;
    this.#terminals.set(address, machine);
    return terminalOf(address, params);
  }

  #forbid(machine: string | undefined, action: string): Promise<never> {
    this.sideEffects.push(`${machine ?? LOCAL}: ${action}`);
    return Promise.reject(new Error(`${action} is not part of the Gemini App preflight`));
  }

  #clean<T>(what: string, log: string[], terminal: string, done: T): Promise<T> {
    if (this.options.cleanupDenied === true) return Promise.reject(new Error(`${what} denied`));
    log.push(terminal);
    return Promise.resolve(done);
  }
}

function terminalOf(address: string, params: HerdrRunParams): HerdrTerminal {
  return {
    address, parent: null, labels: { ...(params.labels ?? {}) }, argv: [...params.argv], cwd: params.cwd ?? HOME, state: "live",
    created_ms: 1, title: "", turn: 0, reported: false,
  };
}

export function checkOf(result: { readonly checks: readonly GeminiAppCheckItem[] }, id: string): GeminiAppCheckItem {
  const found = result.checks.find((c) => c.id === id);
  if (found === undefined) throw new Error(`no "${id}" check in ${JSON.stringify(result.checks)}`);
  return found;
}
