// #862 验收测试夹具：几台内存里的假设备（macOS / Linux），回放 Gemini App 预检会碰到的只读命令，
// 另记下一切「只读词表之外」的动作（安装、改系统设置、打开 App……）当作副作用，供测试判定「检查时绝不动手」「只往家目录装」。
// 设备名、家目录、路径都是假的；不碰本机真实 herdr、真实 Gemini App。
//
// 假设备认得的只读命令（argv 原样执行，不经 shell；程序名按 basename 比较）：
//   经 client.execOnMachine（m1 = onLocalCore: true，其余按 machineName）：
//     uname [-s]                                  → Darwin / Linux
//     test|[ -d|-e|-f|-r|-x|-s <路径> ]、ls [-d] <路径>、stat <路径>
//         存在的路径：以 /Gemini.app 结尾（装了 Gemini App 时）、含 /skills/gemini-task-worker（装了技能时）、
//         以 /agent-desktop 结尾（装了 agent-desktop 时）、家目录本身；~/… 与 $HOME/… 按家目录展开
//     which|command -v <程序>                     → agent-desktop 装了才有；常见系统程序都有
//     printenv HOME、id -un|-u、whoami            → 家目录 / 用户名
//     ioreg -n Root -d1 [-a]                       → 锁屏时 IOConsoleUsers 里带 CGSSessionScreenIsLocked = Yes / <true/>，没锁屏时不带
//     agent-desktop status|permissions|version|--version → 这条路继承旧父进程的授权（parentAx），用来抓「假阳性」
//     pgrep …、defaults read …、mdfind …、sw_vers … → 只读
//   经 dispatch.runTerminal（新开终端，on 省略 = m1）+ client.waitTerminal（exit_code）+ client.readTerminalScreen（屏幕文字）：
//     argv 里含 agent-desktop 且含 status / permissions → 该终端由 Herdr Core.app 拉起，按 herdrCoreAx 回 JSON：
//     {"ok":true,"command":"status","data":{"permissions":{"accessibility":{"state":"granted"|"denied"}}}}
//     （permissions 子命令时 data 直接是 {"accessibility":{"state":…}}）；没装 agent-desktop 时退出码 127
//   isGeminiLoggedIn({ machine })                → 装了且登录了才为 true
// 其余一切 execOnMachine / runTerminal / writeFile / sendToTerminal / sendTerminalKeys 都记为副作用，并回成功；
// 副作用文字里出现 gemini-task-worker / agent-desktop 时视为装上了对应依赖（之后再查就不缺）。
import type {
  HerdrFileWriteParams, HerdrFileWriteResult, HerdrWaitParams, HerdrWaitResult,
} from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientPort, HerdrExecResult, HerdrReadParams, HerdrReadResult, HerdrRunParams, HerdrTerminal, RemoteExecParams,
} from "../adapters/herdr-types.ts";

export const HOME = "/Users/dev";
const LOCAL = "m1";
const STATUS_WORDS = ["status", "permissions"];

export interface MacFacts {
  os: "Darwin" | "Linux";
  geminiInstalled: boolean;
  geminiLoggedIn: boolean;
  /** 新开终端（Herdr Core.app 拉起）里 agent-desktop 看到的辅助功能授权。 */
  herdrCoreAx: boolean;
  /** machine.exec / 旧父终端继承来的授权；默认 true，专门制造假阳性。 */
  parentAx: boolean;
  locked: boolean;
  skill: boolean;
  agentDesktop: boolean;
}

const GOOD_MAC: Readonly<MacFacts> = {
  os: "Darwin", geminiInstalled: true, geminiLoggedIn: true, herdrCoreAx: true, parentAx: true,
  locked: false, skill: true, agentDesktop: true,
};

export interface SideEffect {
  readonly via: "exec" | "terminal" | "writeFile" | "send";
  readonly machine: string;
  readonly argv: readonly string[];
  readonly text: string;
}

