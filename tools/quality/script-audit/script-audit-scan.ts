import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { open, readdir, stat, type FileHandle } from "node:fs/promises";
import { extname, join } from "node:path";
import { compareCodeUnitOrder, formatUnknownError, isEnoentError } from "../check-shared.ts";
import { SCRIPT_EXTENSIONS } from "../external-scripts/external-script-paths.ts";
import type { ScriptAuditConfig } from "./script-audit-config.ts";

/** 记号要写在文件头，指前 20 行。 */
const HEAD_LINES = 20;
const HEAD_MAX_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const NEWLINE_BYTE = 0x0a;
const SKIPPED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "__pycache__", ".venv"]);
const SCRIPT_EXTENSION_SET: ReadonlySet<string> = new Set(SCRIPT_EXTENSIONS.map((ext) => `.${ext}`));

export interface ScannedScript {
  readonly path: string;
  readonly lines: number;
  readonly sha256: string;
  readonly headLines: readonly string[];
}

export interface ScanResult {
  readonly scripts: readonly ScannedScript[];
  readonly errors: readonly string[];
}

export type RecordedPathCheck = (filePath: string) => Promise<boolean>;

interface ScanState {
  readonly exclude: readonly string[];
  readonly signal: AbortSignal;
  readonly isRecordedPath: RecordedPathCheck;
  readonly scripts: Map<string, ScannedScript>;
  readonly errors: string[];
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

async function startsWithShebang(handle: FileHandle): Promise<boolean> {
  const { bytesRead, buffer } = await handle.read(Buffer.alloc(2), 0, 2, 0);
  return bytesRead === 2 && buffer.toString("latin1") === "#!";
}

function countNewlineBytes(chunk: Buffer): number {
  let count = 0;
  for (const byte of chunk) if (byte === NEWLINE_BYTE) count += 1;
  return count;
}

/** 边读边算，不把整个文件放进内存（.ts 也可能是很大的视频）。 */
async function summarizeScript(path: string, handle: FileHandle): Promise<ScannedScript> {
  const hash = createHash("sha256");
  let newlines = 0;
  let head = Buffer.alloc(0);
  let lastByte = NEWLINE_BYTE;
  const buffer = Buffer.alloc(READ_CHUNK_BYTES);
  let position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, READ_CHUNK_BYTES, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    if (newlines < HEAD_LINES && head.length < HEAD_MAX_BYTES) head = Buffer.concat([head, chunk]);
    newlines += countNewlineBytes(chunk);
    lastByte = chunk.at(-1) ?? lastByte;
  }
  return {
    path,
    lines: lastByte === NEWLINE_BYTE ? newlines : newlines + 1,
    sha256: hash.digest("hex"),
    headLines: head.toString("utf8").split(/\r?\n/u).slice(0, HEAD_LINES),
  };
}

async function readScript(path: string, isRecordedPath: RecordedPathCheck): Promise<ScannedScript | null> {
  const handle = await open(path, "r");
  try {
    if (
      !SCRIPT_EXTENSION_SET.has(extname(path)) &&
      !(await startsWithShebang(handle)) &&
      !(await isRecordedPath(path))
    ) {
      return null;
    }
    return await summarizeScript(path, handle);
  } finally {
    await handle.close();
  }
}

/** 查的过程中被删掉的不算出错，别的读不了都记下来。 */
function recordReadError(state: ScanState, path: string, err: unknown): void {
  if (!isEnoentError(err)) state.errors.push(`${path} 读不了：${formatUnknownError(err)}`);
}

async function visitFile(path: string, state: ScanState): Promise<void> {
  if (state.scripts.has(path)) return;
  try {
    const script = await readScript(path, state.isRecordedPath);
    if (script !== null) state.scripts.set(path, script);
  } catch (err: unknown) {
    if (isAbortError(err)) throw err;
    recordReadError(state, path, err);
  }
}

async function walk(dir: string, isRoot: boolean, state: ScanState): Promise<void> {
  state.signal.throwIfAborted();
  if (state.exclude.includes(dir)) return;
  let entries: readonly Dirent[] = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err: unknown) {
    recordReadError(state, dir, err);
  }
  // 嵌在里面的别的仓库、工作目录有自己的检查；工作目录里的 .git 是个文件。
  if (!isRoot && entries.some((entry) => entry.name === ".git")) return;
  for (const entry of entries) {
    state.signal.throwIfAborted();
    const path = join(dir, entry.name);
    if (entry.isFile()) await visitFile(path, state);
    else if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) await walk(path, false, state);
  }
}

async function describeRootProblem(dir: string): Promise<string | null> {
  try {
    return (await stat(dir)).isDirectory() ? null : `${dir} 不是目录`;
  } catch (err: unknown) {
    return isEnoentError(err) ? `目录 ${dir} 不存在` : `目录 ${dir} 读不了：${formatUnknownError(err)}`;
  }
}

const NEVER_RECORDED: RecordedPathCheck = () => Promise.resolve(false);

/** 递归找出配置里各目录下的脚本，不跟软链接；有的目录坏了，好的照查。登记在安装记录里的路径不受「什么算脚本」限制。 */
export async function scanScripts(
  config: ScriptAuditConfig,
  signal: AbortSignal,
  isRecordedPath: RecordedPathCheck = NEVER_RECORDED,
): Promise<ScanResult> {
  const state: ScanState = { exclude: config.exclude, signal, isRecordedPath, scripts: new Map(), errors: [] };
  for (const dir of config.directories) {
    const problem = await describeRootProblem(dir);
    if (problem === null) await walk(dir, true, state);
    else state.errors.push(problem);
  }
  return {
    scripts: [...state.scripts.values()].sort((a, b) => compareCodeUnitOrder(a.path, b.path)),
    errors: state.errors,
  };
}
