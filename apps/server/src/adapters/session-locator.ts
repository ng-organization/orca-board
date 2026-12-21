import { homedir } from "node:os";
import { join, posix } from "node:path";
import {
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  type ConversationSessionId,
} from "@orca-board/contract";
import type {
  CachedSessionRecheckOptions,
  CachedSessionRecheckResult,
  LocatedSession,
  LocatedSessionMeta,
  SessionLocateResult,
  SessionLocateTarget,
  SessionLocateWithMetaResult,
  SessionLocatorPort,
} from "./conversation-types.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import { isProcessCommandFailure } from "./process-subtree.ts";
import {
  collectDescendantProcessNodes,
  createLocalProcessProbe,
  type LocalProcessProbe,
  type ProcessNodeInfo,
} from "./process-tree.ts";
import type { PerMachineSerialQueue } from "./remote-file-slice-reader.ts";
import {
  encodeClaudeProjectDirName,
  matchesProcStart,
  parseClaudeSessionJson,
  readAgyLockNames,
  recheckAgyCached,
  recheckClaudeCached,
  resolveClaudeJsonlPath,
} from "./session-locator-recheck.ts";
import { locateRemoteSession } from "./session-locator-remote.ts";

export { encodeClaudeProjectDirName };

const AGY_LOCK_RE = /^(.+)\/presence\/([A-Za-z0-9._:-]+)\.lock(?:\s+\(deleted\))?$/u;

/**
 * Locates a Claude Code session strictly via `<claudeHomeDir>/sessions/<pid>.json`
 * (never reading `*.key` files) and validates `procStart` to guard against PID reuse.
 */
async function locateClaudeLocalWithMeta(
  probe: LocalProcessProbe,
  descendants: readonly ProcessNodeInfo[],
  claudeHomeDir: string,
  fallbackCwd: string,
): Promise<SessionLocateWithMetaResult> {
  const sessionsDir = join(claudeHomeDir, "sessions");
  for (const node of descendants) {
    if (!Number.isSafeInteger(node.pid) || node.pid <= 0) continue;
    const sessionFilePath = join(sessionsDir, `${String(node.pid)}.json`);
    const raw = await probe.readFileText(sessionFilePath);
    if (raw === null) continue;
    const parsed = parseClaudeSessionJson(raw);
    if (parsed === null || !matchesProcStart(parsed.procStart, node.startTimeTicks)) {
      continue;
    }
    const sidParsed = ConversationSessionIdSchema.safeParse(parsed.sessionId);
    if (!sidParsed.success) continue;
    const nextCwd = parsed.cwd ?? fallbackCwd;
    const resolved = await resolveClaudeJsonlPath(
      probe,
      claudeHomeDir,
      sidParsed.data,
      nextCwd,
      parsed.transcriptPath,
    );
    const session: LocatedSession = {
      provider: "claude_code",
      sessionId: sidParsed.data,
      filePath: resolved.filePath,
      fullFilePath: null,
      fileExists: resolved.fileExists,
    };
    return {
      result: { kind: "located", session },
      meta: {
        provider: "claude_code",
        matchedPid: node.pid,
        startTimeTicks: node.startTimeTicks,
        sessionFilePath,
        fallbackCwd: nextCwd,
      },
    };
  }
  return { result: { kind: "empty" }, meta: null };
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
  return { result: { kind: "empty" }, meta: null };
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
  if (target.rootPid === null && target.foregroundPid === null) {
    return { result: { kind: "empty" }, meta: null };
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
    return { result: { kind: "empty" }, meta: null };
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
      return (await locateWithMeta(target)).result;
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
