// #910 验收测试夹具（一）：把三套已有的假东西拼成真后台 startServer 用的同一对 herdr 端口，不绑工人内部函数名。
// - #855 的 SpawnCore（假 herdr-core + 假设备 FakeDevices + 内存文件系统）：起终端、投放、派活前预检、模型核对、worktree；
// - #874 的 FakeFleet（只有 box2 一台，macOS）：原话纯哈希快照落地的远端私有目录。argv 或路径里带 hub-quote-snapshot 的
//   machine.exec / file.write，以及 file.read，都转给它（主控机 m1 从不是快照目标，碰了它会记违规）；
// - Gemini App 4 项预检要碰的探测（见下）。
// 另外：每份事件快照都带上本机 herdr-core 身份 localCore = { id: LOCAL_CORE_ID }（真后台从 hello 拿到的那份），
// 后台据此把 m1 对齐到本机真实设备 id；每次 machine.exec / file.write / terminal.run 按先后记进 timeline。
//
// 家目录：每台设备一律 /home/orca-<设备名>，printenv HOME 照此回（与 #874 假设备的家目录一致）。
// Gemini App 预检探测约定（prepareMac 登记过的设备才算 macOS 能力设备；uname -s 一律 Darwin）：
//   test -d /Applications/Gemini.app、test -f <家>/.agents/skills/gemini-task-worker/{SKILL.md,scripts/gemini_ctl.py}、
//   test -x <家>/.local/bin/agent-desktop 照内存文件系统；which agent-desktop 装了才有；
//   ioreg -n Root -d1 -a 锁屏时带 <key>CGSSessionScreenIsLocked</key><true/>；
//   登录态：pgrep / defaults / mdfind / osascript / lsappinfo 这类只读探测在「装了且登录」时退出码 0、stdout 含 Gemini，否则退出码 1；
//   新开终端里的 agent-desktop status|permissions：屏幕文字回 agent-desktop 的 JSON（辅助功能授权 granted / denied）。
import { posix } from "node:path";
import type {
  HerdrFileWriteParams, HerdrFileWriteResult,
} from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers, HerdrClientPort, HerdrExecResult, HerdrReadParams, HerdrReadResult, HerdrRunParams, HerdrTerminal,
  RemoteExecParams,
} from "../adapters/herdr-types.ts";
import type { FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";
import { SpawnCore, type RunRecord } from "./work-groups-855-core-test-fixture.ts";
import { FakeFleet } from "./work-groups-874-fleet-test-fixture.ts";
import type { FileView } from "./work-groups-874-remote-fs-test-fixture.ts";

export const LOCAL_CORE_ID = "hub-core-id";
const LOCAL = "m1";
const QUOTE_MARK = "hub-quote-snapshot";
const LOGIN_PROBES: ReadonlySet<string> = new Set(["pgrep", "defaults", "mdfind", "osascript", "lsappinfo"]);
const SQLITE_HEADER = "SQLite format 3\0";
const SIDE_EFFECT_WORDS: readonly string[] = ["mktemp", "worktree", "clone", "npm"];
const UNLOCKED = "<plist><dict><key>IOConsoleUsers</key><array><dict><key>kCGSSessionOnConsoleKey</key><true/></dict></array></dict></plist>\n";
const LOCKED = UNLOCKED.replace("<dict><key>", "<dict><key>CGSSessionScreenIsLocked</key><true/><key>");

export interface MacFacts {
  installed: boolean;
  loggedIn: boolean;
  /** 新开终端里 Herdr Core.app 的辅助功能授权。 */
  ax: boolean;
  locked: boolean;
  skill: boolean;
  agentDesktop: boolean;
}

const GOOD_MAC: Readonly<MacFacts> = { installed: true, loggedIn: true, ax: true, locked: false, skill: true, agentDesktop: true };

export interface TimelineEntry {
  readonly kind: "exec" | "write" | "run";
  readonly machine: string;
  readonly detail: string;
  /** 转给 #874 假设备（原话快照私有目录）的调用。 */
  readonly quote: boolean;
  /** 带 orca.role 标签的角色终端（预检探测终端不算）。 */
  readonly role: boolean;
  /** 这一步发生时，box2 私有目录里是否已有落定的快照文件（见 settledSnapshot）。 */
  readonly quoteReady: boolean;
}

interface Out {
  readonly code?: number;
  readonly stdout?: string;
}

const homeOf = (machine: string): string => `/home/orca-${machine}`;

const machineOf = (on: string | undefined): string => (on === undefined || on === LOCAL ? LOCAL : on);

function withLocalCore(handlers: HerdrClientHandlers): HerdrClientHandlers {
  return {
    ...handlers,
    onSnapshot: (snapshot) => handlers.onSnapshot({ ...snapshot, localCore: { id: LOCAL_CORE_ID, name: "hub-core" } }),
  };
}

function axScreen(sub: string, granted: boolean): string {
  const ax = { accessibility: { state: granted ? "granted" : "denied" } };
  const data = sub === "permissions" ? ax : { permissions: ax, platform: "macos" };
  return `${JSON.stringify({ version: "2.7", ok: true, command: sub, data })}\n`;
}

export class WiringCore {
  readonly spawn: SpawnCore;
  readonly quote = new FakeFleet({ box2: { os: "Darwin" } });
  readonly timeline: TimelineEntry[] = [];
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  readonly #macs = new Map<string, MacFacts>();

  constructor(base: FakeWorkGroupCore) {
    this.spawn = new SpawnCore(base);
    const inner = this.spawn.client;
    this.client = {
      ...inner,
      start: (handlers) => inner.start(withLocalCore(handlers)),
      execOnMachine: (params) => this.#exec(params),
      readFile: (params) => this.quote.client.readFile(params),
      readTerminalScreen: (params) => Promise.resolve(this.#screen(params)),
    };
    this.dispatch = {
      ...this.spawn.dispatch,
      runTerminal: (params) => this.#run(params),
      writeFile: (params) => this.#write(params),
    };
  }

  /** 把 `machine` 登记成一台 macOS 设备（默认 4 项全过、依赖齐全），`patch` 覆盖其中几项。 */
  prepareMac(machine: string, patch: Partial<MacFacts> = {}): void {
    const facts: MacFacts = { ...GOOD_MAC, ...patch };
    this.#macs.set(machine, facts);
    const fs = this.spawn.devices.fs;
    const home = homeOf(machine);
    if (facts.installed) fs.mkdir(machine, "/Applications/Gemini.app", 0o755);
    if (facts.skill) {
      for (const rel of ["SKILL.md", "scripts/gemini_ctl.py"]) {
        fs.write(machine, `${home}/.agents/skills/gemini-task-worker/${rel}`, Buffer.from("# fake skill\n"));
      }
    }
    if (facts.agentDesktop) fs.write(machine, `${home}/.local/bin/agent-desktop`, Buffer.from("#!/bin/sh\n"));
  }

  /** 带 orca.role 标签的角色终端（按起的先后；预检探测终端不算）。 */
  roleRuns(): readonly RunRecord[] {
    return this.spawn.runs.filter((run) => run.params.labels?.["orca.role"] !== undefined);
  }

  /** 派角色的副作用：起角色终端、往设备投放文件、建投放目录 / worktree、装依赖。 */
  sideEffects(): readonly string[] {
    return [
      ...this.roleRuns().map((run) => `terminal.run ${run.params.argv.join(" ")}`),
      ...this.spawn.writes.map((w) => `file.write ${w.machine}:${w.path}`),
      ...this.spawn.devices.execs
        .filter((rec) => SIDE_EFFECT_WORDS.some((word) => rec.argv.some((arg) => arg.includes(word))))
        .map((rec) => `machine.exec ${rec.machine}: ${rec.argv.join(" ")}`),
    ];
  }

  /** box2 私有目录里已落定的 SQLite 快照文件（不算 . 开头的分片 / 临时文件）。 */
  settledSnapshot(): FileView | undefined {
    return this.quote.device("box2").fs.files().find((file) =>
      file.path.includes(QUOTE_MARK) && !posix.basename(file.path).startsWith(".") &&
      file.data.subarray(0, SQLITE_HEADER.length).toString("latin1") === SQLITE_HEADER);
  }

  #log(kind: TimelineEntry["kind"], machine: string, detail: string, quote: boolean, role = false): void {
    this.timeline.push({ kind, machine, detail, quote, role, quoteReady: this.settledSnapshot() !== undefined });
  }

  #exec(params: RemoteExecParams): Promise<HerdrExecResult> {
    const machine = params.onLocalCore === true ? LOCAL : params.machineName;
    const quote = machine !== LOCAL && params.argv.some((arg) => arg.includes(QUOTE_MARK));
    this.#log("exec", machine, params.argv.join(" "), quote);
    if (quote) return this.quote.client.execOnMachine(params);
    const probe = this.#probe(machine, params.argv);
    return probe === null ? this.spawn.client.execOnMachine(params) : Promise.resolve(fakeHcExecResult(probe));
  }

  #probe(machine: string, argv: readonly string[]): Out | null {
    const [bin = "", first = ""] = argv;
    const name = posix.basename(bin);
    const facts = this.#macs.get(machine);
    if (name === "printenv" && first === "HOME") return { stdout: `${homeOf(machine)}\n` };
    if (name === "which" && first === "agent-desktop") {
      return facts?.agentDesktop === true ? { stdout: `${homeOf(machine)}/.local/bin/agent-desktop\n` } : { code: 1 };
    }
    if (name === "ioreg") return { stdout: facts?.locked === true ? LOCKED : UNLOCKED };
    if (LOGIN_PROBES.has(name)) return facts?.installed === true && facts.loggedIn ? { stdout: "Gemini\n" } : { code: 1 };
    return null;
  }

  #screen(params: HerdrReadParams): HerdrReadResult {
    const run = this.spawn.runs.find((r) => r.address === params.terminal);
    const words = run?.params.argv.join(" ") ?? "";
    const facts = this.#macs.get(machineOf(run?.params.on));
    const sub = ["status", "permissions"].find((w) => words.includes(w));
    if (!words.includes("agent-desktop") || sub === undefined || facts === undefined) return { text: "", complete: true, how: "plain" };
    const text = facts.agentDesktop ? axScreen(sub, facts.ax) : "zsh: command not found: agent-desktop\n";
    return { text, complete: true, how: "plain" };
  }

  #run(params: HerdrRunParams): Promise<HerdrTerminal> {
    this.#log("run", machineOf(params.on), params.argv.join(" "), false, params.labels?.["orca.role"] !== undefined);
    return this.spawn.dispatch.runTerminal(params);
  }

  #write(params: HerdrFileWriteParams): Promise<HerdrFileWriteResult> {
    const machine = machineOf(params.on);
    const quote = machine !== LOCAL && params.path.includes(QUOTE_MARK);
    this.#log("write", machine, params.path, quote);
    if (quote) return this.quote.dispatch.writeFile(params);
    return this.spawn.dispatch.writeFile?.(params) ?? Promise.reject(new Error("fake core has no file.write"));
  }
}
