// 对话页头（模型、上下文用量、账号额度）接口测试与页面测试共用的夹具：真起后台（startServer，临时 ORCA_HOME、端口 0），herdr-core 换成进程内假客户端。
// - 终端的 app / argv / labels / pid 由测试给；看板编号是 m1:<地址>。
// - 读终端屏幕一律回一块带「ctx 87%」字样的假屏幕：后台绝不许拿屏幕去猜上下文用量。
// - machine.exec 里只有 ps 真在本机跑（看额度归属要按真实进程树），其余命令一律报失败。
// - tailscale 换成一个只会失败的假命令，后台碰不到本机真的 Tailscale。
// - 对话记录（Claude Code JSONL 行或 agy transcript 步骤）写在临时目录，会话定位按终端 cwd 指到对应文件；没给记录的终端当还没有会话。
// - 要按真实进程树认账号的测试用 spawnProcessTree 起一棵三层真进程树；测试只读它，一份测试文件起一次、整份共用。
// 只经 HTTP 调用；不碰本机真工具、真配置与真实数据，所有文件与进程在测试结束时由 cleanupTelemetry 收掉。
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationSessionIdSchema, parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { fakeHcExecResult } from "./adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrTerminal, RemoteExecParams } from "./adapters/herdr-types.ts";
import { startServer, type RunningServer } from "./index.ts";

export type JsonRecord = Readonly<Record<string, unknown>>;

/** 每块假屏幕都带的上下文字样：接口里出现 87% / 174k 就说明后台读了屏幕。 */
const FAKE_SCREEN = "gemini-4-neon-high | ctx 87% (174k/200k) | agy\n> working on the task";

export interface FakeTerminal {
  /** herdr 地址（如 t1）；看板编号是 m1:<地址>。 */
  readonly address: string;
  readonly app: "claude-code" | "agy" | "codex";
  readonly argv: readonly string[];
  readonly labels?: Readonly<Record<string, string>>;
  /** 终端进程 pid（额度归属从这里往下找进程树）；不给就是本测试进程。 */
  readonly pid?: number;
  /** 终端里正在前台跑的进程 pid；不给就跟终端进程同一个。 */
  readonly foregroundPid?: number;
  /** 对话记录（Claude Code JSONL 行或 agy transcript 步骤）。 */
  readonly records?: readonly JsonRecord[];
}

interface PlacedTerminal {
  readonly spec: FakeTerminal;
  readonly cwd: string;
  readonly file: string;
  readonly terminal: HerdrTerminal;
}

const cleanups: (() => void | Promise<void>)[] = [];

