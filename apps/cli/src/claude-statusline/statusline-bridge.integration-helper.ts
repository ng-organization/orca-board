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

export const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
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
  readonly preload?: string;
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

export function statusLinePayload(sample: QuotaSample, extra: Readonly<Record<string, unknown>> = {}): string {
  const rateLimits = { five_hour: { used_percentage: sample.fivePct, resets_at: sample.fiveReset }, seven_day: { used_percentage: sample.sevenPct, resets_at: sample.sevenReset } };
  return JSON.stringify({ hook_event_name: "Status", session_id: sample.sessionId, ...extra, rate_limits: rateLimits });
}

const JsonObjectSchema = z.record(z.string(), z.unknown());

export async function readJsonObject(filePath: string): Promise<Record<string, unknown>> {
  return parseJson(await readFile(filePath, "utf8"), JsonObjectSchema);
}

export const quotaFileOf = (dirs: BridgeDirs, sessionId: string): string => join(dirs.quotaDir, `${sessionId}.json`);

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
