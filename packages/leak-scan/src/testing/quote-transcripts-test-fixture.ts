import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  exportPureHashSnapshot,
  openOwnerQuoteCacheSession,
  verifyPureHashSnapshot,
  type OwnerQuoteConversationFormat,
} from "../index.ts";

/** Fixed clock for every transcript and query, so results never depend on the day the tests run. */
const TRANSCRIPT_NOW_MS = Date.parse("2026-12-10T08:00:00.000Z");
const MESSAGE_TIME = "2026-12-09T08:00:00.000Z";
const FIRST_MTIME_MS = Date.parse("2026-12-09T09:00:00.000Z");
const MTIME_STEP_MS = 60_000;

export interface QuoteCacheDirs {
  readonly roots: readonly string[];
  readonly cacheDir: string;
  readonly excludeFile: string;
}

export interface TempQuoteWorkspace extends QuoteCacheDirs {
  readonly root: string;
  readonly dir: string;
  readonly remove: () => void;
}

/** Roots, cache directory and exclude list all live in one temp directory; no default location is used. */
export function createTempQuoteWorkspace(): TempQuoteWorkspace {
  const dir = mkdtempSync(join(tmpdir(), "oq-transcripts-"));
  const root = join(dir, "root");
  const excludeFile = join(dir, "exclude.txt");
  mkdirSync(root);
  writeFileSync(excludeFile, "");
  return {
    dir,
    root,
    roots: [root],
    cacheDir: join(dir, "cache"),
    excludeFile,
    remove: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function padJsonLine(record: Readonly<Record<string, unknown>>, lineBytes: number): string {
  const bare = Buffer.byteLength(`${JSON.stringify({ ...record, pad: "" })}\n`);
  if (bare > lineBytes) throw new Error(`line needs at least ${String(bare)} bytes`);
  return `${JSON.stringify({ ...record, pad: "x".repeat(lineBytes - bare) })}\n`;
}

/** One owner message line of exactly `lineBytes` bytes, newline included. */
export function ownerLine(
  format: OwnerQuoteConversationFormat,
  text: string,
  lineBytes = 600,
  extra: Readonly<Record<string, unknown>> = {},
): string {
  const record =
    format === "claude_code"
      ? { type: "user", timestamp: MESSAGE_TIME, message: { role: "user", content: text }, ...extra }
      : { type: "USER_INPUT", created_at: MESSAGE_TIME, content: `<USER_REQUEST>${text}</USER_REQUEST>`, ...extra };
  return padJsonLine(record, lineBytes);
}

/** One line of exactly `lineBytes` bytes that never holds an owner message. */
export function replyLine(format: OwnerQuoteConversationFormat, lineBytes: number): string {
  return padJsonLine({ type: format === "claude_code" ? "assistant" : "PLANNER_RESPONSE" }, lineBytes);
}

export function transcriptPath(
  root: string,
  format: OwnerQuoteConversationFormat,
  sessionId: string,
): string {
  return format === "claude_code"
    ? join(root, "projects", "-srv-demo", `${sessionId}.jsonl`)
    : join(root, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
}

function setMtimeStep(filePath: string, step: number): void {
  const at = new Date(FIRST_MTIME_MS + step * MTIME_STEP_MS);
  utimesSync(filePath, at, at);
}

/** `step` orders the writes to one file: each step is a distinct, explicit modification time. */
export function writeTranscript(filePath: string, content: string, step = 0): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  setMtimeStep(filePath, step);
}

export function appendTranscript(filePath: string, content: string | Uint8Array, step: number): void {
  appendFileSync(filePath, content);
  setMtimeStep(filePath, step);
}

/** Overwrites the bytes of the existing file: same inode, nothing truncated or replaced. */
export function rewriteTranscriptInPlace(filePath: string, content: string, step: number): void {
  const before = statSync(filePath, { bigint: true });
  const bytes = Buffer.from(content);
  if (BigInt(bytes.length) < before.size) throw new Error("rewrite must not shrink the file");
  const fd = openSync(filePath, "r+");
  try {
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written, written);
    }
  } finally {
    closeSync(fd);
  }
  setMtimeStep(filePath, step);
  const after = statSync(filePath, { bigint: true });
  if (after.ino !== before.ino || after.dev !== before.dev || after.mtimeNs === before.mtimeNs) {
    throw new Error("rewrite must keep the inode and change the modification time");
  }
}

/** Updates the cache once, then reports which of the named quotes it finds. */
export function updateAndFindQuotes<K extends string>(
  dirs: QuoteCacheDirs,
  quotes: Readonly<Record<K, string>>,
): { readonly bytesRead: number; readonly files: number; readonly found: readonly string[] } {
  const session = openOwnerQuoteCacheSession({
    roots: dirs.roots,
    cacheDir: dirs.cacheDir,
    excludeFile: dirs.excludeFile,
    nowMs: TRANSCRIPT_NOW_MS,
  });
  try {
    const found = Object.entries<string>(quotes)
      .filter(([, text]) => session.checkText(text).matched)
      .map(([name]) => name);
    return { bytesRead: session.bytesRead, files: session.files, found };
  } finally {
    session.close();
  }
}

/** Sizes of the cache as the public snapshot export reports them; a double insert shows up here. */
export function countIndexed(
  dirs: QuoteCacheDirs,
): { readonly docs: number; readonly postings: number } {
  const snapshotPath = `${dirs.cacheDir}-snapshot.sqlite`;
  exportPureHashSnapshot({ cacheDir: dirs.cacheDir, snapshotPath });
  const verified = verifyPureHashSnapshot(snapshotPath);
  if (!verified.ok) throw new Error(`snapshot rejected: ${verified.reason}`);
  return { docs: verified.docCount, postings: verified.postingCount };
}

/** What a cache built from nothing over the same transcripts holds. */
export function countIndexedFromScratch(
  dirs: QuoteCacheDirs,
): { readonly docs: number; readonly postings: number } {
  const fresh = { ...dirs, cacheDir: `${dirs.cacheDir}-from-scratch` };
  updateAndFindQuotes(fresh, {});
  return countIndexed(fresh);
}
