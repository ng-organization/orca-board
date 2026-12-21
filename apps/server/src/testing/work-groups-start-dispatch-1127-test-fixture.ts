// #1127 验收测试夹具：一条命令起组（固定底座 + 负责人）与起调度。真后台（startServer）+ 假 herdr-core，只经 HTTP 调用。
//
// 测试约定的接口形状（见小单 #1127 正文与补充评论）：
// - POST /work-groups：leadTerminalId 可选。不传时直起底座与负责人，可选字段 leadRole（默认 "lead"）、machine（非 "m1" 回 400
//   INVALID_INPUT）、name、cwd、prompt；返回在 { groupId, configVersion, workGroup } 之外多 baseTerminalId 与 leadLaunched: true。
// - POST /work-groups/dispatch：{ projectId, event, role?, machine?, name?, cwd? } →
//   { dispatchId, terminalId, address, machine, role, aiProgram, model, inboxDocName: "oin-dispatch" }；普通 worker / lead 回 403。
// - POST /work-groups/dispatch/report：{ from, seq, report } → { inboxDocName: "oin-dispatch", entry, duplicate }，按 from + seq 去重。
// 新字段与新接口在工人实现前不存在，测试只经 HTTP 与 Zod 解析读取，不引用尚未导出的类型。
//
// 假 herdr-core 在 #855 SpawnCore 外再包一层：terminal.run 起的终端在 terminal.list、快照与 created / labels 事件里带上
// run 时给的 name 与 parent（#805 假核心原本一律记成地址名、parent 为 null），这样后台能按名字和标签认出已有底座。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { LOCAL_MACHINE_CODE, RestrictedCredentialFileSchema, parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientHandlers, HerdrClientPort, HerdrFactEvent, HerdrRunParams, HerdrTerminal } from "../adapters/herdr-types.ts";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { FakeWorkGroupCore, toAddress } from "./work-groups-805-core-test-fixture.ts";
import { LEAD, PROJECT_ID, SETTLE, boot, okJson, runCleanups, type Booted, type Harness } from "./work-groups-805-test-fixture.ts";
import { SpawnCore, type RunRecord } from "./work-groups-855-core-test-fixture.ts";
import { absolutePath } from "./work-groups-855-fs-test-fixture.ts";

const ISSUE = 1127;
export const ACCOUNT = "agy-helium";
export const EVENT = "Issue 1127 was approved: split it into blocks and start the work groups.";
export const SMALL_LEAD_CHARTER = [
  "# Small Lead Charter 1127",
  "- Own exactly one small block of the issue and keep its scope tight.",
  "- Merge only after the verifier reports green acceptance checks.",
].join("\n");

type Launched = RunRecord & { readonly address: string };
interface TerminalMeta {
  readonly name: string | undefined;
  readonly parent: string | undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 让 terminal.run 起的终端带上 run 时给的 name / parent（列表、快照、事件三处都改）。 */
class LaunchCore {
  readonly spawn: SpawnCore;
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  private readonly meta = new Map<string, TerminalMeta>();
  private pending: TerminalMeta | null = null;

  constructor(base: FakeWorkGroupCore) {
    this.spawn = new SpawnCore(base);
    const inner = this.spawn;
    this.client = {
      ...inner.client,
      start: (handlers) => inner.client.start(this.wrap(handlers)),
      listTerminals: async (all) => {
        const listed = await inner.client.listTerminals(all);
        return { ...listed, terminals: listed.terminals.map((t) => this.patch(t)) };
      },
    };
    this.dispatch = { ...inner.dispatch, runTerminal: (params) => this.run(params) };
  }

  private async run(params: HerdrRunParams): Promise<HerdrTerminal> {
    const meta: TerminalMeta = { name: params.name, parent: params.parent };
    this.pending = meta;
    try {
      const created = await this.spawn.dispatch.runTerminal(params);
      this.meta.set(created.address, meta);
      return this.patch(created);
    } finally {
      this.pending = null;
    }
  }

  private patch(terminal: HerdrTerminal): HerdrTerminal {
    const meta = this.meta.get(terminal.address);
    if (meta === undefined) return terminal;
    return { ...terminal, ...(meta.name !== undefined ? { name: meta.name } : {}), ...(meta.parent !== undefined ? { parent: meta.parent } : {}) };
  }

