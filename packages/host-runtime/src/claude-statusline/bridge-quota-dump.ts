import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

const QUOTA_DIR_NAME = "claude-session-quota";
const BY_PID_DIR_NAME = "by-pid";
const RECORD_SCHEMA_VERSION = 1;
const PID_INDEX_SCHEMA_VERSION = 1;
const CLEANUP_PROBABILITY = 1 / 32;
const CLEANUP_MAX_DELETES = 50;
const STALE_JSON_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_TMP_MS = 60 * 60 * 1000;
const BY_PID_REFRESH_MS = 5_000;
const SHELL_BASENAMES = new Set(["sh", "bash", "zsh", "dash"]);

type SessionQuotaLeaf = typeof import("@orca-board/contract/session-quota-leaf");

interface ProcessInfo {
  readonly pid: number;
  readonly ppid: number;
  readonly comm: string;
  readonly startTicks: number | null;
}

type DumpOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorCodeOf(err: unknown): string | undefined {
  if (err instanceof Error && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return undefined;
}

function normalizeComm(rawComm: string): string {
  const base = basename(rawComm.trim());
  return base.startsWith("-") ? base.slice(1) : base;
}

function readLinuxProcInfo(pid: number): { readonly ok: true; readonly info: ProcessInfo } | { readonly ok: false; readonly reason: string } {
  try {
    const statText = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    const openIdx = statText.indexOf("(");
    const closeIdx = statText.lastIndexOf(")");
    if (openIdx === -1 || closeIdx <= openIdx) return { ok: false, reason: "invalid_stat" };
    const comm = statText.slice(openIdx + 1, closeIdx);
    const rest = statText.slice(closeIdx + 2).trim().split(/\s+/u);
    const ppid = Number.parseInt(rest[1] ?? "", 10);
    const ticks = Number.parseInt(rest[19] ?? "", 10);
    if (!Number.isSafeInteger(ppid) || ppid < 0) return { ok: false, reason: "invalid_ppid" };
    const startTicks = Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : null;
    return { ok: true, info: { pid, ppid, comm, startTicks } };
  } catch (err: unknown) {
    return { ok: false, reason: errorReason(err) };
  }
}

function readPsProcInfo(pid: number): { readonly ok: true; readonly info: ProcessInfo } | { readonly ok: false; readonly reason: string } {
  try {
    const out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = /^\s*(\d+)\s+(.+)$/u.exec(out);
    if (match?.[1] === undefined || match[2] === undefined) return { ok: false, reason: "invalid_ps" };
    const ppid = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(ppid) || ppid < 0) return { ok: false, reason: "invalid_ppid" };
    return { ok: true, info: { pid, ppid, comm: match[2], startTicks: null } };
  } catch (err: unknown) {
    return { ok: false, reason: errorReason(err) };
  }
}

function findClaudeAncestor(): { readonly pid: number; readonly procStartTicks: number | null } {
  let current = process.ppid;
  for (let depth = 0; depth <= 2 && current > 1; depth += 1) {
    const res = process.platform === "linux" ? readLinuxProcInfo(current) : readPsProcInfo(current);
    if (!res.ok) break;
    if (!SHELL_BASENAMES.has(normalizeComm(res.info.comm))) {
      return { pid: res.info.pid, procStartTicks: res.info.startTicks };
    }
    current = res.info.ppid;
  }
  return { pid: process.ppid, procStartTicks: null };
}

function collectExtraHomePrefixes(): readonly string[] {
  const home = process.env["HOME"]?.trim();
  return home !== undefined && home.length >= 2 ? [home] : [];
}

function readJsonQuietly(filePath: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return { ok: true, value: parsed };
  } catch (err: unknown) {
    return { ok: false, reason: errorReason(err) };
  }
}

function removeTmpQuietly(tmpPath: string): DumpOutcome {
  try {
    rmSync(tmpPath, { force: true });
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: errorReason(err) };
  }
}

