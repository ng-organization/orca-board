// #978 验收预写共用桩（桥接脚本侧）：在一次性临时目录里直接起 Claude Code 状态栏桥接脚本
// packages/host-runtime/src/claude-statusline/bridge.ts（Node 直接跑 .ts），按小单写明的环境变量约定喂原命令与状态目录：
// ORCA_CLAUDE_STATUSLINE_PREV_CMD / ORCA_CLAUDE_STATUSLINE_STATE_DIR / ORCA_CLAUDE_STATUSLINE_WRAPPER / ORCA_STATUSLINE_SHELL。
// 收集 stdout / stderr 原始字节、退出码、耗时与转存文件（<stateDir>/claude-session-quota/ 与其下 by-pid/）。
// 只用临时目录，不碰本机真实 Claude Code 设置；对实现不做小单以外的约定。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME,
  CLAUDE_SESSION_QUOTA_DIR_NAME,
  CLAUDE_STATUSLINE_WRAPPER_BIN_NAME,
} from "@orca-board/host-runtime";

export const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
export const BRIDGE_REL = join("packages", "host-runtime", "src", "claude-statusline", "bridge.ts");
const BRIDGE_ENTRY = join(REPO_ROOT, BRIDGE_REL);
const DOWNSTREAM_SHELL = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
export const RESET_5H = 1_797_000_000;
export const RESET_7D = 1_797_400_000;

export interface BridgeDirs {
  readonly root: string;
  readonly stateDir: string;
  readonly quotaDir: string;
  readonly byPidDir: string;
  readonly wrapper: string;
}

const createdRoots: string[] = [];

export async function makeBridgeDirs(): Promise<BridgeDirs> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orca-bridge-978-")));
  createdRoots.push(root);
  const stateDir = join(root, "state");
  const quotaDir = join(stateDir, CLAUDE_SESSION_QUOTA_DIR_NAME);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  return { root, stateDir, quotaDir, byPidDir: join(quotaDir, CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME), wrapper: join(root, "bin", CLAUDE_STATUSLINE_WRAPPER_BIN_NAME) };
}

export async function removeBridgeDirs(): Promise<void> {
  for (const root of createdRoots.splice(0)) await rm(root, { recursive: true, force: true });
}

/** 包装脚本 exec 桥接脚本时交给它的环境：原命令只走环境变量（不进 argv），外加终端尺寸与 TERM。 */
export function bridgeEnv(dirs: BridgeDirs, prevCmd: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: process.env["HOME"] ?? dirs.root,
    COLUMNS: "120",
    LINES: "40",
    TERM: "xterm-256color",
    ORCA_CLAUDE_STATUSLINE_PREV_CMD: prevCmd,
    ORCA_CLAUDE_STATUSLINE_STATE_DIR: dirs.stateDir,
    ORCA_CLAUDE_STATUSLINE_WRAPPER: dirs.wrapper,
    ORCA_STATUSLINE_SHELL: DOWNSTREAM_SHELL,
    ...extra,
  };
}

export interface ProcessRun {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly ms: number;
  readonly stdinError: string | null;
}

/** 写完 stdin 后等进程退出且输出流关闭；写 stdin 遇断管（对方不读）只记下来，不算测试错误。 */
export function collectRun(child: ChildProcessWithoutNullStreams, stdin: string | Buffer): Promise<ProcessRun> {
  const started = performance.now();
  const [out, err]: [Buffer[], Buffer[]] = [[], []];
  let stdinError: string | null = null;
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  child.stdin.on("error", (error: Error) => { stdinError = error.message; });
  child.stdin.end(stdin);
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err), code, signal, ms: performance.now() - started, stdinError });
    });
  });
}

export interface BridgeRunOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: string | Buffer;
  /** 预加载模块（node --import），用来记模块清单或模拟白名单失效。 */
  readonly preload?: string;
  /** true 时经 /bin/bash 中转（bash 留在父进程链上，像 Claude Code 经 shell 跑状态栏命令）。 */
  readonly viaShell?: boolean;
}

export function spawnBridge(opts: BridgeRunOptions): ChildProcessWithoutNullStreams {
  const nodeArgs = [...(opts.preload !== undefined ? ["--import", pathToFileURL(opts.preload).href] : []), BRIDGE_ENTRY];
  if (opts.viaShell === true) {
    return spawn("/bin/bash", ["-c", '"$0" "$@"; exit $?', process.execPath, ...nodeArgs], { env: opts.env });
  }
  return spawn(process.execPath, nodeArgs, { env: opts.env });
}

export const runBridge = (opts: BridgeRunOptions): Promise<ProcessRun> => collectRun(spawnBridge(opts), opts.stdin);

export interface QuotaSample {
  readonly sessionId: string;
  readonly fivePct: number;
  readonly fiveReset: number;
  readonly sevenPct: number;
  readonly sevenReset: number;
}

/** Claude Code 状态栏 stdin 的 JSON：session_id + rate_limits 两个窗口，extra 里放其余字段。 */
export function statusLinePayload(sample: QuotaSample, extra: Readonly<Record<string, unknown>> = {}): string {
  const rateLimits = { five_hour: { used_percentage: sample.fivePct, resets_at: sample.fiveReset }, seven_day: { used_percentage: sample.sevenPct, resets_at: sample.sevenReset } };
  return JSON.stringify({ hook_event_name: "Status", session_id: sample.sessionId, ...extra, rate_limits: rateLimits });
}

const JsonObjectSchema = z.record(z.string(), z.unknown());

export async function readJsonObject(filePath: string): Promise<Record<string, unknown>> {
  return parseJson(await readFile(filePath, "utf8"), JsonObjectSchema);
}

export const quotaFileOf = (dirs: BridgeDirs, sessionId: string): string => join(dirs.quotaDir, `${sessionId}.json`);

/** 状态目录下全部文件（相对路径 → 文本），用来查有没有不该落盘的内容。 */
export async function readTree(root: string, dir = root, out = new Map<string, string>()): Promise<ReadonlyMap<string, string>> {
  if (!existsSync(dir)) return out;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await readTree(root, full, out);
    else out.set(relative(root, full), await readFile(full, "utf8"));
  }
  return out;
}

export async function writePreload(dirs: BridgeDirs, name: string, source: string): Promise<string> {
  const filePath = join(dirs.root, name);
  await writeFile(filePath, source, "utf8");
  return filePath;
}