export interface FakeFleet {
  readonly client: Pick<HerdrClientPort, "execOnMachine" | "waitTerminal" | "readTerminalScreen">;
  readonly dispatch: HerdrDispatchPort;
  readonly isGeminiLoggedIn: (input: { readonly machine: string }) => Promise<boolean>;
  readonly runs: HerdrRunParams[];
  readonly sideEffects: SideEffect[];
}

type Reply = { readonly code: number; readonly out?: string } | Error;
const ok = (out = ""): Reply => ({ code: 0, out });
const bad = (code = 1): Reply => ({ code });

const baseName = (raw: string | undefined): string => (raw ?? "").split("/").pop() ?? "";

function expandHome(path: string): string {
  if (path === "~" || path === "$HOME") return HOME;
  if (path.startsWith("~/")) return `${HOME}/${path.slice(2)}`;
  if (path.startsWith("$HOME/")) return `${HOME}/${path.slice(6)}`;
  return path.replace(/\/+$/u, "");
}

function pathExists(f: MacFacts, raw: string): boolean {
  const path = expandHome(raw);
  if (path.endsWith("/Gemini.app")) return f.geminiInstalled;
  if (path.includes("/skills/gemini-task-worker")) return f.skill;
  if (path.endsWith("/agent-desktop")) return f.agentDesktop;
  return path === HOME;
}

function axJson(sub: string, granted: boolean): string {
  const ax = { accessibility: { state: granted ? "granted" : "denied" } };
  const data = sub === "permissions" ? ax : { permissions: ax, platform: "macos" };
  return `${JSON.stringify({ version: "2.7", ok: true, command: sub, data })}\n`;
}

function ioregReply(f: MacFacts, args: readonly string[]): Reply {
  if (f.os !== "Darwin") return new Error("spawn ioreg ENOENT");
  if (args.includes("-a")) {
    const lock = f.locked ? "<key>CGSSessionScreenIsLocked</key><true/>" : "";
    return ok(`<plist><dict><key>IOConsoleUsers</key><array><dict>${lock}<key>kCGSSessionOnConsoleKey</key><true/></dict></array></dict></plist>\n`);
  }
  const lock = f.locked ? '"CGSSessionScreenIsLocked"=Yes,' : "";
  return ok(`+-o Root  <class IORegistryEntry>\n    "IOConsoleUsers" = ({${lock}"kCGSSessionOnConsoleKey"=Yes})\n`);
}

function whichReply(f: MacFacts, name: string | undefined): Reply {
  if (name === "agent-desktop") return f.agentDesktop ? ok(`${HOME}/.local/bin/agent-desktop\n`) : bad();
  return name !== undefined && ["uname", "ioreg", "test", "python3", "pgrep", "curl"].includes(name) ? ok(`/usr/bin/${name}\n`) : bad();
}

function agentDesktopReply(f: MacFacts, args: readonly string[]): Reply | null {
  if (!f.agentDesktop) return new Error("spawn agent-desktop ENOENT");
  const sub = args[0] ?? "";
  if (STATUS_WORDS.includes(sub)) return ok(axJson(sub, f.parentAx));
  return ["version", "--version"].includes(sub) ? ok("agent-desktop 1.4.0\n") : null;
}

function pathReply(f: MacFacts, args: readonly string[]): Reply {
  const target = args.filter((a) => !a.startsWith("-") && a !== "]").pop();
  return target !== undefined && pathExists(f, target) ? ok(`${expandHome(target)}\n`) : bad();
}

const READ_ONLY_PROBES = new Set(["pgrep", "defaults", "mdfind", "sw_vers"]);

