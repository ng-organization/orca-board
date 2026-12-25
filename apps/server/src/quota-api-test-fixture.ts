// #770 验收测试用的夹具（#738 额度页 4/5）：真起后台（startServer，临时 ORCA_HOME、端口 0、进程内假 herdr-core、
// 可控时钟、把收到的每条日志原样记下的假 logger），配置里的 quota_command 指向临时目录里的假命令
// （node 小脚本：每次执行记一行 pid、按计划文件吐 stdout / 退出码 / 卡住不退，并往 stderr 写隐私串）。
// 不碰本机真工具、真配置与真实数据；造数见 quota-tool-output-test-fixture.ts。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { inspect } from "node:util";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  ListQuotaOutputSchema,
  listQuotaProcedure,
  parseJson,
  type QuotaProvider,
} from "@orca-board/contract";
import { expect } from "vitest";
import { z } from "zod";
import type { ServerLogger } from "./adapters/logger.ts";
import { createStubHerdrClient } from "./device-pairing-test-fixture.ts";
import { API_PREFIX, startServer, type RunningServer } from "./index.ts";
import { rec } from "./quota-api-read-test-fixture.ts";
import { LEAK, QUOTA_START_MS, agyFleetStdout, cswapFleetStdout, standardFleetStdout } from "./quota-tool-output-test-fixture.ts";

type StartServerOptions = NonNullable<Parameters<typeof startServer>[0]>;

/** 三级认号的入参（#737 照 #770 写的那 4 个字段；processTree 是本机进程表，按 terminalPid 往下找）。 */
export interface ResolveAccountInput {
  readonly provider: QuotaProvider;
  readonly accountLabel: string | null;
  readonly terminalPid: number | null;
  readonly processTree: readonly { readonly pid: number; readonly ppid: number; readonly startTimeTicks: number | null }[];
}

// ───────── 按约定对齐：只改这一节 ─────────
/** 把可控时钟挂进 startServer：和其他服务共用 `now`；180 秒缓存、30 秒冷却、数据年龄都按这个钟算。 */
function withQuotaClock(options: StartServerOptions, clock: QuotaClock): StartServerOptions {
  return { ...options, now: clock.now };
}
/** 经起好的后台上的额度服务调三级认号（照 RunningServer 暴露 issuesService 等的写法：server.quotaService）。 */
export async function resolveViaQuotaService(server: RunningServer, input: ResolveAccountInput): Promise<unknown> {
  const service: unknown = Reflect.get(server, "quotaService");
  const method: unknown = rec(service)["resolveAgentQuotaAccount"];
  if (typeof method !== "function") throw new Error("server.quotaService.resolveAgentQuotaAccount is missing");
  const result: unknown = Reflect.apply(method, service, [input]);
  return await Promise.resolve(result);
}
// ─────────────────────────────────────────

interface QuotaClock {
  readonly now: () => Date;
  readonly nowMs: () => number;
  readonly advanceSeconds: (seconds: number) => void;
}

function createQuotaClock(): QuotaClock {
  let current = QUOTA_START_MS;
  return {
    now: () => new Date(current),
    nowMs: () => current,
    advanceSeconds: (seconds) => {
      current += seconds * 1_000;
    },
  };
}

// ───────── 临时目录、起过的后台、假命令起的进程：测试结束统一收 ─────────
const cleanups: Array<() => void | Promise<void>> = [];

export async function cleanupQuotaApi(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
    throw err;
  }
}

/** 等这些进程都没了（最多等 timeoutMs）；返回到时还活着的。 */
export async function waitForGone(pids: readonly number[], timeoutMs: number): Promise<readonly number[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = pids.filter(isProcessAlive);
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    alive = alive.filter(isProcessAlive);
  }
  return alive;
}

// ───────── 假查额度命令 ─────────
export interface FakePlan {
  readonly stdout: string;
  readonly exitCode?: number;
  readonly delayMs?: number;
  /** 卡住不退，并再起一个也不退的子进程（看超时后是不是整组终止）。 */
  readonly hang?: boolean;
}

