import { join } from "node:path";
import {
  ConversationSessionIdSchema,
  parseJson,
  type ConversationSessionId,
  type SessionLocateMissReason,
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

const ClaudeSessionFileSchema = z.object({
  sessionId: z.string().min(1),
  pid: z.number().int().positive().optional(),
  cwd: z.string().optional(),
  procStart: z.union([z.number(), z.string()]).optional(),
  transcriptPath: z.string().optional(),
});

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

export interface ClaudeLocateMissTracker {
  sawCorrupt: boolean;
  sawProcStartMismatch: boolean;
  sawCustomConfigDir: boolean;
}

export type ClaudeSessionCandidateEval =
  | {
      readonly kind: "valid";
      readonly sessionId: ConversationSessionId;
      readonly cwd: string | undefined;
      readonly transcriptPath: string | undefined;
    }
  | { readonly kind: "corrupt" }
  | { readonly kind: "proc_start_mismatch" };

export function evaluateClaudeSessionText(
  raw: string,
  pid: number,
  startTimeTicks: number | null,
): ClaudeSessionCandidateEval {
  const parsed = parseClaudeSessionJson(raw);
  if (parsed === null) return { kind: "corrupt" };
  const sidParsed = ConversationSessionIdSchema.safeParse(parsed.sessionId);
  if (!sidParsed.success) return { kind: "corrupt" };
  if ((parsed.pid !== undefined && parsed.pid !== pid) || !matchesProcStart(parsed.procStart, startTimeTicks)) {
    return { kind: "proc_start_mismatch" };
  }
  return { kind: "valid", sessionId: sidParsed.data, cwd: parsed.cwd, transcriptPath: parsed.transcriptPath };
}

export function resolveClaudeEmptyReason(
  tracker: Readonly<ClaudeLocateMissTracker>,
): SessionLocateMissReason | undefined {
  if (tracker.sawCorrupt) return "registration_corrupt";
  if (tracker.sawProcStartMismatch) return "proc_start_mismatch";
  if (tracker.sawCustomConfigDir) return "registration_in_other_dir";
  return undefined;
}

export function buildClaudeCandidateDirs(
  primaryDir: string | null | undefined,
  defaultClaudeHomeDir: string,
): readonly string[] {
  const trimmed = primaryDir?.trim() ?? "";
  if (trimmed.length === 0 || trimmed === defaultClaudeHomeDir) {
    return [defaultClaudeHomeDir];
  }
  return [trimmed, defaultClaudeHomeDir];
}

export async function resolveClaudeJsonlPath(
  probe: LocalProcessProbe,
  claudeHomeDir: string,
  sessionId: ConversationSessionId,
  cwd: string,
  explicitPath: string | undefined,
  matchedConfigDir?: string,
): Promise<{ readonly filePath: string; readonly fileExists: boolean }> {
  if (explicitPath !== undefined && explicitPath.length > 0) {
    return { filePath: explicitPath, fileExists: await probe.fileExists(explicitPath) };
  }
  const encoded = encodeClaudeProjectDirName(cwd);
  const candidateRoots = buildClaudeCandidateDirs(matchedConfigDir, claudeHomeDir);
  for (const rootDir of candidateRoots) {
    const direct = join(rootDir, "projects", encoded, `${sessionId}.jsonl`);
    if (await probe.fileExists(direct)) {
      return { filePath: direct, fileExists: true };
    }
    const projectDirs = await probe.listDirEntries(join(rootDir, "projects"));
    for (const dirName of projectDirs) {
      const candidate = join(rootDir, "projects", dirName, `${sessionId}.jsonl`);
      if (await probe.fileExists(candidate)) {
        return { filePath: candidate, fileExists: true };
      }
    }
  }
  const defaultRoot = candidateRoots[0] ?? claudeHomeDir;
  return {
    filePath: join(defaultRoot, "projects", encoded, `${sessionId}.jsonl`),
    fileExists: false,
  };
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

async function recheckSameClaudeSession(params: {
  readonly probe: LocalProcessProbe;
  readonly claudeHomeDir: string;
  readonly meta: Extract<LocatedSessionMeta, { readonly provider: "claude_code" }>;
  readonly cachedSession: LocatedSession;
  readonly parsed: z.infer<typeof ClaudeSessionFileSchema>;
  readonly sessionId: ConversationSessionId;
}): Promise<CachedSessionRecheckResult> {
  const { probe, claudeHomeDir, meta, cachedSession, parsed, sessionId } = params;
  if (cachedSession.fileExists) return { kind: "unchanged" };
  if (await probe.fileExists(cachedSession.filePath)) {
    return { kind: "located", session: { ...cachedSession, fileExists: true }, meta };
  }
  if (meta.configDir === undefined || meta.configDir === claudeHomeDir) {
    return { kind: "unchanged" };
  }
  const resolved = await resolveClaudeJsonlPath(
    probe, claudeHomeDir, sessionId, parsed.cwd ?? meta.fallbackCwd, parsed.transcriptPath, meta.configDir,
  );
  if (!resolved.fileExists) return { kind: "unchanged" };
  return {
    kind: "located",
    session: { ...cachedSession, filePath: resolved.filePath, fileExists: true },
    meta,
  };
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
    return recheckSameClaudeSession({
      probe, claudeHomeDir, meta, cachedSession, parsed, sessionId: sidParsed.data,
    });
  }
  const nextCwd = parsed.cwd ?? meta.fallbackCwd;
  const resolved = await resolveClaudeJsonlPath(
    probe, claudeHomeDir, sidParsed.data, nextCwd, parsed.transcriptPath, meta.configDir,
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
