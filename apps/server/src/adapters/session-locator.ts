import { homedir } from "node:os";
import { join, posix } from "node:path";
import { ConversationSessionIdSchema, LOCAL_MACHINE_CODE, type ConversationSessionId } from "@orca-board/contract";
import type {
  CachedSessionRecheckOptions, CachedSessionRecheckResult, LocatedSession, LocatedSessionMeta,
  SessionLocateResult, SessionLocateTarget, SessionLocateWithMetaResult, SessionLocatorPort,
} from "./conversation-types.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import { isProcessCommandFailure } from "./process-subtree.ts";
import {
  collectDescendantProcessNodes, createLocalProcessProbe, isBareShellProcessStatus,
  isPossibleShellComm, type LocalProcessProbe, type ProcessNodeInfo,
} from "./process-tree.ts";
import type { PerMachineSerialQueue } from "./remote-file-slice-reader.ts";
import {
  buildClaudeCandidateDirs, encodeClaudeProjectDirName, evaluateClaudeSessionText, readAgyLockNames,
  recheckAgyCached, recheckClaudeCached, resolveClaudeEmptyReason, resolveClaudeJsonlPath, type ClaudeLocateMissTracker,
} from "./session-locator-recheck.ts";
import { locateRemoteSession } from "./session-locator-remote.ts";

export { encodeClaudeProjectDirName };

const AGY_LOCK_RE = /^(.+)\/presence\/([A-Za-z0-9._:-]+)\.lock(?:\s+\(deleted\))?$/u;

async function tryLocateClaudeNode(
  probe: LocalProcessProbe,
  node: ProcessNodeInfo,
  claudeHomeDir: string,
  fallbackCwd: string,
  tracker: ClaudeLocateMissTracker,
): Promise<SessionLocateWithMetaResult | null> {
  const procConfigDir = (await probe.readClaudeConfigDir?.(node.pid))?.trim() ?? "";
  if (procConfigDir.length > 0 && procConfigDir !== claudeHomeDir) {
    tracker.sawCustomConfigDir = true;
  }
  const candidateDirs = buildClaudeCandidateDirs(procConfigDir, claudeHomeDir);
  for (const configDir of candidateDirs) {
    const sessionFilePath = join(configDir, "sessions", `${String(node.pid)}.json`);
    const raw = await probe.readFileText(sessionFilePath);
    if (raw === null) continue;
    const check = evaluateClaudeSessionText(raw, node.pid, node.startTimeTicks);
    if (check.kind === "corrupt") { tracker.sawCorrupt = true; continue; }
    if (check.kind === "proc_start_mismatch") { tracker.sawProcStartMismatch = true; continue; }
    const nextCwd = check.cwd ?? fallbackCwd;
    const resolved = await resolveClaudeJsonlPath(
      probe, claudeHomeDir, check.sessionId, nextCwd, check.transcriptPath, configDir,
    );
    return {
      result: {
        kind: "located",
        session: { provider: "claude_code", sessionId: check.sessionId, filePath: resolved.filePath, fullFilePath: null, fileExists: resolved.fileExists },
        ...(!resolved.fileExists ? { reason: "transcript_missing" } : {}),
      },
      meta: { provider: "claude_code", matchedPid: node.pid, startTimeTicks: node.startTimeTicks, sessionFilePath, fallbackCwd: nextCwd, configDir },
    };
  }
  return null;
}

async function hasRunningNonShellDescendant(
  probe: LocalProcessProbe,
  descendants: readonly ProcessNodeInfo[],
): Promise<boolean> {
  for (const node of descendants) {
    const comm = node.comm?.trim() ?? "";
    if (comm.length === 0) continue;
    if (!isPossibleShellComm(comm)) return true;
    if (probe.inspectLocalProcess !== undefined) {
      const status = await probe.inspectLocalProcess(node.pid);
      if (status.alive && !isBareShellProcessStatus(status)) return true;
    }
  }
  return false;
}

/**
 * Locates a Claude Code session strictly via `<CLAUDE_CONFIG_DIR>/sessions/<pid>.json`
 * with fallback to `<claudeHomeDir>/sessions/<pid>.json` (never reading `*.key` files)
 * and validates `procStart` to guard against PID reuse.
 */