export interface FakeQuotaCommand {
  readonly argv: readonly string[];
  readonly setPlan: (plan: FakePlan) => void;
  /** 这个命令被执行了几次（脚本一启动就记）。 */
  readonly calls: () => number;
  /** 它和它起的子进程的 pid。 */
  readonly pids: () => readonly number[];
  /** 删掉脚本本身（「命令不存在」）。 */
  readonly remove: () => void;
}

function fakeScriptSource(dir: string): string {
  return `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(dir)};
fs.appendFileSync(path.join(dir, "calls.log"), String(process.pid) + "\\n");
const plan = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8"));
process.stderr.write(${JSON.stringify(LEAK.stderr)} + "\\n");
if (plan.hang) {
  const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.appendFileSync(path.join(dir, "children.log"), String(child.pid) + "\\n");
  setInterval(() => {}, 1000);
} else {
  setTimeout(() => {
    process.stdout.write(plan.stdout);
    process.exitCode = plan.exitCode;
  }, plan.delayMs);
}
`;
}

function readPidLines(file: string): number[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map(Number);
}

/** 在临时目录写一个假命令（文件名故意不叫 cswap / agy-swap：格式要按 JSON 结构认，不按命令名）。 */
export function writeFakeQuotaCommand(name: string, plan: FakePlan): FakeQuotaCommand {
  const dir = makeTempDir("orca-770-cmd-");
  const script = join(dir, name);
  const planPath = join(dir, "plan.json");
  const writePlan = (next: FakePlan): void => {
    const tmp = `${planPath}.${String(process.pid)}.tmp`;
    writeFileSync(tmp, JSON.stringify({ exitCode: 0, delayMs: 0, hang: false, ...next }), "utf8");
    renameSync(tmp, planPath);
  };
  writePlan(plan);
  const scriptTmp = `${script}.${String(process.pid)}.tmp`;
  writeFileSync(scriptTmp, fakeScriptSource(dir), { encoding: "utf8", mode: 0o755 });
  chmodSync(scriptTmp, 0o755);
  renameSync(scriptTmp, script);
  const pids = (): number[] => [...readPidLines(join(dir, "calls.log")), ...readPidLines(join(dir, "children.log"))];
  cleanups.push(() => {
    for (const pid of pids().filter(isProcessAlive)) process.kill(pid, "SIGKILL");
  });
  return {
    argv: [script, "list", "--json"],
    setPlan: writePlan,
    calls: () => readPidLines(join(dir, "calls.log")).length,
    pids,
    remove: () => {
      rmSync(script, { force: true });
    },
  };
}

export interface FleetCommands {
  readonly claude_code: FakeQuotaCommand;
  readonly agy: FakeQuotaCommand;
  readonly codex: FakeQuotaCommand;
}

/** 三个程序都配上：claude_code 吐 cswap 格式、agy 吐 agy-swap 格式、codex 吐公开标准格式。 */
export function writeFleetCommands(): FleetCommands {
  return {
    claude_code: writeFakeQuotaCommand("claude-quota-fake", { stdout: cswapFleetStdout() }),
    agy: writeFakeQuotaCommand("agy-quota-fake", { stdout: agyFleetStdout() }),
    codex: writeFakeQuotaCommand("codex-quota-fake", { stdout: standardFleetStdout() }),
  };
}

/** 只配 claude_code 和 agy（codex 没配 quota_command）。 */
export function writeClaudeAndAgyCommands(): Pick<FleetCommands, "claude_code" | "agy"> {
  const { claude_code, agy } = writeFleetCommands();
  return { claude_code, agy };
}

/** 把这些名字的假程序放到 PATH 最前面，谁被执行就记一笔（看「没配命令」时是不是真的什么进程都没起）。 */
export function installPathTrap(names: readonly string[]): { readonly hits: () => number; readonly reset: () => void } {
  const dir = makeTempDir("orca-770-trap-");
  const log = join(dir, "trap.log");
  for (const name of names) {
    const file = join(dir, name);
    const tmp = `${file}.${String(process.pid)}.tmp`;
    writeFileSync(tmp, `#!/bin/sh\necho "$0" >> ${JSON.stringify(log)}\n`, { encoding: "utf8", mode: 0o755 });
    chmodSync(tmp, 0o755);
    renameSync(tmp, file);
  }
  const previous = process.env["PATH"];
  process.env["PATH"] = previous === undefined ? dir : `${dir}${delimiter}${previous}`;
  cleanups.push(() => {
    process.env["PATH"] = previous;
  });
  return {
    hits: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.length > 0).length : 0),
    reset: () => {
      rmSync(log, { force: true });
    },
  };
}