  private patchData(data: unknown): unknown {
    if (!isRecord(data)) return data;
    const address = data["address"];
    const meta = typeof address === "string" ? this.meta.get(address) : undefined;
    if (meta === undefined) return data;
    return { ...data, ...(meta.name !== undefined ? { name: meta.name } : {}), ...(meta.parent !== undefined ? { parent: meta.parent } : {}) };
  }

  private patchEvent(event: HerdrFactEvent): HerdrFactEvent {
    if (event.terminal === null) return event;
    if (event.type === "created" && this.pending !== null && !this.meta.has(event.terminal)) this.meta.set(event.terminal, this.pending);
    if (event.type === "created") return { ...event, data: this.patchData(event.data) };
    if (event.type === "labels" && isRecord(event.data)) return { ...event, data: { ...event.data, record: this.patchData(event.data["record"]) } };
    return event;
  }

  private wrap(handlers: HerdrClientHandlers): HerdrClientHandlers {
    return {
      ...handlers,
      onSnapshot: (snapshot) => handlers.onSnapshot({ ...snapshot, terminals: snapshot.terminals.map((t) => this.patch(t)) }),
      onEvent: (event) => handlers.onEvent(this.patchEvent(event)),
    };
  }
}

export interface LaunchHarness extends Harness {
  readonly launch: LaunchCore;
}

const scratchDirs: string[] = [];

export async function runLaunchCleanups(): Promise<void> {
  await runCleanups();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** 一台全新的假 herdr-core：默认空环境（没有任何终端）；`existingLead` 时主控机上先有一个普通终端 m1:t1。 */
export async function createLaunchHarness(options: { readonly existingLead?: boolean } = {}): Promise<LaunchHarness> {
  const root = mkdtempSync(join(tmpdir(), "orca-wg-1127-"));
  scratchDirs.push(root);
  const work = join(root, "work");
  mkdirSync(work);
  const core = new FakeWorkGroupCore(work);
  if (options.existingLead === true) await core.addTerminal(LEAD);
  return { core, root, launch: new LaunchCore(core) };
}

const SMALL_LEAD_ROLE = [
  "[roles.lead_small]", "layer = 2", 'display_name = "Small Lead"', 'summary = "Leads one small block of an issue for #1127."',
  'invocation = "cli"', 'ai_program = "agy"', 'model = "gemini-helium-high"', `account_alias = "${ACCOUNT}"`,
  "can_spawn_children = true", 'tool_policy = "read_only"', `charter = ${JSON.stringify(SMALL_LEAD_CHARTER)}`,
];

/** 编排配置：负责人与调度配账号短名，另加一个可起下级的自定义小块负责人 lead_small；主控机与 box2 都绑了同一个账号。 */
export function bootLaunch(h: LaunchHarness): Promise<Booted> {
  const binding = (machineId: string): string[] => [
    "[[account_bindings]]", `machine_id = "${machineId}"`, `account_alias = "${ACCOUNT}"`, 'adapter = "agy_swap"', 'account_ref = "1"',
  ];
  const toml = [
    "[ai_programs.agy]", 'model_check_command = ["agy", "models", "--plain"]',
    "[roles.lead]", `account_alias = "${ACCOUNT}"`,
    "[roles.dispatcher]", `account_alias = "${ACCOUNT}"`,
    ...SMALL_LEAD_ROLE,
    ...binding("hub-core-id"), ...binding("box2-core-id"),
  ];
  return boot(h, `${toml.join("\n")}\n`, h.launch);
}

export function startDirect(server: RunningServer, body: Readonly<Record<string, unknown>> = {}, token: string = server.ownerToken): Promise<ApiResult> {
  return api(server, "POST", "/work-groups", { token, body: { projectId: PROJECT_ID, issueNumber: ISSUE, ...body } });
}

export function startDispatch(server: RunningServer, body: Readonly<Record<string, unknown>> = {}, token: string = server.ownerToken): Promise<ApiResult> {
  return api(server, "POST", "/work-groups/dispatch", { token, body: { projectId: PROJECT_ID, event: EVENT, ...body } });
}

export function reportDispatch(server: RunningServer, body: unknown, token: string): Promise<ApiResult> {
  return api(server, "POST", "/work-groups/dispatch/report", { token, body });
}

const DirectStartSchema = z.looseObject({
  groupId: z.string().regex(/^wg-1127-[a-z0-9]{6}$/u),
  baseTerminalId: z.string().min(1),
  leadLaunched: z.literal(true),
  workGroup: z.looseObject({ leadTerminalId: z.string().min(1) }),
});
export type DirectStart = z.infer<typeof DirectStartSchema>;

export function directOk(res: ApiResult, label: string): DirectStart {
  return DirectStartSchema.parse(okJson(res, label));
}

const DispatchOutputSchema = z.looseObject({
  dispatchId: z.string().min(1), terminalId: z.string().min(1), address: z.string().min(1), machine: z.string().min(1),
  role: z.string().min(1), aiProgram: z.string().min(1), model: z.string().min(1), inboxDocName: z.literal("oin-dispatch"),
});
export type DispatchOutput = z.infer<typeof DispatchOutputSchema>;

export function dispatchOk(res: ApiResult, label: string): DispatchOutput {
  return DispatchOutputSchema.parse(okJson(res, label));
}

/** 起成功的终端里第一个满足条件的；找不到就把全部 terminal.run 参数打出来。 */
function launchedWhere(h: LaunchHarness, what: string, pred: (run: Launched) => boolean): Launched {
  const found = h.launch.spawn.started().find(pred);
  if (found === undefined) throw new Error(`no terminal.run for ${what}; runs: ${JSON.stringify(h.launch.spawn.runs.map((r) => r.params))}`);
  return found;
}

export function baseRuns(h: LaunchHarness): readonly Launched[] {
  return h.launch.spawn.started().filter((run) => run.params.labels?.["orca.role"] === "base");
}

export function launchedNamed(h: LaunchHarness, name: string): Launched {
  return launchedWhere(h, `orca.name=${name}`, (run) => run.params.labels?.["orca.name"] === name);
}

export function launchedRole(h: LaunchHarness, role: string): Launched {
  return launchedWhere(h, `orca.role=${role}`, (run) => run.params.labels?.["orca.role"] === role);
}

/** 本机地址：on 为空或 m1。 */
export function isMasterRun(run: RunRecord): boolean {
  return run.params.on === undefined || run.params.on === LOCAL_MACHINE_CODE;
}

/** 把空白压成单个空格再比，免得换行 / 缩进的差别误判章程不在提示里。 */
export function squash(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** 终端收到的第一条 terminal.send 正文（等后台送出，只轮询不固定等待）。 */
export async function firstPromptTo(h: LaunchHarness, address: string): Promise<string> {
  await vi.waitFor(() => {
    expect(h.core.sendsTo(address).length, `expected a terminal.send to ${address}`).toBeGreaterThan(0);
  }, SETTLE);
  return h.core.sendsTo(address)[0]?.text ?? "";
}

export function sameTerminal(ref: string | null | undefined, address: string): boolean {
  return ref !== null && ref !== undefined && toAddress(ref) === address;
}

const LaunchEnvSchema = z.looseObject({ PATH: z.string().min(1), ORCA_TOKEN_FILE: z.string().min(1) });

export interface LaunchAssets {
  readonly env: Readonly<Record<string, string>>;
  readonly token: string;
  readonly backendUrl: string;
  readonly script: Buffer;
}

function lastWrite(h: LaunchHarness, machine: string, path: string, what: string): Buffer {
  const target = absolutePath(path);
  const found = h.launch.spawn.writes.filter((w) => w.machine === machine && w.path === target).at(-1);
  if (found === undefined) throw new Error(`${what} was not written with file.write on ${machine} at ${target}`);
  return found.data;
}

/** 从一次 terminal.run 的 env 找回投放的凭证与轻量 orca（不要求 ORCA_WORK_GROUP_ID：调度不在任何组里）。 */
export function launchAssets(h: LaunchHarness, run: RunRecord): LaunchAssets {
  const env = LaunchEnvSchema.parse(run.params.env ?? {});
  const machine = run.params.on ?? LOCAL_MACHINE_CODE;
  const dir = absolutePath(env.PATH.split(":")[0] ?? "");
  const credential = parseJson(lastWrite(h, machine, env.ORCA_TOKEN_FILE, "ORCA_TOKEN_FILE").toString("utf8"), RestrictedCredentialFileSchema);
  if (credential.backendUrl === undefined) throw new Error("staged credential file has no backendUrl");
  const script = lastWrite(h, machine, posix.join(dir, "orca"), "lightweight orca script");
  return { env: run.params.env ?? {}, token: credential.token, backendUrl: credential.backendUrl, script };
}
