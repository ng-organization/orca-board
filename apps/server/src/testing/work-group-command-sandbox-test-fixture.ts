// #1505 接线的测试共用夹具：在现成的起角色假设备（SpawnCore）外面包一层，补上带沙箱起审查要查的几样，
// 以及「终端起来就退出」。起后台、起角色、假文件系统都用现有夹具。
//
// 假设备上多认的命令（其余照旧交给 FakeDevices）：uname -s、claude --version / models、sandbox-exec、git rev-parse / remote、
// find、ls、realpath、readlink、loginctl。读文件走命令或 client.readFile 都行，两样读的是同一份假文件系统。
import { posix } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { fakeHcExecResult, type FakeHcExecOutput } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { HerdrFileReadParams, HerdrFileReadResult } from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { startGroup } from "./work-group-api-test-fixture.ts";
import { LOCAL_CORE_ID, REMOTE_ID } from "./work-group-core-test-fixture.ts";
import { DEVICE_HOME } from "./work-group-device-fs-test-fixture.ts";
import { ORIGIN_URL } from "./work-group-devices-test-fixture.ts";
import { AGY_MODELS, binding, boot } from "./work-group-server-test-fixture.ts";
import { execMachine, machineOf, type RunRecord } from "./work-group-spawn-core-test-fixture.ts";
import { createSpawnHarness, spawn, type SpawnHarness } from "./work-group-spawn-test-fixture.ts";

/** 屏幕上和命令报错里的假身份：返回、花名册、日志里都不许出现。 */
export const FAKE_EMAIL = "fake-person@example.com";
export const FAKE_TRACE = "fake-person";
/** 设备上的 Claude 只列得出这一个模型：派生审查写别的 Claude 模型，就得落到备选上。 */
const CLAUDE_MODELS = "claude-opus-5-5\n";
/** 起来就退出的终端带的退出码。 */
export const EXIT_CODE = 7;

/** 一台假 Mac 上跟沙箱有关的状况；每次起角色前可以改。 */
export interface FakeMacState {
  os: string;
  claudeVersion: FakeHcExecOutput;
  /** sandbox-exec 的退出码：1 是写不进（正常），71 是外面已经套了一层。 */
  probeCode: number;
}

/** 终端什么时候退出：`at_start` 起的时候就结束了；`before_task` 起来时活着，还没发任务就结束；`after_task` 任务发到以后结束。 */
type ExitWhen = "at_start" | "before_task" | "after_task";

export interface SandboxWorld {
  readonly h: SpawnHarness;
  readonly server: RunningServer;
  readonly groupId: string;
  readonly mac: FakeMacState;
  /** 之后起的终端按先后各自什么时候退出；没写到的一直活着。 */
  readonly exits: (ExitWhen | undefined)[];
  /** 这一轮里在设备上跑过的命令。 */
  readonly argvs: () => readonly (readonly string[])[];
  /** 下一批 sendToTerminal / writeFile / 建产出目录直接抛错。 */
  readonly broken: { send: boolean; settingsWrite: boolean; outputDir: boolean };
}

function healthyMac(): FakeMacState {
  return { os: "Darwin", claudeVersion: { stdout: "2.1.356 (Claude Code)\n" }, probeCode: 1 };
}

const ok = (stdout = ""): FakeHcExecOutput => ({ stdout });