export async function cleanupTelemetry(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

function writeRecords(file: string, records: readonly JsonRecord[]): void {
  writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");
}

/** 往 AI 的对话记录末尾追加一行（像 Claude Code 边跑边写那样）。 */
export function appendRecord(file: string, record: JsonRecord): void {
  appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
}

function toHerdrTerminal(spec: FakeTerminal, cwd: string, index: number): HerdrTerminal {
  const created = Date.parse("2026-12-19T01:00:00.000Z") + index * 1_000;
  const pid = spec.pid ?? process.pid;
  return {
    address: spec.address, name: `${spec.app}-${spec.address}`, parent: null, labels: { ...spec.labels }, argv: [...spec.argv],
    cwd, state: "live", created_ms: created, title: "", turn: 1, reported: true, pid,
    status: { state: "idle", app: spec.app }, status_ms: created,
    foreground: { pid: spec.foregroundPid ?? pid, name: spec.argv[0] ?? spec.app, argv: [...spec.argv], cwd },
  };
}

function execInTestCore(params: RemoteExecParams): HerdrExecResult {
  const [bin, ...args] = params.argv;
  if (bin !== "ps") return fakeHcExecResult({ code: 1, stderr: "command not available in the test core" });
  return fakeHcExecResult({ stdout: execFileSync("ps", args, { encoding: "buffer", stdio: ["ignore", "pipe", "pipe"] }) });
}

/** 进程内假 herdr-core：给定终端快照，machine.exec 里只让 ps 真在本机跑。 */
export function createFakeCore(terminals: readonly HerdrTerminal[]): HerdrClientPort {
  return {
    start: async (handlers) => {
      await handlers.onSnapshot({ source: "initial", seq: 1, terminals, machines: [] });
    },
    listTerminals: () => Promise.resolve({ terminals: [...terminals], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: (params) => Promise.resolve(execInTestCore(params)),
    readTerminalScreen: () => Promise.resolve({ text: FAKE_SCREEN, complete: true, how: "screen", why: null }),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
}

/** 假会话定位给这个地址的终端报的会话号（对话自报额度按它找转存文件）。 */
export const locatedSessionId = (address: string): string => `sess-${address}`;

function locatorFor(placed: readonly PlacedTerminal[]): SessionLocatorPort {
  return {
    locate: (target) => {
      const hit = placed.find((p) => p.cwd === target.cwd && p.spec.records !== undefined);
      if (hit === undefined) return Promise.resolve({ kind: "empty" });
      return Promise.resolve({
        kind: "located",
        session: {
          provider: target.provider, sessionId: ConversationSessionIdSchema.parse(locatedSessionId(hit.spec.address)),
          filePath: hit.file, fullFilePath: null, fileExists: true,
        },
      });
    },
  };
}

/** 在 root 下摆好隔离的 ORCA_HOME（含 config/config.toml）、家目录与只会失败的假 tailscale，返回 startServer 的 configOptions。 */
export function isolatedConfig(root: string, configToml = ""): { readonly env: Readonly<Record<string, string>>; readonly homeDir: string } {
  const [orcaHome, homeDir, tailscaleBin] = [join(root, "orca-home"), join(root, "home"), join(root, "fake-tailscale")];
  mkdirSync(join(orcaHome, "config"), { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(orcaHome, "config", "config.toml"), configToml, { encoding: "utf8", mode: 0o600 });
  writeFileSync(tailscaleBin, "#!/bin/sh\nexit 1\n", { encoding: "utf8", mode: 0o755 });
  return { env: { ORCA_HOME: orcaHome, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscaleBin }, homeDir };
}

export interface TelemetryServerSetup {
  readonly terminals: readonly FakeTerminal[];
  /** config/config.toml 的内容（额度命令、短名表等）。 */
  readonly configToml?: string;
  readonly now?: () => Date;
}

export interface TelemetryServer {
  readonly server: RunningServer;
  /** 这个地址的 AI 的对话记录文件。 */
  readonly recordFile: (address: string) => string;
}

export async function startTelemetryServer(setup: TelemetryServerSetup): Promise<TelemetryServer> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-conversation-header-")));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const placed = setup.terminals.map((spec, index): PlacedTerminal => {
    const cwd = join(root, "work", spec.address);
    mkdirSync(cwd, { recursive: true });
    const file = join(root, `${spec.address}.jsonl`);
    if (spec.records !== undefined) writeRecords(file, spec.records);
    return { spec, cwd, file, terminal: toHerdrTerminal(spec, cwd, index) };
  });
  const server = await startServer({
    configOptions: isolatedConfig(root, setup.configToml),
    herdrClient: createFakeCore(placed.map((p) => p.terminal)),
    sessionLocator: locatorFor(placed),
    boardDistDir: "",
    ...(setup.now !== undefined ? { now: setup.now } : {}),
  });
  cleanups.push(() => server.stop());
  return {
    server,
    recordFile: (address) => {
      const hit = placed.find((p) => p.spec.address === address);
      if (hit === undefined) throw new Error(`no fake terminal at ${address}`);
      return hit.file;
    },
  };
}

// ───────── 经 HTTP 调接口 ─────────
export interface ApiReply {
  readonly status: number;
  readonly text: string;
  /** 响应是 JSON 时的解析结果，否则为 null。 */
  readonly body: unknown;
}

function headersFor(token: string): Record<string, string> {
  return { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}` };
}

/** `GET /api<path>`；`token` 不给就用交办人凭证。 */
export async function apiGet(server: RunningServer, path: string, token: string = server.ownerToken): Promise<ApiReply> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}${path}`, { headers: headersFor(token) });
  const text = await res.text();
  const looksJson = text.startsWith("{") || text.startsWith("[");
  return { status: res.status, text, body: looksJson ? parseJson(text, z.unknown()) : null };
}

const EventSchema = z.record(z.string(), z.unknown());

export interface EventFeed {
  /** 到目前为止收到的全部事件（按先后）。 */
  readonly events: readonly JsonRecord[];
  /** 读事件流时出的错（正常关闭不算）。 */
  readonly failure: () => unknown;
}

/** 以交办人身份打开 `GET /api/agents/<id>/conversation/events`，后台一直读，事件按到达先后记进 `events`；测试结束自动关。 */
export async function openConversationFeed(server: RunningServer, agentId: string): Promise<EventFeed> {
  const ac = new AbortController();
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents/${encodeURIComponent(agentId)}/conversation/events`, {
    headers: headersFor(server.ownerToken), signal: ac.signal,
  });
  if (res.status !== 200 || res.body === null) throw new Error(`conversation events of ${agentId} answered HTTP ${String(res.status)}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events: JsonRecord[] = [];
  let failure: unknown = null;
  let pending = "";
  const pump = async (): Promise<void> => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      const bytes: unknown = chunk.value;
      if (!(bytes instanceof Uint8Array)) continue;
      pending += decoder.decode(bytes, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines.filter((l) => l.startsWith("data:"))) events.push(parseJson(line.slice(5).trim(), EventSchema));
    }
  };
  const done = pump().catch((err: unknown) => {
    if (!ac.signal.aborted) failure = err;
  });
  cleanups.push(async () => {
    ac.abort();
    await done;
  });
  return { events, failure: () => failure };
}