async function locateClaudeLocalWithMeta(
  probe: LocalProcessProbe,
  descendants: readonly ProcessNodeInfo[],
  claudeHomeDir: string,
  fallbackCwd: string,
): Promise<SessionLocateWithMetaResult> {
  const tracker: ClaudeLocateMissTracker = {
    sawCorrupt: false,
    sawProcStartMismatch: false,
    sawCustomConfigDir: false,
  };
  for (const node of descendants) {
    if (!Number.isSafeInteger(node.pid) || node.pid <= 0) continue;
    const located = await tryLocateClaudeNode(probe, node, claudeHomeDir, fallbackCwd, tracker);
    if (located !== null) return located;
  }
  const foregroundAlive = await hasRunningNonShellDescendant(probe, descendants);
  const reason = resolveClaudeEmptyReason(tracker);
  return {
    result: {
      kind: "empty",
      ...(foregroundAlive ? { foregroundAlive: true } : {}),
      ...(reason !== undefined ? { reason } : {}),
    },
    meta: null,
  };
}

export function deriveAgyPathsFromLock(lockPath: string): {
  readonly sessionId: ConversationSessionId;
  readonly filePath: string;
  readonly fullFilePath: string;
} | null {
  const match = AGY_LOCK_RE.exec(lockPath);
  if (match === null) return null;
  const dataDir = match[1];
  const rawSessionId = match[2];
  if (dataDir === undefined || rawSessionId === undefined) return null;
  const sid = ConversationSessionIdSchema.safeParse(rawSessionId);
  if (!sid.success) return null;
  const logsDir = posix.join(dataDir, "brain", sid.data, ".system_generated", "logs");
  return {
    sessionId: sid.data,
    filePath: posix.join(logsDir, "transcript.jsonl"),
    fullFilePath: posix.join(logsDir, "transcript_full.jsonl"),
  };
}

function describeLocateFailure(stage: string, err: unknown): string {
  if (err instanceof Error) {
    const killed = "killed" in err && err.killed === true;
    const signal = "signal" in err && typeof err.signal === "string" ? err.signal : null;
    const code = "code" in err && (typeof err.code === "number" || typeof err.code === "string")
      ? String(err.code)
      : null;
    if (killed || signal !== null) return `${stage}_killed_${signal ?? "signal"}`;
    if (code !== null) return `${stage}_exit_${code}`;
  }
  return `${stage}_failed`;
}

function buildAgyLockNotFound(foregroundAlive: boolean): SessionLocateWithMetaResult {
  return { result: { kind: "empty", ...(foregroundAlive ? { foregroundAlive } : {}) }, meta: null };
}

/**
 * Locates an agy session by scanning the BFS-ordered process tree (shallowest
 * first) for an open `<dataDir>/presence/<sessionId>.lock` file descriptor and
 * deriving `<dataDir>` two levels up (compatible with direct `agy` and `agy-swap`).
 */
async function locateAgyLocalWithMeta(
  probe: LocalProcessProbe,
  descendants: readonly ProcessNodeInfo[],
): Promise<SessionLocateWithMetaResult> {
  let hadOpenFilesFailure = false;
  let lastFailureReason = "list_open_files_failed";
  for (const node of descendants) {
    let openFiles: readonly string[];
    try {
      openFiles = await probe.listOpenFiles(node.pid);
    } catch (err: unknown) {
      if (!isProcessCommandFailure(err)) throw err;
      hadOpenFilesFailure = true;
      lastFailureReason = describeLocateFailure("list_open_files", err);
      continue;
    }
    for (const fdPath of openFiles) {
      const derived = deriveAgyPathsFromLock(fdPath);
      if (derived === null) continue;
      const lockDir = posix.dirname(fdPath);
      const [fileExists, knownLockNames] = await Promise.all([
        probe.fileExists(derived.filePath),
        readAgyLockNames(probe, lockDir),
      ]);
      return {
        result: {
          kind: "located",
          session: {
            provider: "agy",
            sessionId: derived.sessionId,
            filePath: derived.filePath,
            fullFilePath: derived.fullFilePath,
            fileExists,
          },
          ...(!fileExists ? { reason: "transcript_missing" } : {}),
        },
        meta: {
          provider: "agy",
          matchedPid: node.pid,
          lockPath: fdPath,
          lockDir,
          knownLockNames,
        },
      };
    }
  }
  if (hadOpenFilesFailure) {
    return {
      result: { kind: "temporarily_unavailable", scope: "local", reason: lastFailureReason },
      meta: null,
    };
  }
  return buildAgyLockNotFound(await hasRunningNonShellDescendant(probe, descendants));
}