/** 目录下面的东西；只认测试要用的 -maxdepth、-name、-path、-type。 */
function findUnder(h: SpawnHarness, machine: string, argv: readonly string[]): FakeHcExecOutput {
  const root = argv.slice(1).find((arg) => arg.startsWith("/"));
  if (root === undefined || h.spawn.devices.fs.get(machine, root) === undefined) {
    return { code: 1, stderr: `${argv[0] ?? ""}: No such file or directory\n` };
  }
  const under = h.spawn.devices.fs.under(machine, root).filter((path) => path !== posix.normalize(root));
  if (argv[0] === "ls") {
    const names = [...new Set(under.map((path) => path.slice(root.length + 1).split("/")[0] ?? ""))];
    return ok(names.map((name) => `${name}\n`).join(""));
  }
  const option = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const depth = Number(option("-maxdepth") ?? Number.POSITIVE_INFINITY);
  const glob = (pattern: string): RegExp =>
    new RegExp(`^${pattern.replaceAll(/[.+^${}()|\\]/gu, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, "u");
  const name = option("-name");
  const full = option("-path");
  const found = under.filter((path) =>
    path.slice(root.length + 1).split("/").length <= depth &&
    (name === undefined || glob(name).test(posix.basename(path))) &&
    (full === undefined || glob(full).test(path)));
  return ok(found.map((path) => `${path}\n`).join(""));
}

/** 审查在工作树里起：`-C <工作树>` 问出它自己和主检出的 `.git`。主检出按工作树路径认：`…/trees/<名>` 对 `…/repos/app`。 */
function answerGit(argv: readonly string[]): FakeHcExecOutput | null {
  if (argv[1] !== "-C") return null;
  const dir = argv[2] ?? "";
  const rest = argv.slice(3);
  if (rest[0] === "rev-parse") {
    const answers: Readonly<Record<string, string>> = {
      "--show-toplevel": dir, "--git-common-dir": `${DEVICE_HOME}/repos/app/.git`, "--git-dir": `${DEVICE_HOME}/repos/app/.git/worktrees/x`,
    };
    const lines = rest.flatMap((arg) => answers[arg] ?? []);
    return lines.length > 0 ? ok(`${lines.join("\n")}\n`) : null;
  }
  if (rest[0] !== "remote") return null;
  if (rest.length === 1) return ok("origin\n");
  return rest.includes("-v") ? ok(`origin\t${ORIGIN_URL} (fetch)\norigin\t${ORIGIN_URL} (push)\n`) : null;
}

function answerSandboxCommand(h: SpawnHarness, mac: FakeMacState, machine: string, argv: readonly string[]): FakeHcExecOutput | null {
  const [program = "", ...args] = argv;
  switch (posix.basename(program)) {
    case "uname":
      return ok(`${mac.os}\n`);
    case "claude":
      if (args[0] === "models") return ok(CLAUDE_MODELS);
      return args.includes("--version") ? mac.claudeVersion : null;
    case "cswap":
      return args.includes("models") ? ok(CLAUDE_MODELS) : null;
    case "loginctl":
      return ok("Linger=yes\n");
    case "sandbox-exec":
      return { code: mac.probeCode, stderr: `sandbox-exec: refused ${FAKE_EMAIL}\n` };
    case "printenv":
      if (args[0] === "CLAUDE_CONFIG_DIR") return { code: 1 };
      return args[0] === "HOME" && machine === LOCAL_MACHINE_CODE ? ok(`${DEVICE_HOME}\n`) : null;
    case "realpath":
    case "readlink":
      return ok(`${args.at(-1) ?? ""}\n`);
    case "find":
    case "ls":
      return findUnder(h, machine, argv);
    case "git":
      return answerGit(argv);
    default:
      return null;
  }
}

/** 审查开着沙箱开关、再派生两个审查：一个换号（cswap 2 号），一个主配置用不了、落到 agy 备选。 */
export function orchestration(commandSandbox: boolean): string {
  return [
    AGY_MODELS,
    '[ai_programs.claude_code]\nmodel_check_command = ["claude", "models"]',
    "[limits]", "supervisor_interval_seconds = 1",
    "[roles.reviewer]", ...(commandSandbox ? ["command_sandbox = true"] : []),
    "[roles.rv_account]", 'extends = "reviewer"', 'display_name = "Account reviewer"', 'account_alias = "cc-two"',
    "[roles.rv_agy]", 'extends = "reviewer"', 'display_name = "Agy reviewer"', 'model = "claude-sonnet-5-5"',
    "[roles.rv_agy.fallbacks.agy_alt]", "order = 3", 'ai_program = "agy"', 'model = "gemini-4-neon-high"',
    binding(LOCAL_CORE_ID, "cc-two", "cswap", "2"),
    binding(REMOTE_ID, "agy-helium", "agy_swap", "1"),
    binding(LOCAL_CORE_ID, "agy-helium", "agy_swap", "1"),
  ].join("\n");
}

/** 一台假后台的可变状况：测试改它，假端口照它应答。 */
interface PortState {
  readonly h: SpawnHarness;
  readonly mac: FakeMacState;
  readonly exits: (ExitWhen | undefined)[];
  readonly broken: SandboxWorld["broken"];
  readonly argvs: (readonly string[])[];
  /** 起来了、等任务发到才退出的终端。 */
  readonly pending: Set<string>;
  readonly ended: Set<string>;
}

const withExit = (state: PortState, terminal: HerdrTerminal): HerdrTerminal =>
  state.ended.has(terminal.address) ? { ...terminal, state: "finished", exit_code: EXIT_CODE } : terminal;

async function end(state: PortState, address: string): Promise<void> {
  state.pending.delete(address);
  state.ended.add(address);
  await state.h.core.finish(address);
}

function execOnDevice(state: PortState, params: RemoteExecParams): Promise<HerdrExecResult> {
  const { h, mac, broken } = state;
  state.argvs.push(params.argv);
  if (broken.outputDir && params.argv[0] !== "rm" && params.argv.some((arg) => arg.includes("orca-out."))) {
    return Promise.resolve(fakeHcExecResult({ code: 1, stderr: `mkdir: ${FAKE_EMAIL}\n` }));
  }
  const answer = answerSandboxCommand(h, mac, execMachine(params), params.argv);
  return answer === null ? h.spawn.client.execOnMachine(params) : Promise.resolve(fakeHcExecResult(answer));
}

function readDeviceFile(state: PortState, params: HerdrFileReadParams): Promise<HerdrFileReadResult> {
  const { h } = state;
  if (params.path.includes("hub-quote-snapshot")) {
    return h.spawn.client.readFile?.(params) ?? Promise.reject(new Error("fake core has no file.read"));
  }
  const node = h.spawn.devices.fs.get(machineOf(params.on), params.path);
  if (node?.kind !== "file") return Promise.reject(new HerdrRpcError(-32000, "not_found", { kind: "not_found" }));
  const text = node.data.toString("utf8");
  const lines = text.split("\n").length;
  return Promise.resolve({ text, first: 1, last: lines, lines });
}

function clientPort(state: PortState): HerdrClientPort {
  const { client } = state.h.spawn;
  return {
    ...client,
    execOnMachine: (params) => execOnDevice(state, params),
    readFile: (params) => readDeviceFile(state, params),
    listTerminals: async (all) => {
      const listed = await client.listTerminals(all);
      return { ...listed, terminals: listed.terminals.map((terminal) => withExit(state, terminal)) };
    },
    readTerminalScreen: () => Promise.resolve({ text: `Signed in as ${FAKE_EMAIL}\n`, complete: true, how: "plain" }),
  };
}

function dispatchPort(state: PortState): HerdrDispatchPort {
  const { dispatch } = state.h.spawn;
  return {
    ...dispatch,
    runTerminal: async (params) => {
      const when = state.exits.shift();
      const terminal = await dispatch.runTerminal(params);
      if (when === "at_start" || when === "before_task") await end(state, terminal.address);
      else if (when === "after_task") state.pending.add(terminal.address);
      return when === "at_start" ? withExit(state, terminal) : terminal;
    },
    sendToTerminal: async (params) => {
      if (state.broken.send) throw new Error(`link lost: ${FAKE_EMAIL}`);
      const sent = await dispatch.sendToTerminal(params);
      if (state.pending.has(params.terminal)) await end(state, params.terminal);
      return sent;
    },
    writeFile: (params) => {
      if (state.broken.settingsWrite && params.path.endsWith("/role-settings.json")) {
        return Promise.reject(new Error(`disk full: ${FAKE_EMAIL}`));
      }
      return dispatch.writeFile?.(params) ?? Promise.reject(new Error("fake core has no file.write"));
    },
  };
}

export async function bootSandboxWorld(commandSandbox: boolean): Promise<SandboxWorld> {
  const state: PortState = {
    h: await createSpawnHarness(), mac: healthyMac(), exits: [], argvs: [], pending: new Set(), ended: new Set(),
    broken: { send: false, settingsWrite: false, outputDir: false },
  };
  const { h, mac, exits, broken, argvs } = state;
  const { server } = await boot(h, `${orchestration(commandSandbox)}\n`, { client: clientPort(state), dispatch: dispatchPort(state) });
  const { groupId } = await startGroup(server);
  return { h, server, groupId, mac, exits, broken, argvs: () => argvs };
}

let tags = 0;

interface Spawned {
  readonly res: ApiResult;
  readonly worktree: { readonly worktreePath: string };
  /** 这次起角色起过的终端，按先后。 */
  readonly runs: readonly RunRecord[];
}

/** 起一个角色（默认审查、主控机、带自己的工作树）。`name` 相同的两台假设备上拿到同样的工作目录。 */
export async function spawnRole(world: SandboxWorld, extra: Readonly<Record<string, unknown>> = {}): Promise<Spawned> {
  tags += 1;
  const tag = typeof extra["name"] === "string" ? extra["name"] : `rv-${String(tags)}`;
  const worktree = {
    originUrl: ORIGIN_URL, repoPath: `${DEVICE_HOME}/repos/app`, worktreePath: `${DEVICE_HOME}/trees/${tag}`,
    branch: `feat/${tag}`, baseRef: "origin/main",
  };
  const before = world.h.spawn.runs.length;
  const res = await spawn(world.server, world.groupId, {
    role: "reviewer", name: tag, ticket: 1505, prompt: "Review the change.", worktree, ...extra,
  });
  return { res, worktree, runs: world.h.spawn.runs.slice(before) };
}

interface Launched {
  readonly machine: string;
  readonly roleDir: string;
  readonly outputDir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly argv: readonly string[];
  readonly settings: string;
  readonly charter: string;
  readonly left: (dir: string) => readonly string[];
}

/** 一次起终端实际交给设备的东西。 */
export function launched(world: SandboxWorld, run: RunRecord): Launched {
  const env = run.params.env ?? {};
  const machine = machineOf(run.params.on);
  const roleDir = (env["PATH"] ?? "").split(":")[0] ?? "";
  const outputDir = roleDir.replace("orca-role.", "orca-out.");
  const read = (name: string): string =>
    world.h.spawn.writes.filter((write) => write.machine === machine && write.path === posix.join(roleDir, name)).at(-1)?.data.toString("utf8") ?? "";
  return {
    machine, roleDir, outputDir, env, argv: run.params.argv,
    settings: read("role-settings.json"), charter: read("role-charter.md"),
    left: (dir: string): readonly string[] => world.h.spawn.leftovers(machine, dir),
  };
}

/** 换掉每次都不同的东西（角色目录名、后台端口、组号、凭证），两台假后台起出来的就能逐字比。 */
export function comparable(world: SandboxWorld, run: RunRecord): string {
  const { roleDir, argv, settings, charter, env } = launched(world, run);
  const text = JSON.stringify({ argv, settings, charter, env, cwd: run.params.cwd })
    .replaceAll(roleDir, "<role-dir>")
    .replaceAll(world.groupId, "<group>")
    .replaceAll(env["ORCA_API_URL"] ?? "<api>", "<api>");
  return text;
}

/** 这台假设备上所有还在的产出目录。 */
export function outputDirs(world: SandboxWorld, machine: string): readonly string[] {
  return world.h.spawn.leftovers(machine, "/tmp").filter((path) => path.startsWith("/tmp/orca-out."));
}