// ───────── 把收到的每条日志原样记下的 logger ─────────
interface RecordingLogger extends ServerLogger {
  readonly lines: string[];
}

function createRecordingLogger(): RecordingLogger {
  const lines: string[] = [];
  const show = (value: unknown): string => inspect(value, { depth: 12, breakLength: Number.POSITIVE_INFINITY });
  const recorder =
    (level: string) =>
    (event: string, fields?: Readonly<Record<string, unknown>>): void => {
      lines.push(`${level} ${event} ${show(fields)}`);
    };
  return {
    lines,
    operation: recorder("operation"),
    usage: (metric, counts) => {
      lines.push(`usage ${metric} ${show(counts)}`);
    },
    debug: recorder("debug"),
    info: recorder("info"),
    warn: recorder("warn"),
    error: recorder("error"),
    registerRemoteMachines: () => undefined,
    getDroppedCount: () => 0,
  };
}

// ───────── 起后台 ─────────
export interface QuotaServerSetup {
  readonly commands?: Partial<Record<QuotaProvider, FakeQuotaCommand>>;
  /** 追加进 config.toml 的段（短名表、[quota] 等）。 */
  readonly extraToml?: string;
}

export interface QuotaServer {
  readonly server: RunningServer;
  readonly logger: RecordingLogger;
  readonly clock: QuotaClock;
}

function configToml(setup: QuotaServerSetup): string {
  const sections: string[] = [];
  for (const [provider, command] of Object.entries(setup.commands ?? {})) {
    sections.push(`[providers.${provider}]\nquota_command = ${JSON.stringify(command.argv)}\n`);
  }
  return [...sections, setup.extraToml ?? ""].join("\n");
}

export async function startQuotaServer(setup: QuotaServerSetup): Promise<QuotaServer> {
  const root = makeTempDir("orca-770-srv-");
  const orcaHome = join(root, "orca-home");
  const homeDir = join(root, "home");
  mkdirSync(join(orcaHome, "config"), { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(orcaHome, "config", "config.toml"), configToml(setup), { encoding: "utf8", mode: 0o600 });
  const clock = createQuotaClock();
  const logger = createRecordingLogger();
  const options: StartServerOptions = {
    configOptions: { env: { ORCA_HOME: orcaHome, ORCA_PORT: "0" }, homeDir },
    herdrClient: createStubHerdrClient(),
    boardDistDir: "",
    logger,
  };
  const server = await startServer(withQuotaClock(options, clock));
  cleanups.push(() => server.stop());
  return { server, logger, clock };
}

// ───────── 经 HTTP 调 GET /quota ─────────
const QUOTA_PATH = `${API_PREFIX}${listQuotaProcedure["~orpc"].route.path ?? "/quota"}`;

export interface QuotaReply {
  readonly status: number;
  readonly text: string;
}

/** `token` 不给 = 交办人凭证；`null` = 不带凭证。 */
export async function requestQuota(
  server: RunningServer,
  options: { readonly refresh?: boolean; readonly token?: string | null } = {},
): Promise<QuotaReply> {
  const headers: Record<string, string> = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION };
  const token = options.token === undefined ? server.ownerToken : options.token;
  if (token !== null) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(`${server.baseUrl}${QUOTA_PATH}${options.refresh === true ? "?refresh=true" : ""}`, { headers });
  return { status: res.status, text: await res.text() };
}

/** 交办人凭证调 GET /quota：要求 200、输出过 ListQuotaOutputSchema，返回解析后的 JSON。 */
export async function listQuota(server: RunningServer, options: { readonly refresh?: boolean } = {}): Promise<unknown> {
  const reply = await requestQuota(server, options.refresh === true ? { refresh: true } : {});
  expect(reply.status, reply.text).toBe(200);
  const body = parseJson(reply.text, z.unknown());
  const parsed = ListQuotaOutputSchema.safeParse(body);
  expect(parsed.error?.issues ?? [], "GET /quota output must match ListQuotaOutputSchema").toEqual([]);
  return body;
}