function writeCheckedJsonAtomic(
  dir: string,
  fileName: string,
  value: unknown,
  leaf: SessionQuotaLeaf,
  extraHomePrefixes: readonly string[],
): DumpOutcome {
  const serialized = JSON.stringify(value);
  leaf.assertNoQuotaLeak(serialized, extraHomePrefixes);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpName = `.${fileName}.${String(process.pid)}.${randomBytes(4).toString("hex")}.tmp`;
  const tmpPath = join(dir, tmpName);
  const finalPath = join(dir, fileName);
  try {
    writeFileSync(tmpPath, `${serialized}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, finalPath);
    return { ok: true };
  } catch (err: unknown) {
    removeTmpQuietly(tmpPath);
    return { ok: false, reason: errorReason(err) };
  }
}

function removeIfStale(fullPath: string, name: string, nowMs: number): boolean {
  const isTmp = name.endsWith(".tmp");
  const isJson = name.endsWith(".json");
  if (!isTmp && !isJson) return false;
  try {
    const ageMs = nowMs - statSync(fullPath).mtimeMs;
    if ((isTmp && ageMs > STALE_TMP_MS) || (isJson && ageMs > STALE_JSON_MS)) {
      rmSync(fullPath, { force: true });
      return true;
    }
    return false;
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code === "ENOENT" || code === "EACCES" || code === "EPERM") return false;
    throw err;
  }
}

function cleanupDirectory(dir: string, nowMs: number, budget: number): number {
  if (budget <= 0 || !existsSync(dir)) return 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code === "ENOENT" || code === "EACCES" || code === "EPERM") return 0;
    throw err;
  }
  let removed = 0;
  for (const name of names) {
    if (removed >= budget) break;
    if (removeIfStale(join(dir, name), name, nowMs)) removed += 1;
  }
  return removed;
}

function maybeLazyCleanup(quotaDir: string, byPidDir: string, nowMs: number): void {
  if (Math.random() >= CLEANUP_PROBABILITY) return;
  const removed = cleanupDirectory(quotaDir, nowMs, CLEANUP_MAX_DELETES);
  cleanupDirectory(byPidDir, nowMs, CLEANUP_MAX_DELETES - removed);
}

function findPreviousPidReceivedAt(
  leaf: SessionQuotaLeaf,
  quotaDir: string,
  byPidDir: string,
  claudePid: number,
  parsed: NonNullable<ReturnType<SessionQuotaLeaf["parseSessionQuotaFromStatusLinePayload"]>>,
): string | null {
  const idxJson = readJsonQuietly(join(byPidDir, `${String(claudePid)}.json`));
  const pidIdx = idxJson.ok ? leaf.validateSessionQuotaPidIndex(idxJson.value) : null;
  if (pidIdx === null || pidIdx.sessionId === parsed.sessionId) return null;
  const prevJson = readJsonQuietly(join(quotaDir, `${pidIdx.sessionId}.json`));
  const prevRec = prevJson.ok ? leaf.validateSessionQuotaRecord(prevJson.value) : null;
  return prevRec !== null && leaf.areSessionQuotaWindowsEqual(prevRec, parsed)
    ? prevRec.receivedAt
    : null;
}

function resolveReceivedAtForRecord(params: {
  readonly leaf: SessionQuotaLeaf;
  readonly quotaDir: string;
  readonly byPidDir: string;
  readonly claudePid: number;
  readonly parsed: NonNullable<ReturnType<SessionQuotaLeaf["parseSessionQuotaFromStatusLinePayload"]>>;
  readonly nowIso: string;
}): { readonly skipWrite: boolean; readonly receivedAt: string } {
  const { leaf, parsed } = params;
  const existingJson = readJsonQuietly(join(params.quotaDir, `${parsed.sessionId}.json`));
  const existing = existingJson.ok ? leaf.validateSessionQuotaRecord(existingJson.value) : null;
  if (existing !== null && leaf.areSessionQuotaWindowsEqual(existing, parsed)) {
    return { skipWrite: true, receivedAt: existing.receivedAt };
  }
  if (existing === null) {
    const inherited = findPreviousPidReceivedAt(leaf, params.quotaDir, params.byPidDir, params.claudePid, parsed);
    if (inherited !== null) return { skipWrite: false, receivedAt: inherited };
  }
  return { skipWrite: false, receivedAt: params.nowIso };
}

function shouldUpdatePidIndex(params: {
  readonly leaf: SessionQuotaLeaf;
  readonly byPidFile: string;
  readonly claudePid: number;
  readonly sessionId: string;
  readonly procStartTicks: number | null;
  readonly nowMs: number;
}): boolean {
  const idxJson = readJsonQuietly(params.byPidFile);
  const existing = idxJson.ok ? params.leaf.validateSessionQuotaPidIndex(idxJson.value) : null;
  if (existing === null) return true;
  if (
    existing.pid !== params.claudePid ||
    existing.sessionId !== params.sessionId ||
    existing.procStartTicks !== params.procStartTicks
  ) {
    return true;
  }
  const updatedMs = Date.parse(existing.updatedAt);
  return !Number.isFinite(updatedMs) || params.nowMs - updatedMs >= BY_PID_REFRESH_MS;
}

export async function dumpQuotaQuietly(rawBuffer: Buffer | null, stateDir: string): Promise<DumpOutcome> {
  if (rawBuffer === null || rawBuffer.length === 0 || stateDir.length === 0) return { ok: true };
  try {
    const leaf = await import("@orca-board/contract/session-quota-leaf");
    const rawJson: unknown = JSON.parse(rawBuffer.toString("utf8"));
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const parsed = leaf.parseSessionQuotaFromStatusLinePayload(rawJson, nowIso);
    if (parsed === null) return { ok: true };
    const quotaDir = join(stateDir, QUOTA_DIR_NAME);
    const byPidDir = join(quotaDir, BY_PID_DIR_NAME);
    const extraHomePrefixes = collectExtraHomePrefixes();
    const ancestor = findClaudeAncestor();
    const freshness = resolveReceivedAtForRecord({
      leaf, quotaDir, byPidDir, claudePid: ancestor.pid, parsed, nowIso,
    });
    if (!freshness.skipWrite) {
      const record = {
        schemaVersion: RECORD_SCHEMA_VERSION,
        sessionId: parsed.sessionId,
        receivedAt: freshness.receivedAt,
        fiveHour: parsed.fiveHour,
        sevenDay: parsed.sevenDay,
      };
      writeCheckedJsonAtomic(quotaDir, `${parsed.sessionId}.json`, record, leaf, extraHomePrefixes);
    }
    const byPidFileName = `${String(ancestor.pid)}.json`;
    if (shouldUpdatePidIndex({
      leaf, byPidFile: join(byPidDir, byPidFileName),
      claudePid: ancestor.pid, sessionId: parsed.sessionId,
      procStartTicks: ancestor.procStartTicks, nowMs,
    })) {
      const pidRecord = {
        schemaVersion: PID_INDEX_SCHEMA_VERSION,
        pid: ancestor.pid,
        sessionId: parsed.sessionId,
        updatedAt: nowIso,
        procStartTicks: ancestor.procStartTicks,
      };
      writeCheckedJsonAtomic(byPidDir, byPidFileName, pidRecord, leaf, extraHomePrefixes);
    }
    maybeLazyCleanup(quotaDir, byPidDir, nowMs);
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: errorReason(err) };
  }
}
