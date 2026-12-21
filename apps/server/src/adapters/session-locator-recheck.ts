import { join } from "node:path";
import {
  ConversationSessionIdSchema,
  parseJson,
  type ConversationSessionId,
} from "@orca-board/contract";
import { z } from "zod";
import type {
  CachedSessionRecheckOptions,
  CachedSessionRecheckResult,
  LocatedSession,
  LocatedSessionMeta,
} from "./conversation-types.ts";
import {
  inspectLocalProcess,
  isBareShellProcessStatus,
  type LocalProcessProbe,
} from "./process-tree.ts";

export const ClaudeSessionFileSchema = z.object({
  sessionId: z.string().min(1),
  pid: z.number().int().positive().optional(),
  cwd: z.string().optional(),
  procStart: z.union([z.number(), z.string()]).optional(),
  transcriptPath: z.string().optional(),
});

export function encodeClaudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/gu, "-");
}

export function matchesProcStart(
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

export function parseClaudeSessionJson(raw: string): z.infer<typeof ClaudeSessionFileSchema> | null {
  try {
    return parseJson(raw, ClaudeSessionFileSchema);
  } catch (err: unknown) {
    if (err instanceof Error) {
      return null;
    }
    throw err;
  }
}

export async function resolveClaudeJsonlPath(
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

export async function readAgyLockNames(
  probe: LocalProcessProbe,
  lockDir: string,
): Promise<ReadonlySet<string>> {
  const entries = await probe.listDirEntries(lockDir);
  const names = new Set<string>();
  for (const entry of entries) {
    if (entry.endsWith(".lock")) names.add(entry);
  }
  return names;
}

async function isMatchedProcessStillAgent(
  probe: LocalProcessProbe,
  matchedPid: number,
): Promise<boolean> {
  const status =
    probe.inspectLocalProcess !== undefined
      ? await probe.inspectLocalProcess(matchedPid)
      : await inspectLocalProcess(matchedPid);
  return status.alive && !isBareShellProcessStatus(status);
}

export async function recheckClaudeCached(params: {
  readonly probe: LocalProcessProbe;
  readonly claudeHomeDir: string;
  readonly meta: Extract<LocatedSessionMeta, { readonly provider: "claude_code" }>;
  readonly cachedSession: LocatedSession;
  readonly options: CachedSessionRecheckOptions;
}): Promise<CachedSessionRecheckResult> {
  const { probe, claudeHomeDir, meta, cachedSession, options } = params;
  if (options.checkPidAlive && !(await isMatchedProcessStillAgent(probe, meta.matchedPid))) {
    return { kind: "invalidated" };
  }
  const raw = await probe.readFileText(meta.sessionFilePath);
  if (raw === null) return { kind: "invalidated" };
  const parsed = parseClaudeSessionJson(raw);
  if (parsed === null || !matchesProcStart(parsed.procStart, meta.startTimeTicks)) {
    return { kind: "invalidated" };
  }
  const sidParsed = ConversationSessionIdSchema.safeParse(parsed.sessionId);
  if (!sidParsed.success) return { kind: "invalidated" };
  if (sidParsed.data === cachedSession.sessionId) {
    if (!cachedSession.fileExists && (await probe.fileExists(cachedSession.filePath))) {
      return {
        kind: "located",
        session: { ...cachedSession, fileExists: true },
        meta,
      };
    }
    return { kind: "unchanged" };
  }
  const nextCwd = parsed.cwd ?? meta.fallbackCwd;
  const resolved = await resolveClaudeJsonlPath(
    probe,
    claudeHomeDir,
    sidParsed.data,
    nextCwd,
    parsed.transcriptPath,
  );
  return {
    kind: "located",
    session: {
      provider: "claude_code",
      sessionId: sidParsed.data,
      filePath: resolved.filePath,
      fullFilePath: null,
      fileExists: resolved.fileExists,
    },
    meta: { ...meta, fallbackCwd: nextCwd },
  };
}

export async function recheckAgyCached(params: {
  readonly probe: LocalProcessProbe;
  readonly meta: Extract<LocatedSessionMeta, { readonly provider: "agy" }>;
  readonly cachedSession: LocatedSession;
  readonly options: CachedSessionRecheckOptions;
}): Promise<CachedSessionRecheckResult> {
  const { probe, meta, cachedSession, options } = params;
  if (options.checkPidAlive && !(await isMatchedProcessStillAgent(probe, meta.matchedPid))) {
    return { kind: "invalidated" };
  }
  if (!(await probe.fileExists(meta.lockPath))) {
    return { kind: "invalidated" };
  }
  if (options.checkNewLocks) {
    const currentLocks = await readAgyLockNames(probe, meta.lockDir);
    for (const lockName of currentLocks) {
      if (!meta.knownLockNames.has(lockName)) {
        return { kind: "invalidated" };
      }
    }
  }
  if (!cachedSession.fileExists && (await probe.fileExists(cachedSession.filePath))) {
    return {
      kind: "located",
      session: { ...cachedSession, fileExists: true },
      meta,
    };
  }
  return { kind: "unchanged" };
}
