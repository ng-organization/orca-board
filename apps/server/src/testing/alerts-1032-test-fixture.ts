// #1032 验收预写夹具（一）：真起后台（startServer，临时 ORCA_HOME、端口 0）+ 进程内假 herdr-core。
// 约定的测试注入钩子 `StartServerOptions.alerts`（字段直接沿用已合入模块的公开选项类型，不另起名字）：
//   alerts: {
//     pushFetch?: PushFetchFn;                                                   // = WebPushSenderOptions.fetch，测试里换成假推送服务，绝不出外网
//     privacy?: Pick<PushPrivacyFilterOptions, "scanLines" | "privateConfigPath">; // 推送前的私人词检查：换掉 gitleaks 扫描、指定本机私人词配置文件
//     rules?: Pick<AlertRuleEngineOptions, "holdMs" | "mergeWindowMs" | "workingResetMs">; // 稳住 / 合并 / 干活重置窗长（毫秒），测试用毫秒级
//     presence?: AlertPresenceTrackerOptions;                                    // 在用看板抑制窗（activeWindowMs），不给就是默认 2 分钟
//   }
// 时间：后台的 `now` 用「真时间 + 可拨偏移」的钟：配对换码每秒 1 次的限速、30 天没推过的提示都按它算；
// 计时器（稳住、合并）照真时间走，所以毫秒级窗长下整条测试几秒内跑完。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ListDevicesOutputSchema, ProjectIdSchema, SubscribePushOutputSchema, parseJson,
  type DevicePushStatus, type ExchangePairingOutput, type ListDevicesOutput, type ProjectSummary,
} from "@orca-board/contract";
import type { LeakFinding, LeakScanResult, ScanSourceLine } from "@orca-board/leak-scan";
import { expect, vi } from "vitest";
import type { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientHandlers, HerdrClientPort, HerdrMachineState, HerdrMachineView, HerdrSnapshotPayload, HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { statusAndCode, type ApiResult, type TestClock } from "../device-pairing-test-fixture.ts";
import { deviceApi, pairNamedDevice } from "../device-revoke-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { readMembers } from "./agent-machine-reachable-test-fixture.ts";
import { PushInbox, createSubscription, subscribeBody, type FakeSubscription } from "./alerts-1032-push-test-fixture.ts";
import { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";

/** 项目名和第二个 AI 的名字命中本机私人词（`PRIVATE_WORDS`）；第一个 AI 的名字是干净的。 */
export const PROJECT_NAME = "zephyr-vault";
export const PRIVATE_WORDS = /zephyr|orion/iu;
/** AI 状态里带的命令原文和终端标题：推送载荷里绝不能出现。 */
export const SECRET_COMMAND = "git push --force origin secret-cmd-1032";
export const SECRET_TITLE = "editing secret-title-1032";

export const LARK = { address: "t1", id: "m1:t1", name: "lark-lead" } as const;
export const ORION = { address: "t2", id: "m1:t2", name: "orion-helper" } as const;
export const REMOTE = { address: "box2/t1", id: "m2:t1", name: "remote-lark" } as const;
export const REMOTE_MACHINE = "box2";

const FAST_RULES = { holdMs: { waiting: 40, new_reply: 25, error: 25 }, mergeWindowMs: 50, workingResetMs: 1 } as const;
/** 等后台把事做完的上限：比单条测试 5 秒的上限短，失败时能报出是哪一步。 */
export const SETTLE = { timeout: 2_000, interval: 15 } as const;
const FAST_TOML = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";
const PROJECT: ProjectSummary = { kind: "remote_repo", id: ProjectIdSchema.parse(`repo:${"a1032".repeat(4)}`), machineCode: null, name: PROJECT_NAME };

type AiState = HerdrStatus["state"];
interface AiSpec {
  readonly address: string;
  readonly name: string;
  readonly state: AiState;
  readonly kind?: string;
}

function aiStatus(state: AiState, kind?: string): HerdrStatus {
  return { state, app: "claude-code", msg: SECRET_COMMAND, title: SECRET_TITLE, ...(kind !== undefined ? { kind } : {}) };
}

function aiTerminal(spec: AiSpec, index: number, workDir: string): HerdrTerminal {
  const pid = 900_000 + index;
  return {
    address: spec.address, name: spec.name, parent: null, labels: {}, argv: ["claude"], cwd: workDir, state: "live",
    created_ms: Date.now() - 60_000, title: SECRET_TITLE, turn: 1, reported: true, pid, cols: 120, rows: 40,
    status: aiStatus(spec.state, spec.kind), status_ms: Date.now() - 30_000,
    foreground: { pid, name: "claude", argv: ["claude"], cwd: workDir },
  };
}

function machineView(name: string, state: HerdrMachineState): HerdrMachineView {
  return { name, target: name, id: `core-${name}`, host: `${name}.example.com`, version: "0.0.0-test", state };
}

/** 进程内假 herdr-core：拿着几个 AI 终端，能切它们的状态、切远端机器连不连得上、重发一次快照。 */
class FakeAlertsCore {
  private handlers: HerdrClientHandlers | null = null;
  private seq = 1;
  private readonly terminals = new Map<string, HerdrTerminal>();
  private readonly machineStates = new Map<string, HerdrMachineState>();

  constructor(ais: readonly AiSpec[], machines: Readonly<Record<string, HerdrMachineState>>, workDir: string) {
    ais.forEach((spec, index) => { this.terminals.set(spec.address, aiTerminal(spec, index, workDir)); });
    for (const [name, state] of Object.entries(machines)) this.machineStates.set(name, state);
  }

  readonly client: HerdrClientPort = {
    start: async (handlers) => {
      this.handlers = handlers;
      await handlers.onSnapshot(this.snapshot("initial"));
    },
    listTerminals: () => Promise.resolve({ terminals: [...this.terminals.values()], hidden_finished: 0, machines: this.machineViews() }),
    listMachines: () => Promise.resolve(this.machineViews()),
    execOnMachine: () => Promise.resolve(fakeHcExecResult()),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };

  /** herdr-core 报某个 AI 的新状态（`blocked` + kind `question` 是等你回答、`done` 是新回复、`error` 是出错）。 */
  async setStatus(address: string, state: AiState, kind?: string): Promise<void> {
    const current = this.terminals.get(address);
    if (current === undefined || this.handlers === null) throw new Error(`no terminal ${address} or core not started`);
    this.seq += 1;
    const status = aiStatus(state, kind);
    const statusMs = Date.now();
    this.terminals.set(address, { ...current, status, status_ms: statusMs });
    await this.handlers.onEvent({ seq: this.seq, type: "status", terminal: address, data: { status, reported: true, status_ms: statusMs } });
  }

  setMachineState(name: string, state: HerdrMachineState): void {
    this.machineStates.set(name, state);
  }

  /** herdr-core 断线重连后重发的整份快照（状态都没变）。 */
  async resendSnapshot(): Promise<void> {
    if (this.handlers === null) throw new Error("core not started");
    this.seq += 1;
    await this.handlers.onSnapshot(this.snapshot("reconnect"));
  }

  private machineViews(): HerdrMachineView[] {
    return [...this.machineStates.entries()].map(([name, state]) => machineView(name, state));
  }

  private snapshot(source: "initial" | "reconnect"): HerdrSnapshotPayload {
    return { source, seq: this.seq, terminals: [...this.terminals.values()], machines: this.machineViews() };
  }
}

/** 私人词检查的替身：`PRIVATE_WORDS` 命中的行报 private_word；记下扫过的每一行原文。 */
function createPrivateWordScanner(): {
  readonly scanned: string[];
  readonly scanLines: (params: { readonly lines: readonly ScanSourceLine[] }) => Promise<LeakScanResult>;
} {
  const scanned: string[] = [];
  const scanLines = (params: { readonly lines: readonly ScanSourceLine[] }): Promise<LeakScanResult> => {
    const findings: LeakFinding[] = [];
    for (const line of params.lines) {
      scanned.push(line.text);
      if (PRIVATE_WORDS.test(line.text)) findings.push({ category: "private_word", ruleId: "private-word-1032", location: line.location, isPathMatch: false });
    }
    return Promise.resolve(findings.length > 0 ? { kind: "leaks", findings } : { kind: "clean" });
  };
  return { scanned, scanLines };
}

/** 后台的钟：真时间 + 可拨的偏移。 */
function createOffsetClock(): TestClock {
  let offsetMs = 0;
  return {
    now: () => new Date(Date.now() + offsetMs),
    advance: (ms) => { offsetMs += ms; },
    offsetIso: (ms) => new Date(Date.now() + offsetMs + ms).toISOString(),
  };
}

export interface AlertsEnv {
  readonly server: RunningServer;
  readonly core: FakeAlertsCore;
  readonly inbox: PushInbox;
  readonly clock: TestClock;
  readonly scanner: ReturnType<typeof createPrivateWordScanner>;
  readonly root: string;
}

export interface BootOptions {
  readonly ais?: readonly AiSpec[];
  readonly machines?: Readonly<Record<string, HerdrMachineState>>;
  readonly rules?: { readonly holdMs?: Partial<Record<"waiting" | "new_reply" | "error", number>>; readonly mergeWindowMs?: number; readonly workingResetMs?: number };
}

const cleanups: Array<() => void | Promise<void>> = [];

/** 放进测试文件的 afterEach：关 SSE 流、停后台、删临时目录。 */
export async function runAlertsCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export async function bootAlertsServer(options: BootOptions = {}): Promise<AlertsEnv> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-alerts-1032-")));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const workDir = join(root, "work");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  const privateConfigPath = join(root, "private-gitleaks.toml");
  writeFileSync(privateConfigPath, "# private words for #1032 acceptance\n", "utf8");
  const core = new FakeAlertsCore(options.ais ?? [{ ...LARK, state: "working" }, { ...ORION, state: "working" }], options.machines ?? {}, workDir);
  const inbox = new PushInbox();
  const clock = createOffsetClock();
  const scanner = createPrivateWordScanner();
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0" }, homeDir: join(root, "home"), readFileText: () => FAST_TOML },
    herdrClient: core.client,
    projectResolver: { resolveProject: () => Promise.resolve(PROJECT), clearCache: () => undefined },
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    boardDistDir: "",
    now: clock.now,
    alerts: {
      pushFetch: inbox.fetch,
      privacy: { scanLines: scanner.scanLines, privateConfigPath },
      rules: { ...FAST_RULES, ...options.rules, holdMs: { ...FAST_RULES.holdMs, ...options.rules?.holdMs } },
    },
  });
  cleanups.push(() => server.stop());
  return { server, core, inbox, clock, scanner, root };
}