function hasValidSeedPid(target: SessionLocateTarget): boolean {
  const hasRoot = target.rootPid !== null && Number.isSafeInteger(target.rootPid) && target.rootPid > 0;
  const hasFg = target.foregroundPid !== null && Number.isSafeInteger(target.foregroundPid) && target.foregroundPid > 0;
  return hasRoot || hasFg;
}

async function runLocateWithMeta(params: {
  readonly target: SessionLocateTarget;
  readonly options: SessionLocatorOptions;
  readonly probe: LocalProcessProbe;
  readonly claudeHomeDir: string;
}): Promise<SessionLocateWithMetaResult> {
  const { target, options, probe, claudeHomeDir } = params;
  if (target.provider !== "claude_code" && target.provider !== "agy") {
    return { result: { kind: "unsupported" }, meta: null };
  }
  if (target.machineCode !== LOCAL_MACHINE_CODE) {
    const result = await locateRemoteSession({
      target,
      herdrClient: options.herdrClient,
      remoteQueue: options.remoteQueue,
      timeoutSeconds: options.remoteExecTimeoutSeconds,
    });
    return { result, meta: null };
  }
  if (!hasValidSeedPid(target)) {
    return { result: { kind: "empty", reason: "missing_pid" }, meta: null };
  }
  let allProcs: readonly ProcessNodeInfo[];
  try {
    allProcs = await probe.listProcesses({
      rootPid: target.rootPid,
      foregroundPid: target.foregroundPid,
    });
  } catch (err: unknown) {
    if (!isProcessCommandFailure(err)) throw err;
    return {
      result: {
        kind: "temporarily_unavailable",
        scope: "local",
        reason: describeLocateFailure("list_processes", err),
      },
      meta: null,
    };
  }
  const descendants = collectDescendantProcessNodes(
    allProcs,
    target.rootPid,
    target.foregroundPid,
  );
  if (descendants.length === 0) {
    return { result: { kind: "empty", reason: "missing_pid" }, meta: null };
  }
  return target.provider === "claude_code"
    ? locateClaudeLocalWithMeta(probe, descendants, claudeHomeDir, target.cwd)
    : locateAgyLocalWithMeta(probe, descendants);
}

export interface SessionLocatorOptions {
  readonly herdrClient: HerdrClientPort;
  readonly remoteQueue: PerMachineSerialQueue;
  readonly remoteExecTimeoutSeconds: number;
  readonly claudeHomeDir?: string;
  readonly localProbe?: LocalProcessProbe;
}

export function createSessionLocator(
  options: SessionLocatorOptions,
): SessionLocatorPort {
  const probe = options.localProbe ?? createLocalProcessProbe();
  const claudeHomeDir = options.claudeHomeDir ?? join(homedir(), ".claude");
  const locateWithMeta = (target: SessionLocateTarget): Promise<SessionLocateWithMetaResult> =>
    runLocateWithMeta({ target, options, probe, claudeHomeDir });

  return {
    async locate(target: SessionLocateTarget): Promise<SessionLocateResult> {
      const { result } = await locateWithMeta(target);
      if (target.machineCode !== LOCAL_MACHINE_CODE) return result;
      if (result.kind === "empty") return { kind: "empty" };
      if (result.kind === "located") return { kind: "located", session: result.session };
      return result;
    },
    locateWithMeta,
    recheckCached(
      target: SessionLocateTarget,
      meta: LocatedSessionMeta,
      cachedSession: LocatedSession,
      checkOptions: CachedSessionRecheckOptions,
    ): Promise<CachedSessionRecheckResult> {
      if (target.machineCode !== LOCAL_MACHINE_CODE || meta.provider !== target.provider) {
        return Promise.resolve({ kind: "invalidated" });
      }
      return meta.provider === "claude_code"
        ? recheckClaudeCached({ probe, claudeHomeDir, meta, cachedSession, options: checkOptions })
        : recheckAgyCached({ probe, meta, cachedSession, options: checkOptions });
    },
  };
}