// ───────── 真进程树（额度归属看进程树） ─────────
export interface LiveProcessTree {
  /** 根进程：当作终端进程。 */
  readonly rootPid: number;
  /** 隔着一层包装进程的最里层进程：当作终端里真正在跑的 AI 进程。 */
  readonly leafPid: number;
}

const TREE_LEVELS = 3;
// 每层发现父进程没了就自己退：进程组独立以后，测试被 Ctrl+C 打断时终端的信号到不了它们。
// 每层先往继承下来的 stdout 打自己的 pid，再起下一层，所以 pid 一定按「根 → 包装 → AI」的先后到。
const TREE_SCRIPT = [
  "const levels = Number(process.argv[1]);",
  "process.stdout.write(process.pid + '\\n');",
  "if (levels > 1) require('node:child_process').spawn(process.execPath, ['-e', process.env.TREE_SCRIPT, String(levels - 1)], { stdio: ['ignore', 'inherit', 'ignore'] });",
  "const parent = process.ppid;",
  "setInterval(() => { if (process.ppid !== parent) process.exit(); }, 1000);",
].join("\n");

// 整组都退了报 ESRCH；退了还没收尸的那一瞬间，macOS 报 EPERM。组里全是自己起的进程，EPERM 只会是这种情况。
const GROUP_GONE_CODES: readonly unknown[] = ["ESRCH", "EPERM"];

function killGroupIfAlive(leaderPid: number): void {
  try {
    process.kill(-leaderPid, "SIGKILL");
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && GROUP_GONE_CODES.includes(err.code))) throw err;
  }
}

/** 登记：cleanupTelemetry 时整组杀掉（已经退了就算了）。leaderPid 必须是自己用 detached: true 起的进程，一起来就登记。 */
export function killGroupAtCleanup(leaderPid: number): void {
  cleanups.push(() => {
    killGroupIfAlive(leaderPid);
  });
}

/** 起一棵三层的真进程树（根 → 包装 → AI），测试结束一起杀掉。 */
export function spawnProcessTree(): Promise<LiveProcessTree> {
  const root = spawn(process.execPath, ["-e", TREE_SCRIPT, String(TREE_LEVELS)], {
    detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TREE_SCRIPT },
  });
  // 根进程起完就按组登记，不等下面几层报 pid：什么时候收尾都不会漏杀。
  if (root.pid !== undefined) killGroupAtCleanup(root.pid);
  const pids: number[] = [];
  let pending = "";
  return new Promise((resolveTree, reject) => {
    root.stdout.on("data", (chunk: Buffer) => {
      const lines = (pending + chunk.toString("utf8")).split("\n");
      pending = lines.pop() ?? "";
      pids.push(...lines.map(Number));
      const [rootPid, , leafPid] = pids;
      if (rootPid !== undefined && leafPid !== undefined) resolveTree({ rootPid, leafPid });
    });
    root.once("error", reject);
    root.once("exit", (code) => {
      reject(new Error(`process tree root exited early with code ${String(code)}`));
    });
  });
}

// ───────── Claude Code 对话记录（照 #737 评论里实测 2.1.326 的字段） ─────────
const at = (second: number): string => new Date(Date.parse("2026-12-19T01:00:00.000Z") + second * 1_000).toISOString();

export interface ContextTokens {
  readonly input: number;
  readonly cacheCreation: number;
  readonly cacheRead: number;
}

export function ownerLine(second: number, text: string): JsonRecord {
  return { type: "user", timestamp: at(second), message: { role: "user", content: text } };
}

/** 一条真回复：`message.model`、顶层 `effort`（不给就不写）与 `message.usage`。 */
export function replyLine(second: number, model: string, tokens: ContextTokens, effort?: string): JsonRecord {
  const usage = {
    input_tokens: tokens.input, cache_creation_input_tokens: tokens.cacheCreation, cache_read_input_tokens: tokens.cacheRead, output_tokens: 321,
  };
  return {
    type: "assistant", timestamp: at(second), ...(effort !== undefined ? { effort } : {}),
    message: { model, role: "assistant", type: "message", content: [{ type: "text", text: `reply ${String(second)}` }], usage },
  };
}

/** Claude Code 自己补的 `<synthetic>` 回复（用量全 0），遥测必须跳过它。 */
export function syntheticLine(second: number): JsonRecord {
  const usage = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
  return {
    type: "assistant", timestamp: at(second),
    message: { model: "<synthetic>", role: "assistant", type: "message", content: [{ type: "text", text: "No response requested." }], usage },
  };
}

export function compactLine(second: number, preTokens: number, postTokens: number): JsonRecord {
  return {
    type: "system", subtype: "compact_boundary", content: "Conversation compacted", level: "info", timestamp: at(second),
    compactMetadata: { trigger: "auto", preTokens, postTokens },
  };
}