export interface PairedDevice {
  readonly token: string;
  readonly deviceId: string;
  readonly name: string;
}

export async function pairDevice(env: AlertsEnv, name: string): Promise<PairedDevice> {
  const out: ExchangePairingOutput = await pairNamedDevice(env.server, env.clock, name);
  return { token: out.token, deviceId: out.device.id, name };
}

/** 配对一台设备并登记一条推送订阅（`clientKind` 不给就让后台按默认算）。 */
export async function pairAndSubscribe(
  env: AlertsEnv, name: string, host: "web.push.apple.com" | "fcm.googleapis.com", clientKind?: "mobile" | "desktop",
): Promise<{ readonly device: PairedDevice; readonly sub: FakeSubscription }> {
  const device = await pairDevice(env, name);
  const sub = createSubscription(host, name.toLowerCase().replaceAll(" ", "-"));
  await callOk(env, "POST", "/alerts/push/subscribe", device.token, SubscribePushOutputSchema, subscribeBody(sub, clientKind));
  return { device, sub };
}

/** 调一个接口，要求 200，按 `schema` 读回答。 */
export async function callOk<T>(env: AlertsEnv, method: "GET" | "POST" | "DELETE", path: string, token: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
  const res = await deviceApi(env.server, method, path, { token, ...(body !== undefined ? { body } : {}) });
  expect(res.status, `${method} ${path} → ${res.text.slice(0, 400)}`).toBe(200);
  return parseJson(res.text, schema);
}

