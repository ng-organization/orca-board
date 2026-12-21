import { homedir } from "node:os";
import { join, posix } from "node:path";
import {
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  parseJson,
  type ConversationSessionId,
} from "@orca-board/contract";
import { z } from "zod";
import type {
  LocatedSession,
  SessionLocateResult,
  SessionLocateTarget,
  SessionLocatorPort,
} from "./conversation-types.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import {
  collectDescendantProcessNodes,
  createLocalProcessProbe,
  type LocalProcessProbe,
  type ProcessNodeInfo,
} from "./process-tree.ts";
import type { PerMachineSerialQueue } from "./remote-file-slice-reader.ts";
import { locateRemoteSession } from "./session-locator-remote.ts";

const ClaudeSessionFileSchema = z.object({
  sessionId: z.string().min(1),
  pid: z.number().int().positive().optional(),
  cwd: z.string().optional(),
  procStart: z.union([z.number(), z.string()]).optional(),
  transcriptPath: z.string().optional(),
});

const AGY_LOCK_RE = /^(.+)\/presence\/([A-Za-z0-9._:-]+)\.lock(?:\s+\(deleted\))?$/u;

export function encodeClaudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/gu, "-");
}

function matchesProcStart(
  fileProcStart: number | string | undefined,
  nodeStartTicks: number | null,
): boolean {
  if (fileProcStart === undefined || nodeStartTicks === null) {
    return true;
  }
  const numeric =
    typeof fileProcStart === "number"
      ? fileProcStart
      : Number.parseInt(fileProcStart, 10);
  if (!Number.isSafeInteger(numeric) || numeric > 1_000_000_000_000) {
    return true;
  }
  return numeric === nodeStartTicks;
}

async function resolveClaudeJsonlPath(
  probe: LocalProcessProbe,
  claudeHomeDir: string,
  sessionId: ConversationSessionId,
  cwd: string,
  explicitPath: string | undefined,
): Promise<{ readonly filePath: string; readonly fileExists: boolean }> {
  if (explicitPath !== undefined && explicitPath.length > 0) {
    return { filePath: explicitPath, fileExists: await probe.fileExists(explicitPath) };
  }
  const encoded = encodeClaudeProjectDirName(cwd);
  const direct = join(claudeHomeDir, "projects", encoded, `${sessionId}.jsonl`);
  if (await probe.fileExists(direct)) {
    return { filePath: direct, fileExists: true };
  }
  const projectDirs = await probe.listDirEntries(join(claudeHomeDir, "projects"));
  for (const dirName of projectDirs) {
    const candidate = join(claudeHomeDir, "projects", dirName, `${sessionId}.jsonl`);
    if (await probe.fileExists(candidate)) {
      return { filePath: candidate, fileExists: true };
    }
  }
  return { filePath: direct, fileExists: false };
}

function parseClaudeSessionJson(raw: string): z.infer<typeof ClaudeSessionFileSchema> | null {
  try {
    return parseJson(raw, ClaudeSessionFileSchema);
  } catch (err: unknown) {
    if (err instanceof Error) {
      return null;
    }
    throw err;
  }
}

/**
 * Locates a Claude Code session strictly via `<claudeHomeDir>/sessions/<pid>.json`
 * (never reading `*.key` files) and validates `procStart` to guard against PID reuse.
 */
async function locateClaudeLocal(
  probe: LocalProcessProbe,
  descendants: readonly ProcessNodeInfo[],
  claudeHomeDir: string,
  fallbackCwd: string,
): Promise<SessionLocateResult> {
  const sessionsDir = join(claudeHomeDir, "sessions");
  for (const node of descendants) {
    if (!Number.isSafeInteger(node.pid) || node.pid <= 0) continue;
    const raw = await probe.readFileText(join(sessionsDir, `${String(node.pid)}.json`));
    if (raw === null) continue;
    const parsed = parseClaudeSessionJson(raw);
    if (parsed === null || !matchesProcStart(parsed.procStart, node.startTimeTicks)) {
      continue;
    }
    const sidParsed = ConversationSessionIdSchema.safeParse(parsed.sessionId);
    if (!sidParsed.success) continue;
    const resolved = await resolveClaudeJsonlPath(
      probe,
      claudeHomeDir,
      sidParsed.data,
      parsed.cwd ?? fallbackCwd,
      parsed.transcriptPath,
    );
    const session: LocatedSession = {
      provider: "claude_code",
      sessionId: sidParsed.data,
      filePath: resolved.filePath,
      fullFilePath: null,
      fileExists: resolved.fileExists,
    };
    return { kind: "located", session };
  }
  return { kind: "empty" };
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

function isCommandExecutionFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if ("killed" in err && err.killed === true) return true;
  if ("signal" in err && typeof err.signal === "string") return true;
  return "code" in err && typeof err.code === "number" && err.code !== 0;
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
async function locateAgyLocal(
  probe: LocalProcessProbe,
  descendants: readonly ProcessNodeInfo[],
): Promise<SessionLocateResult> {
  let hadOpenFilesFailure = false;
  let lastFailureReason = "list_open_files_failed";
  for (const node of descendants) {
    let openFiles: readonly string[];
    try {
      openFiles = await probe.listOpenFiles(node.pid);
    } catch (err: unknown) {
      if (!isCommandExecutionFailure(err)) throw err;
      hadOpenFilesFailure = true;
      lastFailureReason = describeLocateFailure("list_open_files", err);
      continue;
    }
    for (const fdPath of openFiles) {
      const derived = deriveAgyPathsFromLock(fdPath);
      if (derived === null) continue;
      const fileExists = await probe.fileExists(derived.filePath);
      return {
        kind: "located",
        session: {
          provider: "agy",
          sessionId: derived.sessionId,
          filePath: derived.filePath,
          fullFilePath: derived.fullFilePath,
          fileExists,
        },
      };
    }
  }
  if (hadOpenFilesFailure) {
    return { kind: "temporarily_unavailable", scope: "local", reason: lastFailureReason };
  }
  return { kind: "empty" };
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

  return {
    async locate(target: SessionLocateTarget): Promise<SessionLocateResult> {
      if (target.provider !== "claude_code" && target.provider !== "agy") {
        return { kind: "unsupported" };
      }
      if (target.rootPid === null && target.foregroundPid === null) {
        return { kind: "empty" };
      }
      if (target.machineCode !== LOCAL_MACHINE_CODE) {
        return locateRemoteSession({
          target,
          herdrClient: options.herdrClient,
          remoteQueue: options.remoteQueue,
          timeoutSeconds: options.remoteExecTimeoutSeconds,
        });
      }
      let allProcs: readonly ProcessNodeInfo[];
      try {
        allProcs = await probe.listProcesses();
      } catch (err: unknown) {
        if (!isCommandExecutionFailure(err)) throw err;
        return {
          kind: "temporarily_unavailable",
          scope: "local",
          reason: describeLocateFailure("list_processes", err),
        };
      }
      const descendants = collectDescendantProcessNodes(
        allProcs,
        target.rootPid,
        target.foregroundPid,
      );
      if (descendants.length === 0) {
        return { kind: "empty" };
      }
      return target.provider === "claude_code"
        ? locateClaudeLocal(probe, descendants, claudeHomeDir, target.cwd)
        : locateAgyLocal(probe, descendants);
    },
  };
}
