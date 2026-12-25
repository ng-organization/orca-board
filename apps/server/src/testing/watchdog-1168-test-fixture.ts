// #1168 验收夹具（巡检全机 AI 1166-1：统一卡住判定、提示框规则表、误报台账与查询/反馈命令）。
// 真后台 startServer（每次新的临时 ORCA_HOME / XDG 目录，可写本机 [limits]）+ #1124 的内存假 herdr-core（SceneCore，
// 终端各字段由测试给），外面再包两样：屏幕尾部文字（readTerminalScreen）与对终端动作的记录（send / keys / slash / kill / run）。
// 后台时钟固定在 NOW（scene.core.clock.nowMs，测试可拨）。接口一律按统一契约 contract.watchdog.<名字> 上登记的
// method / path 经 HTTP 调，不绑工人内部模块；预写时契约里还没有 watchdog 分组，调用处直接报「契约里还没有 …」。
//
// ── 对外约定（写代码的工人照此对齐）──────────────────────────────────────────────────────────────
// 配置：沿用 OrchestrationLimitsSchema.stallMinutes（TOML [limits] stall_minutes），默认 20，整数 1..1440；
//   0 / 负数 / 小数在加载时报 OrchestrationConfigError，issues[0].path = "limits.stall_minutes"。
// 契约分组 contract.watchdog（ADR 0010：由统一契约自动生成 CLI `orca watchdog <名字>`；交办人凭证可调）：
//   status   无入参 → { running: boolean, lastScanAt: string | null, monitoredTerminalCount: 整数 >= 0, stallMinutes: 整数 }
//   inspect  无入参 → { scannedAt: ISO（后台时钟）, stallMinutes, terminals: Verdict[] }
//            herdr-core 列出的每个 AI 终端一条（含 finished 的），不按组 / 角色 / 项目过滤；只读，不向任何终端发字或按键。
//   Verdict = { terminalId（如 "m1:t3"）, address（herdr 地址，如 "t3"）, name, role（orca.role 标签，没有为 null）,
//               aiProgram（"agy" | "claude" | 其他程序名）, verdict: "healthy" | "stuck", reasonKind, actionKind, evidence }
//     reasonKind: null（healthy）| "quota_prompt" | "trust_prompt" | "approval_prompt" | "terminal_error"
//                 | "unexpected_exit" | "silent_timeout"
//     actionKind: "none"（healthy）| "auto_quota_relaunch"（额度框）| "auto_trust_confirm"（新启动 180 秒宽限内的信任框）
//                 | "escalate_parent"（其余卡住，叫醒父终端）| "push_owner"（对接 liaison 卡住，推交办人手机）
//     evidence = { screenTailLines: string[]（屏幕最后几行）, silentMinutes: number（距最近真实输出 / 活动的整分钟）,
//                  cpuActive: boolean, cpuSummary: 非空 string, waitingOn: null | { kind, … }（merge_queue / children / Gemini 槽位等）}
//   feedback POST { terminalId, verdict: "true_stuck" | "false_positive", reasonKind?, note? } → { id: 非空 string, recordedAt: ISO（后台时钟）}
//            verdict 不合法或缺 terminalId → 400；持久化（同一数据目录重启后台后仍在）。
//   stats    { windowDays?: 正整数（默认 7）} → { windowDays, totalCount, trueStuckCount, falsePositiveCount,
//            falsePositiveRate（0..1 = 误报数 / 总数）, byReason: { [reasonKind]: { totalCount, trueStuckCount, falsePositiveCount } } }
//            只算 recordedAt 落在 [现在 − windowDays 天, 现在] 内的记录。
// CLI：orca watchdog status | inspect | feedback --terminal-id … --verdict … [--reason-kind …] [--note …] | stats [--window-days N]，
//   stdout 打印与接口相同的 JSON，退出码 0。
// 进程树 CPU：本机按终端 pid 找整棵子孙进程树，任一子孙在用 CPU 即 cpuActive（测试用真进程：根 sh 空闲、子 shell 忙循环）。
// ─────────────────────────────────────────────────────────────────────────────────────────────
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, contract, parseJson, type ProjectSummary } from "@orca-board/contract";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer, type SessionLocatorPort, type StartServerOptions } from "../index.ts";
import { MIN, NOW, REPO_PROJECT_ID, SceneCore, terminal } from "../service/board-activity-1124-test-fixture.ts";