export function callRaw(env: AlertsEnv, method: "GET" | "POST" | "DELETE", path: string, token: string, body?: unknown): Promise<ApiResult> {
  return deviceApi(env.server, method, path, { token, ...(body !== undefined ? { body } : {}) });
}

export { statusAndCode };

export async function listDevices(env: AlertsEnv): Promise<ListDevicesOutput> {
  return callOk(env, "GET", "/devices", env.server.ownerToken, ListDevicesOutputSchema);
}

/** 设备列表里这台设备的推送状态；列表里没有这台或没带 `push` 字段时报错。 */
export async function pushStatusOf(env: AlertsEnv, deviceId: string): Promise<DevicePushStatus> {
  const listed = await listDevices(env);
  const device = listed.devices.find((d) => d.id === deviceId);
  if (device?.push === undefined) throw new Error(`devices.list has no push status for ${deviceId}: ${JSON.stringify(listed.devices)}`);
  return device.push;
}

/** 看板上（`GET /api/agents`）这个 AI 的状态到了 `status`。 */
export async function waitForAgentStatus(env: AlertsEnv, agentId: string, status: string): Promise<void> {
  await vi.waitFor(async () => {
    const members = await readMembers(env.server);
    expect(members.get(agentId)?.status, `${agentId} status on /api/agents`).toBe(status);
  }, SETTLE);
}

