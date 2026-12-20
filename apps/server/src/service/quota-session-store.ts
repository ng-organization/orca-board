import { lstat, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  findQuotaLeakViolations,
  isValidSessionQuotaId,
  parseJson,
  validateSessionQuotaPidIndex,
  validateSessionQuotaRecord,
  type SessionQuotaPidIndexRecord,
  type SessionSelfReportedQuotaRecord,
} from "@orca-board/contract";
import {
  CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME,
  CLAUDE_SESSION_QUOTA_DIR_NAME,
} from "@orca-board/host-runtime";
import { z } from "zod";
import type { ProcessNodeInfo } from "../adapters/process-tree.ts";

const MAX_SESSION_QUOTA_FILE_BYTES = 64 * 1024;
const TERMINAL_CREATED_SKEW_TOLERANCE_MS = 5_000;
const SHELL_NAMES: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "fish", "csh", "tcsh", "ksh", "ash",
]);
const EXPECTED_FS_CODES: ReadonlySet<string> = new Set([
  "ENOENT", "ENOTDIR", "EACCES", "EPERM",
]);

function isExpectedFsError(err: unknown): boolean {
  return err instanceof Error && "code" in err && typeof err.code === "string" && EXPECTED_FS_CODES.has(err.code);
}

function isShellComm(comm: string | null | undefined): boolean {
  if (comm === null || comm === undefined) return false;
  const trimmed = comm.trim();
  if (trimmed.length === 0) return false;
  return SHELL_NAMES.has(basename(trimmed).replace(/^-+/u, "").toLowerCase());
}

async function readSafeJsonFile(
  filePath: string,
  extraHomePrefixes?: readonly string[],
): Promise<unknown> {
  let raw: string;
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.size > MAX_SESSION_QUOTA_FILE_BYTES) return null;
    raw = await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if (isExpectedFsError(err)) return null;
    throw err;
  }
  if (findQuotaLeakViolations(raw, extraHomePrefixes).length > 0) return null;
  try {
    return parseJson(raw, z.unknown());
  } catch (err: unknown) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

interface PidCandidate {
  readonly sessionId: string;
  readonly nonShell: boolean;
  readonly updatedAtMs: number;
}

function toValidPidCandidate(
  node: ProcessNodeInfo,
  idx: SessionQuotaPidIndexRecord | null,
  minUpdatedAtMs: number | null,
): PidCandidate | null {
  if (idx === null) return null;
  const updatedAtMs = Date.parse(idx.updatedAt);
  if (!Number.isFinite(updatedAtMs)) return null;
  if (minUpdatedAtMs !== null && updatedAtMs < minUpdatedAtMs) return null;
  if (idx.procStartTicks !== null && node.startTimeTicks !== null && idx.procStartTicks !== node.startTimeTicks) {
    return null;
  }
  return { sessionId: idx.sessionId, nonShell: !isShellComm(node.comm), updatedAtMs };
}

function isBetterCandidate(candidate: PidCandidate, current: PidCandidate | null): boolean {
  if (current === null) return true;
  if (candidate.nonShell !== current.nonShell) return candidate.nonShell;
  return candidate.updatedAtMs > current.updatedAtMs;
}

function pickBestPidSessionId(
  entries: readonly { readonly node: ProcessNodeInfo; readonly idx: SessionQuotaPidIndexRecord | null }[],
  terminalCreatedMs: number | null,
): string | null {
  const minUpdatedAtMs =
    terminalCreatedMs !== null && Number.isFinite(terminalCreatedMs) && terminalCreatedMs > 0
      ? terminalCreatedMs - TERMINAL_CREATED_SKEW_TOLERANCE_MS
      : null;
  let best: PidCandidate | null = null;
  for (const entry of entries) {
    const candidate = toValidPidCandidate(entry.node, entry.idx, minUpdatedAtMs);
    if (candidate !== null && isBetterCandidate(candidate, best)) {
      best = candidate;
    }
  }
  return best?.sessionId ?? null;
}

export interface SessionQuotaStore {
  readBySessionId(sessionId: string): Promise<SessionSelfReportedQuotaRecord | null>;
  findSessionIdByProcessNodes(params: {
    readonly nodes: readonly ProcessNodeInfo[];
    readonly terminalCreatedMs: number | null;
  }): Promise<string | null>;
}

export interface CreateSessionQuotaStoreOptions {
  readonly stateDir: string;
  readonly extraHomePrefixes?: readonly string[];
}

export function createSessionQuotaStore(options: CreateSessionQuotaStoreOptions): SessionQuotaStore {
  const quotaDir = join(options.stateDir, CLAUDE_SESSION_QUOTA_DIR_NAME);
  const byPidDir = join(quotaDir, CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME);
  const extraHomePrefixes = options.extraHomePrefixes;

  async function readPidIndex(pid: number): Promise<SessionQuotaPidIndexRecord | null> {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    const parsed = await readSafeJsonFile(join(byPidDir, `${String(pid)}.json`), extraHomePrefixes);
    if (parsed === null) return null;
    const validated = validateSessionQuotaPidIndex(parsed);
    return validated !== null && validated.pid === pid ? validated : null;
  }

  return {
    async readBySessionId(sessionId: string): Promise<SessionSelfReportedQuotaRecord | null> {
      if (!isValidSessionQuotaId(sessionId)) return null;
      const parsed = await readSafeJsonFile(join(quotaDir, `${sessionId}.json`), extraHomePrefixes);
      if (parsed === null) return null;
      const validated = validateSessionQuotaRecord(parsed);
      return validated !== null && validated.sessionId === sessionId ? validated : null;
    },
    async findSessionIdByProcessNodes(params): Promise<string | null> {
      if (params.nodes.length === 0) return null;
      const entries = await Promise.all(
        params.nodes.map(async (node) => ({ node, idx: await readPidIndex(node.pid) })),
      );
      return pickBestPidSessionId(entries, params.terminalCreatedMs);
    },
  };
}