export { MIN, NOW };
export const SEC = 1_000;

const cleanups: (() => void | Promise<void>)[] = [];

export async function stopWatchdogScenes(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

const bare = (ref: string): string => ref.replace(/^m1:/u, "");

/** Claude Code 终端：默认 1 分钟前有动静、4 小时前创建、没有 pid（不测 CPU 时不碰真进程）。 */
export function claudeAt(address: string, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return terminal(address, { status: { state: "working", app: "claude-code", msg: "Reading files" }, status_ms: NOW - MIN, pid: null, ...patch });
}

/** agy 终端：默认 working、1 分钟前有动静、4 小时前创建、没有 pid。 */
export function agyAt(address: string, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return terminal(address, { argv: ["agy"], status: { state: "working", app: "agy" }, status_ms: NOW - MIN, pid: null, ...patch });
}

export function herdrStatus(state: HerdrStatus["state"], app: string, extra: Omit<HerdrStatus, "state" | "app"> = {}): HerdrStatus {
  return { state, app, ...extra };
}

/** 内存假 herdr-core + 屏幕尾部 + 动作记录。屏幕按 herdr 地址给（"t3"）。 */
export class WatchdogScene {
  readonly core: SceneCore;
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  private readonly actions: { readonly kind: string; readonly address: string }[] = [];

  constructor(terminals: readonly HerdrTerminal[], screens: Readonly<Record<string, string>>) {
    this.core = new SceneCore(terminals);
    this.client = {
      ...this.core.client,
      readTerminalScreen: (params) => Promise.resolve({ text: screens[bare(params.terminal)] ?? "", complete: true, how: "fake-tail", why: null }),
    };
    const base = this.core.base.dispatch;
    this.dispatch = {
      ...base,
      sendToTerminal: (params) => { this.note("send", params.terminal); return base.sendToTerminal(params); },
      sendTerminalKeys: (params) => { this.note("keys", params.terminal); return Promise.resolve({ status: null, turn: null }); },
      typeSlashCommand: (params) => { this.note("slash", params.terminal); return Promise.resolve({ status: null, turn: null }); },
      killTerminal: (params) => { this.note("kill", params.terminal); return Promise.reject(new Error("#1168 fixture refuses terminal.kill")); },
      runTerminal: (params) => { this.note("run", params.cwd ?? "?"); return Promise.reject(new Error("#1168 fixture refuses terminal.run")); },
    };
  }

  /** 后台对终端 `address` 做过的动作（send / keys / slash / kill）。 */
  actionsOn(address: string): readonly string[] {
    return this.actions.filter((a) => a.address === address).map((a) => a.kind);
  }

  private note(kind: string, ref: string): void {
    this.actions.push({ kind, address: bare(ref) });
  }
}

const WIDGETS: NonNullable<StartServerOptions["projectResolver"]> = {
  resolveProject: (): Promise<ProjectSummary> => Promise.resolve({ kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: "widgets" }),
  lookupRemoteRepo: (id) => Promise.resolve(id === REPO_PROJECT_ID ? "github.com/acme/widgets" : null),
  clearCache: () => undefined,
};
const NO_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };

export interface ConfigOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly homeDir: string;
}

/** 新的临时数据根目录（测试结束删掉）。重启后台时把同一个 root 传回 bootWatchdog。 */
function newDataRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1168-")));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