/** 先让 AI 干活（重置「推过就不再响」），看板上见到 working 以后再切到 `state`。 */
export async function cycleTo(env: AlertsEnv, ai: { readonly address: string; readonly id: string }, state: AiState, kind?: string): Promise<void> {
  await env.core.setStatus(ai.address, "working");
  await waitForAgentStatus(env, ai.id, "working");
  await env.core.setStatus(ai.address, state, kind);
}

/** 开一条看板 SSE 流（交办人身份），等到首帧快照再返回，之后的事件都在流里。 */
export async function openBoardStream(env: AlertsEnv): Promise<BoardStream> {
  const stream = await BoardStream.open(env.server, null);
  cleanups.push(() => { stream.close(); });
  await vi.waitFor(() => {
    expect(stream.frames.some((f) => f.data?.["kind"] === "snapshot"), "board stream sent its snapshot").toBe(true);
  }, SETTLE);
  return stream;
}

/** 流里第 `from` 帧以后、按 `schema` 读得通且满足 `match` 的事件。 */
export function eventsAfter<T>(stream: BoardStream, from: number, schema: z.ZodType<T>, match: (event: T) => boolean = () => true): T[] {
  const out: T[] = [];
  for (const frame of stream.frames.slice(from)) {
    const parsed = schema.safeParse(frame.data);
    if (parsed.success && match(parsed.data)) out.push(parsed.data);
  }
  return out;
}

export async function waitForEvent<T>(stream: BoardStream, from: number, schema: z.ZodType<T>, match: (event: T) => boolean, what: string): Promise<T> {
  return vi.waitFor(() => {
    const found = eventsAfter(stream, from, schema, match)[0];
    if (found === undefined) throw new Error(`board stream has no ${what} yet; kinds: ${stream.frames.slice(from).map((f) => String(f.data?.["kind"])).join(",")}`);
    return found;
  }, SETTLE);
}

/** 在 `ms` 毫秒内一直等 `happened()` 变真，要求等不到（用来断言「没有发生」）。 */
export async function expectNotWithin(happened: () => boolean, ms: number, what: string): Promise<void> {
  await expect(vi.waitFor(() => {
    if (!happened()) throw new Error(`not yet: ${what}`);
  }, { timeout: ms, interval: 20 }), what).rejects.toThrow();
}
