// 验收夹具：起旁活。在「停在框上」那套假核心（DialogCore）外面再补两样真 herdr-core 会做的事：
//
// - 起终端先查名字（0.1.23 一个个试出来的）：1–32 个 a-z 0-9 - _ .，字母或数字开头；长得像编号的（t7、t1b）不收；
//   跟同一台电脑上还活着的终端重名也不收。不合规矩报 bad name（-32602），重名报 name_taken（-32000）。
// - 起终端也可能报错（runError），错误原文里带着只该留在后台的字。
// - 框上写的目录可以跟着这次起的目录走（dialogFor）：不指定目录时，起之前不知道会建在哪。
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { vi } from "vitest";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import type { Dialog } from "./claude-startup-dialogs-test-fixture.ts";
import { allSlotRefs } from "./work-group-api-test-fixture.ts";
import { AGY_MODELS, binding, boot, call } from "./work-group-server-test-fixture.ts";
import type { RunRecord } from "./work-group-spawn-core-test-fixture.ts";
import { createTrustHarness, type TrustHarness } from "./work-groups-first-trust-test-fixture.ts";
import { rpcError, runTimed } from "./work-groups-spawn-delivery-test-fixture.ts";

const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/u;
const LOOKS_LIKE_ID = /^t[1-9][a-z0-9]*$/u;

class NamedCore {
  /** 之后起的终端停在这个框上，参数是它起在哪个目录；null 就是没有框。 */
  dialogFor: ((cwd: string) => Dialog) | null = null;
  /** 之后起终端都报这个错。 */
  runError: Error | null = null;
  /** 没收下的名字。 */
  readonly refusedNames: string[] = [];
  private readonly names = new Map<string, string>();

  constructor(h: TrustHarness) {
    const { dispatch, client } = h.spawn;
    const runTerminal = dispatch.runTerminal.bind(dispatch);
    dispatch.runTerminal = async (params) => {
      const { name, on = LOCAL_MACHINE_CODE, cwd = "" } = params;
      if (name !== undefined && (!NAME.test(name) || LOOKS_LIKE_ID.test(name))) {
        this.refusedNames.push(name);
        throw new HerdrRpcError(-32602, `bad name ${JSON.stringify(name)}: use 1-32 of a-z 0-9 - _ . starting with a letter or digit, not shaped like an id (t7)`, { kind: "invalid_params" });
      }
      const live = (await client.listTerminals(true)).terminals.filter((t) => t.state === "live").map((t) => this.names.get(t.address));
      if (name !== undefined && live.includes(`${on} ${name}`)) {
        this.refusedNames.push(name);
        throw rpcError("name_taken", `a live terminal is already named ${JSON.stringify(name)}`);
      }
      if (this.runError !== null) {
        h.spawn.runs.push({ params, address: null });
        throw this.runError;
      }
      if (this.dialogFor !== null) h.dialogs.dialog = this.dialogFor(cwd);
      const created = await runTerminal(params);
      if (name !== undefined) this.names.set(created.address, `${on} ${name}`);
      return created;
    };
  }
}

export interface SideHarness extends TrustHarness {
  readonly named: NamedCore;
}

export async function createSideHarness(): Promise<SideHarness> {
  const h = await createTrustHarness();
  return { ...h, named: new NamedCore(h) };
}

/** 起后台；三个旁活角色照默认配置，`toml` 是另外追加的几行。 */
export async function bootSide(h: SideHarness, toml: readonly string[] = []): Promise<RunningServer> {
  return (await boot(h, `${[AGY_MODELS, ...toml].join("\n")}\n`, h.spawn)).server;
}

/** 研究角色用这个账号短名；`machineIds` 是写了绑定的那几台电脑。 */
export function accountToml(alias: string, machineIds: readonly string[]): readonly string[] {
  return ["[roles.researcher]", `account_alias = "${alias}"`, ...machineIds.map((id) => binding(id, alias, "cswap", "1"))];
}

/** 错误原文里的记号：不该出现在给人看的话里。 */
export const RAW_MARK = "RAW-CORE-TEXT";
export const PROMPT = "**Compare the two options.** Write what you found; don't edit \"src\".";
export const SIDE_CWD = "/srv/orca/scratch/side-task";

/** 起一个旁活；默认是研究角色，起在主控机的 SIDE_CWD。`cwd: undefined` 就是不指定目录。 */
export function startSide(h: SideHarness, server: RunningServer, overrides: Readonly<Record<string, unknown>> = {}): Promise<ApiResult> {
  const body = { role: "researcher", purpose: "Compare two options", prompt: PROMPT, cwd: SIDE_CWD, ...overrides };
  return runTimed(h, () => call(server, "POST", "/side/start", body));
}

/** 起过的旁活终端，按先后。 */
export function sideRuns(h: SideHarness): readonly (RunRecord & { readonly address: string })[] {
  return h.spawn.started().filter((run) => run.params.labels?.["orca.side"] === "1");
}

export function launchedSide(h: SideHarness): RunRecord & { readonly address: string } {
  const [run] = sideRuns(h);
  if (run === undefined) throw new Error(`no side terminal was started; refused names: ${JSON.stringify(h.named.refusedNames)}`);
  return run;
}

export interface SideLeftovers {
  readonly terminals: readonly string[];
  readonly slots: readonly string[];
  /** 起它时写下、现在还在的文件，连同装它们的目录。 */
  readonly files: readonly string[];
}

export async function sideLeftovers(h: SideHarness, server: RunningServer): Promise<SideLeftovers> {
  const listed = await h.core.client.listTerminals(true);
  const written = new Set(h.spawn.writes.flatMap(({ machine, path }) => [`${machine} ${path}`, `${machine} ${posix.dirname(path)}`]));
  return {
    terminals: listed.terminals.filter((t) => t.state === "live" && t.labels["orca.side"] === "1").map((t) => t.address),
    slots: await allSlotRefs(server),
    files: [...written].filter((entry) => {
      const [machine = "", path = ""] = entry.split(" ");
      return h.spawn.devices.fs.get(machine, path) !== undefined;
    }),
  };
}

const ORCA_BIN = resolve(import.meta.dirname, "../../../cli/src/bin.ts");

/** 以子进程跑完整命令行 `orca side start`；命令行的主目录、会话全部指到临时目录。 */
export async function startSideByCli(h: SideHarness, server: RunningServer): Promise<{ readonly code: number; readonly output: string }> {
  const home = join(h.root, "side-cli-home");
  mkdirSync(join(home, "config"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config", "owner-credential.json"), `${JSON.stringify({ token: server.ownerToken })}\n`, { mode: 0o600 });
  const xdg = Object.fromEntries(["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"].map((key) => {
    const dir = join(home, key.toLowerCase());
    mkdirSync(dir, { mode: 0o700 });
    return [key, dir];
  }));
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, ORCA_HOME: home, ORCA_URL: server.baseUrl, HC_SESSION: "orca-side-launch-isolated", ...xdg };
  const args = ["side", "start", "--role", "researcher", "--purpose", "Compare two options", "--prompt", PROMPT, "--cwd", SIDE_CWD];
  const done: { result: { readonly code: number; readonly output: string } | null } = { result: null };
  execFile(process.execPath, [ORCA_BIN, ...args], { env, cwd: home, timeout: 15_000 }, (err, stdout, stderr) => {
    done.result = { code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, output: `${stdout}\n${stderr}` };
  });
  // 命令跑着的时候假核心的时间也要往前走，正在等终端的才醒得过来。
  return vi.waitUntil(async () => {
    await h.delivery.tick();
    return done.result;
  }, { interval: 100, timeout: 16_000 });
}