function configOptionsFor(root: string): ConfigOptions {
  return {
    env: { ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data") },
    homeDir: join(root, "home"),
  };
}

export interface WatchdogBootOptions {
  readonly terminals: readonly HerdrTerminal[];
  readonly screens?: Readonly<Record<string, string>>;
  /** 本机编排覆写（写到 ORCA_HOME/config/orchestration.toml），如 "[limits]\nstall_minutes = 7"。 */
  readonly toml?: string;
  readonly root?: string;
  /** 预打包看板目录；不给就不带页面。 */
  readonly boardDistDir?: string;
  /** 起后台前调用（共享文档里放名册、合并任务等），返回要并进 startServer 的额外选项。 */
  readonly prepare?: (scene: WatchdogScene, configOptions: ConfigOptions) => Promise<Partial<StartServerOptions>>;
}

export interface WatchdogRig {
  readonly server: RunningServer;
  readonly scene: WatchdogScene;
  readonly root: string;
  readonly stop: () => Promise<void>;
}

export async function bootWatchdog(opts: WatchdogBootOptions): Promise<WatchdogRig> {
  const root = opts.root ?? newDataRoot();
  const configOptions = configOptionsFor(root);
  if (opts.toml !== undefined) {
    mkdirSync(join(root, "orca-home", "config"), { recursive: true });
    writeFileSync(join(root, "orca-home", "config", "orchestration.toml"), `${opts.toml}\n`, "utf8");
  }
  const scene = new WatchdogScene(opts.terminals, opts.screens ?? {});
  const extra = opts.prepare !== undefined ? await opts.prepare(scene, configOptions) : {};
  const server = await bootWithBoardClock(
    (now) => startServer({
      sessionLocator: NO_SESSIONS, ...extra, configOptions, boardDistDir: opts.boardDistDir ?? "", now,
      herdrClient: scene.client, herdrDispatch: scene.dispatch, projectResolver: WIDGETS,
    }),
    () => new Date(scene.core.clock.nowMs),
  );
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await server.stop();
  };
  cleanups.push(stop);
  return { server, scene, root, stop };
}

export type WatchdogProcedure = "status" | "inspect" | "feedback" | "stats";

const RouteSchema = z.looseObject({
  "~orpc": z.looseObject({ route: z.looseObject({ method: z.enum(["GET", "POST"]), path: z.string().startsWith("/") }) }),
});

/** contract.watchdog.<name> 上登记的 HTTP method 与 path（契约里没有就报错：预写测试在主干上必红）。 */
function watchdogRoute(name: WatchdogProcedure): { readonly method: "GET" | "POST"; readonly path: string } {
  const group: unknown = Reflect.get(contract, "watchdog");
  const procedure: unknown = typeof group === "object" && group !== null ? Reflect.get(group, name) : undefined;
  const parsed = RouteSchema.safeParse(procedure);
  if (!parsed.success) throw new Error(`unified contract has no contract.watchdog.${name} yet (needs a GET/POST route with a path)`);
  return parsed.data["~orpc"].route;
}

export type WatchdogInput = Readonly<Record<string, string | number>>;