function readOnlyReply(f: MacFacts, argv: readonly string[]): Reply | null {
  const [bin, ...args] = [baseName(argv[0]), ...argv.slice(1)];
  if (bin === "command" && args[0] === "-v") return whichReply(f, args[1]);
  if (bin === "defaults" && args[0] !== "read") return null;
  if (READ_ONLY_PROBES.has(bin)) return f.geminiInstalled ? ok("/Applications/Gemini.app\n") : bad();
  const table: Readonly<Record<string, () => Reply | null>> = {
    uname: () => ok(`${f.os}\n`),
    test: () => pathReply(f, args), "[": () => pathReply(f, args), ls: () => pathReply(f, args), stat: () => pathReply(f, args),
    which: () => whichReply(f, args[0]),
    printenv: () => (args[0] === "HOME" ? ok(`${HOME}\n`) : null),
    id: () => ok(args.includes("-u") ? "501\n" : "dev\n"), whoami: () => ok("dev\n"),
    ioreg: () => ioregReply(f, args),
    "agent-desktop": () => agentDesktopReply(f, args),
  };
  const handler = table[bin];
  return handler === undefined ? null : handler();
}

function freshTerminalReply(f: MacFacts, argv: readonly string[]): { readonly code: number; readonly screen: string } | null {
  const words = argv.join(" ").split(/\s+/u);
  if (!words.some((w) => baseName(w) === "agent-desktop")) return null;
  const sub = STATUS_WORDS.find((w) => words.includes(w));
  if (sub === undefined) return null;
  if (!f.agentDesktop) return { code: 127, screen: "zsh: command not found: agent-desktop\n" };
  return { code: 0, screen: axJson(sub, f.herdrCoreAx) };
}

function terminalRecord(address: string, p: HerdrRunParams): HerdrTerminal {
  return {
    address, parent: null, labels: { ...(p.labels ?? {}) }, argv: [...p.argv], cwd: p.cwd ?? HOME, state: "live",
    created_ms: 1, title: "", turn: 0, reported: false,
  };
}

interface FleetState {
  readonly facts: Map<string, MacFacts>;
  readonly terminals: Map<string, { readonly code: number; readonly screen: string }>;
  readonly owners: Map<string, string>;
  readonly runs: HerdrRunParams[];
  readonly sideEffects: SideEffect[];
}

function deviceOf(st: FleetState, machine: string): MacFacts {
  const found = st.facts.get(machine);
  if (found === undefined) throw new Error(`unknown machine "${machine}"`);
  return found;
}

function recordEffect(st: FleetState, via: SideEffect["via"], target: string, argv: readonly string[], extra = ""): void {
  const machine = st.owners.get(target) ?? target;
  const text = [...argv, extra].join(" ").trim();
  st.sideEffects.push({ via, machine, argv: [...argv], text });
  const f = st.facts.get(machine);
  if (f === undefined) return;
  if (text.includes("gemini-task-worker")) f.skill = true;
  if (text.includes("agent-desktop")) f.agentDesktop = true;
}

function lookupTerminal(st: FleetState, terminal: string | undefined): { readonly code: number; readonly screen: string } {
  const hit = terminal === undefined ? undefined : st.terminals.get(terminal);
  if (hit === undefined) throw new Error(`unknown terminal "${String(terminal)}"`);
  return hit;
}

function fleetClient(st: FleetState): FakeFleet["client"] {
  return {
    execOnMachine: (p: RemoteExecParams): Promise<HerdrExecResult> => {
      const machine = p.onLocalCore === true ? LOCAL : p.machineName;
      const reply = readOnlyReply(deviceOf(st, machine), p.argv);
      if (reply === null) {
        recordEffect(st, "exec", machine, p.argv, p.cwd ?? "");
        return Promise.resolve(fakeHcExecResult({ code: 0 }));
      }
      if (reply instanceof Error) return Promise.reject(reply);
      return Promise.resolve(fakeHcExecResult({ code: reply.code, stdout: reply.out ?? "", stderr: reply.code === 0 ? "" : "error: simulated" }));
    },
    waitTerminal: (p: HerdrWaitParams): Promise<HerdrWaitResult> =>
      Promise.resolve({ terminal: p.terminal, ended: true, reason: "exited", exit_code: lookupTerminal(st, p.terminal).code }),
    readTerminalScreen: (p: HerdrReadParams): Promise<HerdrReadResult> =>
      Promise.resolve({ text: lookupTerminal(st, p.terminal).screen, complete: true, how: "plain" }),
  };
}

function fleetDispatch(st: FleetState): HerdrDispatchPort {
  return {
    runTerminal: (p: HerdrRunParams): Promise<HerdrTerminal> => {
      st.runs.push(p);
      const machine = p.on ?? LOCAL;
      const address = `${machine === LOCAL ? "" : `${machine}/`}t${String(st.runs.length + 100)}`;
      st.owners.set(address, machine);
      const reply = freshTerminalReply(deviceOf(st, machine), p.argv);
      if (reply === null) recordEffect(st, "terminal", machine, p.argv, p.cwd ?? "");
      st.terminals.set(address, reply ?? { code: 0, screen: "" });
      return Promise.resolve(terminalRecord(address, p));
    },
    writeFile: (p: HerdrFileWriteParams): Promise<HerdrFileWriteResult> => {
      recordEffect(st, "writeFile", p.on ?? LOCAL, [p.path], p.cwd ?? "");
      return Promise.resolve({ path: p.path, bytes: Buffer.from(p.dataBase64, "base64").length });
    },
    sendToTerminal: (p) => { recordEffect(st, "send", p.terminal, [p.text]); return Promise.resolve({ turn: 1 }); },
    sendTerminalKeys: (p) => { recordEffect(st, "send", p.terminal, p.keys); return Promise.resolve({ turn: 1 }); },
    killTerminal: (p) => Promise.resolve({ ...terminalRecord(p.terminal, { argv: [] }), state: "finished" }),
    removeTerminal: (p) => Promise.resolve({ removed: p.terminal }),
  };
}

/** 一组假设备：键是设备名（m1 = 主控机本机），值在 GOOD_MAC 上覆盖。 */
export function fakeFleet(devices: Readonly<Record<string, Partial<MacFacts>>>): FakeFleet {
  const st: FleetState = {
    facts: new Map(Object.entries(devices).map(([name, patch]) => [name, { ...GOOD_MAC, ...patch }])),
    terminals: new Map(), owners: new Map(), runs: [], sideEffects: [],
  };
  const isGeminiLoggedIn = (input: { readonly machine: string }): Promise<boolean> => {
    const f = deviceOf(st, input.machine);
    return Promise.resolve(f.geminiInstalled && f.geminiLoggedIn);
  };
  return { client: fleetClient(st), dispatch: fleetDispatch(st), isGeminiLoggedIn, runs: st.runs, sideEffects: st.sideEffects };
}

export type LoadedModule = Readonly<Record<string, unknown>>;

/** 运行时按路径（相对 apps/server/src/）加载还不存在的生产模块：编译期不绑它的类型，运行时缺模块或缺导出就红。 */
export async function loadOptionalModule(fromServerSrc: string): Promise<LoadedModule> {
  const url = new URL(`../${fromServerSrc}`, import.meta.url);
  const loaded: unknown = await import(url.href).catch((err: unknown) => {
    throw new Error(`#862 pending: apps/server/src/${fromServerSrc} failed to load: ${String(err)}`);
  });
  if (typeof loaded !== "object" || loaded === null) throw new Error(`${fromServerSrc} did not export a module object`);
  return Object.fromEntries(Object.entries(loaded));
}

/** 取一个导出函数，统一包成「参数 unknown、返回 Promise<unknown>」。 */
export function exportedFn(mod: LoadedModule, name: string): (...args: unknown[]) => Promise<unknown> {
  const fn = mod[name];
  if (typeof fn !== "function") throw new Error(`${name} is not exported as a function`);
  return async (...args) => {
    const out: unknown = await Promise.resolve(Reflect.apply(fn, undefined, args));
    return out;
  };
}

export const field = (value: unknown, key: string): unknown =>
  (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined);

export const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

export const strings = (value: unknown): readonly string[] => list(value).filter((s): s is string => typeof s === "string");