/** 按契约登记的 method / path 调 watchdog 接口；GET 把入参放查询串，POST 放 JSON 请求体。 */
export async function callWatchdog(server: RunningServer, name: WatchdogProcedure, input: WatchdogInput = {}): Promise<ApiResult> {
  const route = watchdogRoute(name);
  const isGet = route.method === "GET";
  const pairs = Object.entries(input).map(([key, value]): [string, string] => [key, String(value)]);
  const query = isGet && pairs.length > 0 ? `?${new URLSearchParams(pairs).toString()}` : "";
  const res = await fetch(`${server.baseUrl}${API_PREFIX}${route.path}${query}`, {
    method: route.method,
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}`,
      ...(isGet ? {} : { "content-type": "application/json" }),
    },
    ...(isGet ? {} : { body: JSON.stringify(input) }),
  });
  return { status: res.status, text: await res.text() };
}

export function okText(res: ApiResult, what: string): string {
  if (res.status !== 200) throw new Error(`${what} expected 200, got ${String(res.status)}: ${res.text.slice(0, 400)}`);
  return res.text;
}

const REASON_KINDS = ["quota_prompt", "trust_prompt", "approval_prompt", "terminal_error", "unexpected_exit", "silent_timeout"] as const;
const ACTION_KINDS = ["none", "auto_quota_relaunch", "auto_trust_confirm", "escalate_parent", "push_owner"] as const;

const EvidenceSchema = z.looseObject({
  screenTailLines: z.array(z.string()),
  silentMinutes: z.number().nonnegative(),
  cpuActive: z.boolean(),
  cpuSummary: z.string().min(1),
  waitingOn: z.looseObject({ kind: z.string().min(1) }).nullable(),
});
const VerdictSchema = z.looseObject({
  terminalId: z.string().min(1), address: z.string().min(1), name: z.string(), role: z.string().nullable(),
  aiProgram: z.string().min(1), verdict: z.enum(["healthy", "stuck"]), reasonKind: z.enum(REASON_KINDS).nullable(),
  actionKind: z.enum(ACTION_KINDS), evidence: EvidenceSchema,
});
export type Verdict = z.infer<typeof VerdictSchema>;
const InspectSchema = z.looseObject({ scannedAt: z.string(), stallMinutes: z.number().int(), terminals: z.array(VerdictSchema) });
export type InspectOutput = z.infer<typeof InspectSchema>;

export function parseInspect(text: string): InspectOutput {
  return parseJson(text, InspectSchema);
}

const StatusSchema = z.looseObject({
  running: z.boolean(), lastScanAt: z.string().nullable(), monitoredTerminalCount: z.number().int().nonnegative(), stallMinutes: z.number().int(),
});
export type StatusOutput = z.infer<typeof StatusSchema>;
export const parseStatus = (text: string): StatusOutput => parseJson(text, StatusSchema);

const FeedbackSchema = z.looseObject({ id: z.string().min(1), recordedAt: z.string() });
export type FeedbackOutput = z.infer<typeof FeedbackSchema>;
export const parseFeedback = (text: string): FeedbackOutput => parseJson(text, FeedbackSchema);

const CountsSchema = z.looseObject({ totalCount: z.number().int(), trueStuckCount: z.number().int(), falsePositiveCount: z.number().int() });
const StatsSchema = CountsSchema.extend({ windowDays: z.number().int(), falsePositiveRate: z.number(), byReason: z.record(z.string(), CountsSchema) });
export type StatsOutput = z.infer<typeof StatsSchema>;
export const parseStats = (text: string): StatsOutput => parseJson(text, StatsSchema);

export async function inspectAll(server: RunningServer): Promise<InspectOutput> {
  return parseInspect(okText(await callWatchdog(server, "inspect"), "watchdog.inspect"));
}

/** 判定结果里 herdr 地址为 `address` 的那条；没有就报错并列出实际有哪些。 */
export function verdictOf(output: InspectOutput, address: string): Verdict {
  const found = output.terminals.find((t) => t.address === address || bare(t.terminalId) === address);
  if (found === undefined) throw new Error(`inspect has no verdict for ${address}; got [${output.terminals.map((t) => t.address).join(", ")}]`);
  return found;
}

/** 便于整体比较的判定要点。 */
export function brief(v: Verdict): { readonly verdict: string; readonly reasonKind: string | null; readonly actionKind: string } {
  return { verdict: v.verdict, reasonKind: v.reasonKind, actionKind: v.actionKind };
}

/** 起一棵真进程树，返回根 pid：busy = 根 sh 空闲、子 shell 忙循环；idle = 根 sh 与子 sleep 都空闲。测试结束整组杀掉。 */
export function spawnProcessTree(kind: "busy" | "idle"): number {
  const script = kind === "busy" ? "(while :; do :; done) & wait" : "sleep 600 & wait";
  const child = spawn("sh", ["-c", script], { detached: true, stdio: "ignore" });
  const pid = child.pid;
  if (pid === undefined) throw new Error(`failed to spawn ${kind} process tree`);
  child.unref();
  cleanups.push(() => { killGroup(pid); });
  return pid;
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return;
    throw err;
  }
}

/** ps 的 CPU 时间（[[dd-]hh:]mm:ss[.ff]）折成秒。 */
function cpuSeconds(raw: string): number {
  const [days, clock] = raw.includes("-") ? raw.split("-", 2) : ["0", raw];
  return (clock ?? "").split(":").reduce((acc, part) => acc * 60 + Number(part), 0) + Number(days) * 86_400;
}

/** 以 `rootPid` 为根的整棵进程树累计用掉的 CPU 秒数（测试用来等忙循环真的跑起来，不按固定时长睡）。 */
export function treeCpuSeconds(rootPid: number): number {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,time="], { encoding: "utf8" })
    .split("\n").map((line) => line.trim().split(/\s+/u)).filter((cols) => cols.length === 3);
  const inTree = new Set<string>([String(rootPid)]);
  let total = 0;
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid = "", ppid = ""] of rows) {
      if (!inTree.has(pid) && inTree.has(ppid)) { inTree.add(pid); grew = true; }
    }
  }
  for (const [pid = "", , time = "0"] of rows) if (inTree.has(pid)) total += cpuSeconds(time);
  return total;
}
