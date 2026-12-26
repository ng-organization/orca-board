import { LOCAL_MACHINE_CODE, parseJson, type AgentId, type MachineCode } from "@orca-board/contract";
import { z } from "zod";
import {
  advanceTurnStarterCursor,
  createEmptyTurnStarterCursor,
  observationFromTurnStarterCursor,
  type ClaudeTurnStarterCursor,
  type ClaudeTurnStarterObservation,
} from "../adapters/claude-turn-starter.ts";
import type { LocatedSession, SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import {
  readRemoteFileTails, type TailBatchAnswer, type TailBatchRequest,
} from "../adapters/remote-file-tail-batch.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { maxIso, type ConversationTimes } from "./board-activity-tracker.ts";
import { ConversationFileCache, type CachedFileActivity, type FileToAsk } from "./conversation-file-cache.ts";
import { ConversationSessionFinder, type ConversationActivityTarget } from "./conversation-session-finder.ts";

const TAIL_PROBE_BYTES = 16_384;
/** Asked for only when the short tail holds no timed record, as when the last one is very long. */
const LONG_TAIL_PROBE_BYTES = 65_536;
const STARTER_SCAN_CHUNK_BYTES = 262_144;
const MAX_STARTER_LINE_BYTES = 8_388_608;
const MAX_INITIAL_STARTER_SCAN_BYTES = 2_097_152;
const MAX_STARTER_SCAN_BYTES_PER_ROUND = 4_194_304;
const MAX_REMOTE_STARTER_TAIL_BYTES = 262_144;
const REMOTE_BATCH_TAIL_BUDGET_BYTES = 1_048_576;
const FUTURE_CLOCK_TOLERANCE_MS = 5_000;
const DEFAULT_REMOTE_EXEC_TIMEOUT_SECONDS = 15;

const TailTimestampRecordSchema = z.object({
  created_at: z.unknown().optional(),
  timestamp: z.unknown().optional(),
});

export interface BoardConversationActivityProbeOptions {
  readonly store: StoragePort;
  readonly herdrClient: HerdrClientPort;
  readonly logger: ServerLogger;
  readonly sessionLocator?: SessionLocatorPort | undefined;
  readonly localFileReader?: FileSliceReaderPort | undefined;
  readonly remoteQueue?: PerMachineSerialQueue | undefined;
  readonly remoteExecTimeoutSeconds?: number | undefined;
}

/**
 * `failed` and `pending` mean "try again": they never say the agent has been quiet. `pending`
 * is a file that answered but whose tail is still to come, so it is not on the way to unreadable.
 */
export interface ConversationActivityReading extends ConversationTimes {
  readonly kind: "read" | "failed" | "pending";
  readonly turnStarter?: ClaudeTurnStarterObservation | null;
}

export interface RemoteActivityItem {
  readonly target: ConversationActivityTarget;
  readonly session: LocatedSession;
}

type FileReading =
  | {
      readonly kind: "read";
      readonly lastRecordIso: string | null;
      readonly mtimeMs: number;
      readonly lastTurnStarter: ClaudeTurnStarterObservation | null;
    }
  | { readonly kind: "missing" | "failed" | "pending" };

function clampValidTimestampToIso(rawMs: number, nowMs: number): string | null {
  if (!Number.isFinite(rawMs) || rawMs <= 0 || rawMs > nowMs + FUTURE_CLOCK_TOLERANCE_MS) return null;
  return new Date(Math.min(rawMs, nowMs)).toISOString();
}

function parseIsoTimestampClamped(raw: unknown, nowMs: number): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  return clampValidTimestampToIso(Date.parse(raw), nowMs);
}

function tryParseTailTimestampRecord(trimmed: string): z.infer<typeof TailTimestampRecordSchema> | null {
  try {
    return parseJson(trimmed, TailTimestampRecordSchema);
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

/** Records passed over because their time is still to come are added to `skippedMs`. */
export function extractLastRecordTimestampFromTail(tailText: string, nowMs: number, skippedMs: number[] = []): string | null {
  const lines = tailText.split("\n");
  for (let idx = lines.length - 1; idx >= 0; idx -= 1) {
    const trimmed = (lines[idx] ?? "").trim();
    if (!trimmed.startsWith("{")) continue;
    const parsed = tryParseTailTimestampRecord(trimmed);
    if (parsed === null) continue;
    const raw = parsed.created_at ?? parsed.timestamp;
    const iso = parseIsoTimestampClamped(raw, nowMs);
    if (iso !== null) return iso;
    if (typeof raw === "string" && Date.parse(raw) > nowMs) skippedMs.push(Date.parse(raw));
  }
  return null;
}

/**
 * What a file says now. A clock ahead of ours writes records we first pass over; their time
 * comes without the file changing, so they are judged again each round, without reading it again.
 */
function readingOf(file: CachedFileActivity, nowMs: number): FileReading {
  const dueIsos = file.skippedRecordMs.map((ms) => clampValidTimestampToIso(ms, nowMs));
  return {
    kind: "read",
    lastRecordIso: dueIsos.find((iso) => iso !== null) ?? file.lastRecordIso,
    mtimeMs: file.mtimeMs,
    lastTurnStarter: file.lastTurnStarter,
  };
}

function updateTurnStarterCursorFromTail(params: {
  readonly sessionProvider: LocatedSession["provider"] | null;
  readonly tail: Buffer;
  readonly inode: string;
  readonly sizeBytes: number;
  readonly offsetBytes: number;
  readonly prev: CachedFileActivity | undefined;
}): { readonly cursor: ClaudeTurnStarterCursor | null; readonly gapBytes: number } {
  if (params.sessionProvider !== "claude_code") return { cursor: null, gapBytes: 0 };
  const prevCursor = params.prev?.starterCursor ?? null;
  if (
    prevCursor !== null &&
    prevCursor.inode === params.inode &&
    params.sizeBytes >= prevCursor.scannedOffset
  ) {
    if (params.offsetBytes <= prevCursor.scannedOffset) {
      const startInTail = prevCursor.scannedOffset - params.offsetBytes;
      return {
        cursor: advanceTurnStarterCursor(prevCursor, params.tail.subarray(startInTail), prevCursor.scannedOffset),
        gapBytes: 0,
      };
    }
    return {
      cursor: advanceTurnStarterCursor(
        createEmptyTurnStarterCursor(params.inode, params.offsetBytes, params.offsetBytes > 0),
        params.tail,
        params.offsetBytes,
      ),
      gapBytes: params.sizeBytes - prevCursor.scannedOffset,
    };
  }
  const fresh = createEmptyTurnStarterCursor(params.inode, params.offsetBytes, params.offsetBytes > 0);
  return {
    cursor: advanceTurnStarterCursor(fresh, params.tail, params.offsetBytes),
    gapBytes: params.offsetBytes,
  };
}

function initialStarterCursor(inode: string, sizeBytes: number): ClaudeTurnStarterCursor {
  if (sizeBytes <= MAX_INITIAL_STARTER_SCAN_BYTES) {
    return createEmptyTurnStarterCursor(inode, 0, false);
  }
  return createEmptyTurnStarterCursor(inode, sizeBytes - MAX_INITIAL_STARTER_SCAN_BYTES, true);
}

function fileKeyOf(machineCode: MachineCode, filePath: string): string {
  return `${machineCode}\0${filePath}`;
}

function sessionFilesOf(session: LocatedSession): readonly string[] {
  return session.fullFilePath === null ? [session.filePath] : [session.filePath, session.fullFilePath];
}

function nextRemoteStarterTailBytes(params: {
  readonly provider: LocatedSession["provider"] | null;
  readonly known: CachedFileActivity | undefined;
  readonly inode: string;
  readonly sizeBytes: number;
  readonly tailBytes: number;
  readonly updated: { readonly cursor: ClaudeTurnStarterCursor | null; readonly gapBytes: number };
}): number | null {
  if (params.provider !== "claude_code" || params.updated.gapBytes <= 0) return null;
  if (params.tailBytes >= MAX_REMOTE_STARTER_TAIL_BYTES || params.sizeBytes <= params.tailBytes) return null;
  const sameInodeGap = params.known?.starterCursor?.inode === params.inode;
  const initialNoStarterGap = params.updated.cursor?.lastStarter === null;
  if (!sameInodeGap && !initialNoStarterGap) return null;
  const desired = sameInodeGap ? params.updated.gapBytes + 1024 : params.tailBytes * 2;
  const next = Math.min(MAX_REMOTE_STARTER_TAIL_BYTES, Math.max(LONG_TAIL_PROBE_BYTES, desired));
  return next > params.tailBytes ? next : null;
}

/** Names the failure without the message, which may carry a full file path. */
export function describeReadFailure(err: unknown): string {
  if (!(err instanceof Error)) return "unknown";
  return "code" in err && typeof err.code === "string" ? err.code : err.name;
}

export class BoardConversationActivityProbe {
  readonly sessions: ConversationSessionFinder;
  private readonly herdrClient: HerdrClientPort;
  private readonly logger: ServerLogger;
  private readonly localFileReader: FileSliceReaderPort;
  private readonly remoteQueue: PerMachineSerialQueue;
  private readonly remoteExecTimeoutSeconds: number;
  private readonly fileCache = new ConversationFileCache();
  /** The session each agent's last timed record came from, since this start. */
  private readonly recordSessions = new Map<AgentId, LocatedSession["sessionId"]>();

  constructor(options: BoardConversationActivityProbeOptions) {
    this.sessions = new ConversationSessionFinder(options.store, options.sessionLocator);
    this.herdrClient = options.herdrClient;
    this.logger = options.logger;
    this.localFileReader = options.localFileReader ?? createLocalFileSliceReader();
    this.remoteQueue = options.remoteQueue ?? new PerMachineSerialQueue();
    this.remoteExecTimeoutSeconds = options.remoteExecTimeoutSeconds ?? DEFAULT_REMOTE_EXEC_TIMEOUT_SECONDS;
  }

  delete(agentId: AgentId): void {
    this.sessions.delete(agentId);
    this.fileCache.keepOnly(agentId, new Set());
    this.recordSessions.delete(agentId);
  }

  clear(): void {
    this.sessions.clear();
    this.fileCache.clear();
    this.recordSessions.clear();
  }

  /** What the store alone says, when the files cannot be read; nothing once a record has been read. */
  readStored(target: ConversationActivityTarget, nowMs: number): ConversationActivityReading {
    const stored = this.recordSessions.has(target.agentId) ? undefined : this.sessions.currentStored(target.agentId);
    return { kind: "read", lastActivityAt: null, storedAt: parseIsoTimestampClamped(stored?.lastActivityAt, nowMs) ?? undefined };
  }

  /**
   * The only place that decides when a conversation last moved. Records decide alone; a
   * modification time, or the time in the store, counts only when all files were read and
   * no timed record of this session has turned up since the board started.
   */
  private judge(
    agentId: AgentId, session: LocatedSession, files: readonly FileReading[], nowMs: number,
  ): ConversationActivityReading {
    const kind = (["failed", "pending"] as const).find((bad) => files.some((file) => file.kind === bad)) ?? "read";
    const read = files.filter((file) => file.kind === "read");
    const lastRecordIso = maxIso(read.map((file) => file.lastRecordIso));
    const turnStarter = session.provider === "claude_code"
      ? (read.find((file) => file.lastTurnStarter !== null)?.lastTurnStarter ?? null)
      : undefined;
    const starterField = turnStarter !== undefined ? { turnStarter } : {};
    if (lastRecordIso !== null) {
      this.recordSessions.set(agentId, session.sessionId);
      return { kind, lastActivityAt: lastRecordIso, storedAt: null, ...starterField };
    }
    if (kind !== "read" || this.recordSessions.get(agentId) === session.sessionId) {
      return { kind, lastActivityAt: null, ...starterField };
    }
    return {
      kind,
      lastActivityAt: maxIso(read.map((file) => clampValidTimestampToIso(file.mtimeMs, nowMs))),
      storedAt: this.storedActivityOf(agentId, session, nowMs) ?? undefined,
      ...starterField,
    };
  }

  private storedActivityOf(agentId: AgentId, session: LocatedSession, nowMs: number): string | null {
    if (this.recordSessions.has(agentId)) return null;
    const stored = this.sessions.currentStored(agentId);
    return stored?.sessionId === session.sessionId ? parseIsoTimestampClamped(stored.lastActivityAt, nowMs) : null;
  }

  private advanceRangeStep(
    cursor: ClaudeTurnStarterCursor,
    range: { readonly inode: string; readonly sizeBytes: number; readonly offsetBytes: number; readonly bytes: Buffer },
    chunkBytes: number,
  ):
    | { readonly action: "grow"; readonly chunkBytes: number }
    | { readonly action: "stop" }
    | { readonly action: "advance"; readonly cursor: ClaudeTurnStarterCursor; readonly bytes: number; readonly eof: boolean } {
    const reachesEof = range.offsetBytes + range.bytes.length >= range.sizeBytes;
    const isOversizedSingleLine = range.bytes.indexOf(0x0a, 0) === -1 && !reachesEof && !cursor.skipUntilNewline;
    if (isOversizedSingleLine && chunkBytes < MAX_STARTER_LINE_BYTES) {
      return { action: "grow", chunkBytes: Math.min(MAX_STARTER_LINE_BYTES, chunkBytes * 2) };
    }
    if (isOversizedSingleLine) {
      return {
        action: "advance",
        cursor: { ...cursor, scannedOffset: range.offsetBytes + range.bytes.length, skipUntilNewline: true },
        bytes: range.bytes.length,
        eof: false,
      };
    }
    const next = advanceTurnStarterCursor(cursor, range.bytes, range.offsetBytes);
    if (next.scannedOffset === cursor.scannedOffset && next.skipUntilNewline === cursor.skipUntilNewline) {
      return { action: "stop" };
    }
    return {
      action: "advance",
      cursor: next,
      bytes: Math.max(0, next.scannedOffset - cursor.scannedOffset),
      eof: reachesEof,
    };
  }

  private resolveInitialCursor(
    prevCursor: ClaudeTurnStarterCursor | null,
    inode: string,
    sizeBytes: number,
  ): ClaudeTurnStarterCursor {
    return prevCursor !== null && prevCursor.inode === inode && sizeBytes >= prevCursor.scannedOffset
      ? prevCursor
      : initialStarterCursor(inode, sizeBytes);
  }

  private async readAndStepLocalRange(
    filePath: string,
    cursor: ClaudeTurnStarterCursor,
    chunkBytes: number,
  ): Promise<
    | { readonly action: "missing" }
    | { readonly action: "reset"; readonly inode: string; readonly sizeBytes: number }
    | { readonly action: "stop"; readonly inode: string; readonly sizeBytes: number }
    | { readonly action: "grow"; readonly inode: string; readonly sizeBytes: number; readonly chunkBytes: number }
    | { readonly action: "advance"; readonly inode: string; readonly sizeBytes: number; readonly cursor: ClaudeTurnStarterCursor; readonly bytes: number; readonly eof: boolean }
  > {
    const range = await this.localFileReader.readRange(filePath, cursor.scannedOffset, chunkBytes);
    if (!range.exists) return { action: "missing" };
    if (range.inode !== cursor.inode || range.sizeBytes < cursor.scannedOffset) {
      return { action: "reset", inode: range.inode, sizeBytes: range.sizeBytes };
    }
    if (range.bytes.length === 0) return { action: "stop", inode: range.inode, sizeBytes: range.sizeBytes };
    return { ...this.advanceRangeStep(cursor, range, chunkBytes), inode: range.inode, sizeBytes: range.sizeBytes };
  }

  private async scanLocalTurnStarters(
    filePath: string,
    prevCursor: ClaudeTurnStarterCursor | null,
    inode: string,
    sizeBytes: number,
  ): Promise<{
    readonly cursor: ClaudeTurnStarterCursor | null;
    readonly inode: string;
    readonly sizeBytes: number;
    readonly scanComplete: boolean;
  } | null> {
    let cursor = this.resolveInitialCursor(prevCursor, inode, sizeBytes);
    if (cursor.scannedOffset >= sizeBytes) return { cursor, inode, sizeBytes, scanComplete: true };
    let latest = { inode, sizeBytes };
    let scannedTotal = 0;
    let chunkBytes = STARTER_SCAN_CHUNK_BYTES;
    let resetOnce = false;
    let scanComplete = false;
    while (scannedTotal < MAX_STARTER_SCAN_BYTES_PER_ROUND) {
      const step = await this.readAndStepLocalRange(filePath, cursor, chunkBytes);
      if (step.action === "missing") return null;
      latest = { inode: step.inode, sizeBytes: step.sizeBytes };
      if (step.action === "stop") { scanComplete = true; break; }
      if (step.action === "grow") { chunkBytes = step.chunkBytes; continue; }
      if (step.action === "reset") {
        if (resetOnce) break;
        resetOnce = true;
        cursor = initialStarterCursor(step.inode, step.sizeBytes);
        chunkBytes = STARTER_SCAN_CHUNK_BYTES;
        continue;
      }
      scannedTotal += step.bytes;
      cursor = step.cursor;
      chunkBytes = STARTER_SCAN_CHUNK_BYTES;
      if (step.eof) { scanComplete = true; break; }
    }
    return { cursor, ...latest, scanComplete };
  }

  private async resolveLocalStarterCursor(params: {
    readonly filePath: string;
    readonly provider: LocatedSession["provider"];
    readonly prev: CachedFileActivity | undefined;
    readonly inode: string;
    readonly sizeBytes: number;
    readonly tailBytes: Buffer;
    readonly tailOffsetBytes: number;
  }): Promise<{
    readonly cursor: ClaudeTurnStarterCursor | null;
    readonly inode: string;
    readonly sizeBytes: number;
    readonly scanComplete: boolean;
  } | null> {
    if (params.provider !== "claude_code") {
      return { cursor: null, inode: params.inode, sizeBytes: params.sizeBytes, scanComplete: true };
    }
    const prevCursor = params.prev?.starterCursor ?? null;
    const tailCoversCursor =
      prevCursor !== null &&
      prevCursor.inode === params.inode &&
      params.sizeBytes >= prevCursor.scannedOffset &&
      params.tailOffsetBytes <= prevCursor.scannedOffset;
    if (tailCoversCursor) {
      const { cursor } = updateTurnStarterCursorFromTail({
        sessionProvider: params.provider,
        tail: params.tailBytes,
        inode: params.inode,
        sizeBytes: params.sizeBytes,
        offsetBytes: params.tailOffsetBytes,
        prev: params.prev,
      });
      return { cursor, inode: params.inode, sizeBytes: params.sizeBytes, scanComplete: true };
    }
    return this.scanLocalTurnStarters(params.filePath, prevCursor, params.inode, params.sizeBytes);
  }

  private async readLocalFile(
    cacheKey: string,
    filePath: string,
    provider: LocatedSession["provider"],
    nowMs: number,
  ): Promise<FileReading> {
    const stat = await this.localFileReader.statFile(filePath);
    if (!stat.exists) {
      this.fileCache.evict(cacheKey);
      return { kind: "missing" };
    }
    const prev = this.fileCache.get(cacheKey);
    if (
      prev?.scanComplete !== false &&
      prev?.inode === stat.inode &&
      prev.sizeBytes === stat.sizeBytes &&
      prev.mtimeMs === stat.mtimeMs
    ) {
      return readingOf(prev, nowMs);
    }
    let lastRecordIso: string | null = null;
    let skippedRecordMs: number[] = [];
    let latest: {
      readonly inode: string;
      readonly sizeBytes: number;
      readonly tailBytes: Buffer;
      readonly tailOffsetBytes: number;
    } = { inode: stat.inode, sizeBytes: stat.sizeBytes, tailBytes: Buffer.alloc(0), tailOffsetBytes: 0 };
    for (const tailBytes of [TAIL_PROBE_BYTES, LONG_TAIL_PROBE_BYTES]) {
      const tail = await this.localFileReader.readTail(filePath, tailBytes);
      if (!tail.exists) {
        this.fileCache.evict(cacheKey);
        return { kind: "missing" };
      }
      latest = { inode: tail.inode, sizeBytes: tail.sizeBytes, tailBytes: tail.bytes, tailOffsetBytes: tail.offsetBytes };
      skippedRecordMs = [];
      lastRecordIso = extractLastRecordTimestampFromTail(tail.bytes.toString("utf8"), nowMs, skippedRecordMs);
      if (lastRecordIso !== null || tail.sizeBytes <= tailBytes) break;
    }
    const resolved = await this.resolveLocalStarterCursor({
      filePath,
      provider,
      prev,
      ...latest,
    });
    if (resolved === null) {
      this.fileCache.evict(cacheKey);
      return { kind: "missing" };
    }
    const lastTurnStarter = observationFromTurnStarterCursor(resolved.cursor, { scanComplete: resolved.scanComplete });
    this.fileCache.set(cacheKey, {
      inode: resolved.inode,
      sizeBytes: resolved.sizeBytes,
      mtimeMs: stat.mtimeMs,
      lastRecordIso,
      skippedRecordMs,
      lastTurnStarter,
      starterCursor: resolved.cursor,
      scanComplete: resolved.scanComplete,
    });
    return { kind: "read", lastRecordIso, mtimeMs: stat.mtimeMs, lastTurnStarter };
  }

  /** Ties the files just read to the agent and lets go of those it no longer uses. */
  private keepFiles(agentId: AgentId, keys: readonly string[]): void {
    for (const key of keys) this.fileCache.addOwner(agentId, key);
    this.fileCache.keepOnly(agentId, new Set(keys));
  }

  /** Reads one agent whose conversation file is on this machine. */
  async readLocal(target: ConversationActivityTarget, now: () => number): Promise<ConversationActivityReading> {
    const { agentId } = target;
    const logFailure = (err: unknown): void => {
      this.logger.debug("board_conversation_activity_probe_failed", { agentId, reason: describeReadFailure(err) });
    };
    try {
      const lookup = await this.sessions.lookupSession(target);
      if (lookup.kind === "failed") return { kind: "failed", lastActivityAt: null };
      if (lookup.kind === "none") {
        this.fileCache.keepOnly(agentId, new Set());
        return { kind: "read", lastActivityAt: null };
      }
      const nowMs = now();
      const files: FileReading[] = [];
      const keys: string[] = [];
      for (const filePath of sessionFilesOf(lookup.session)) {
        const cacheKey = fileKeyOf(LOCAL_MACHINE_CODE, filePath);
        keys.push(cacheKey);
        files.push(await this.readLocalFile(cacheKey, filePath, lookup.session.provider, nowMs).catch((err: unknown): FileReading => {
          logFailure(err);
          return { kind: "failed" };
        }));
      }
      this.keepFiles(agentId, keys);
      return this.judge(agentId, lookup.session, files, nowMs);
    } catch (err: unknown) {
      logFailure(err);
      return { kind: "failed", lastActivityAt: null };
    }
  }

  /** Reads every given agent of one remote machine with a single remote command. */
  async readRemoteBatch(
    machine: { readonly machineCode: MachineCode; readonly machineName: string },
    items: readonly RemoteActivityItem[],
    now: () => number,
  ): Promise<readonly ConversationActivityReading[]> {
    const pathByKey = new Map<string, string>();
    const providerByKey = new Map<string, LocatedSession["provider"]>();
    for (const { session } of items) {
      for (const filePath of sessionFilesOf(session)) {
        const key = fileKeyOf(machine.machineCode, filePath);
        pathByKey.set(key, filePath);
        if (session.provider === "claude_code" || !providerByKey.has(key)) {
          providerByKey.set(key, session.provider);
        }
      }
    }
    const asked = this.fileCache.planRound([...pathByKey.keys()], TAIL_PROBE_BYTES);
    let remainingBudget = REMOTE_BATCH_TAIL_BUDGET_BYTES;
    for (const ask of asked) remainingBudget -= ask.tailBytes;
    const expandedKeys = new Set<string>();
    const requests = asked.map((ask): TailBatchRequest => {
      const starterTail = this.fileCache.getStarterTail(ask.cacheKey);
      const canExpand =
        starterTail !== undefined &&
        starterTail > ask.tailBytes &&
        ask.known?.scanComplete === false &&
        remainingBudget >= starterTail - ask.tailBytes;
      if (canExpand) {
        remainingBudget -= starterTail - ask.tailBytes;
        expandedKeys.add(ask.cacheKey);
      }
      return {
        filePath: pathByKey.get(ask.cacheKey) ?? "",
        wantTail: true,
        tailBytes: canExpand ? starterTail : ask.tailBytes,
        known: canExpand ? null : (ask.known ?? null),
      };
    });
    const answers = await readRemoteFileTails({
      ...machine, herdrClient: this.herdrClient, queue: this.remoteQueue,
      timeoutSeconds: this.remoteExecTimeoutSeconds, maxTailBytes: TAIL_PROBE_BYTES,
      requests,
    });
    const nowMs = now();
    const files = new Map(asked.map((ask, index) => {
      const expanded = expandedKeys.has(ask.cacheKey);
      const effectiveAsk = expanded ? { ...ask, tailBytes: requests[index]?.tailBytes ?? ask.tailBytes } : ask;
      return [
        ask.cacheKey,
        this.absorbAnswer(effectiveAsk, answers[index], providerByKey.get(ask.cacheKey) ?? null, nowMs, expanded),
      ];
    }));
    return items.map(({ target, session }) => {
      const keys = sessionFilesOf(session).map((filePath) => fileKeyOf(machine.machineCode, filePath));
      this.keepFiles(target.agentId, keys);
      return this.judge(target.agentId, session, keys.map((key) => files.get(key) ?? { kind: "failed" }), nowMs);
    });
  }

  private absorbAnswer(
    ask: FileToAsk,
    answer: TailBatchAnswer | undefined,
    provider: LocatedSession["provider"] | null,
    nowMs: number,
    expandedStarter: boolean,
  ): FileReading {
    const { cacheKey, known, tailBytes } = ask;
    if (answer === undefined || answer.kind === "failed") return { kind: "failed" };
    if (answer.kind === "missing") {
      this.fileCache.evict(cacheKey);
      return { kind: "missing" };
    }
    if (answer.kind === "same") return known === undefined ? { kind: "failed" } : readingOf(known, nowMs);
    const { fingerprint, tail } = answer;
    if (tail === null) {
      this.fileCache.oweTail(cacheKey, tailBytes);
      return { kind: "pending" };
    }
    const skippedRecordMs: number[] = [];
    const lastRecordIso = extractLastRecordTimestampFromTail(tail.toString("utf8"), nowMs, skippedRecordMs);
    if (lastRecordIso === null && tailBytes < LONG_TAIL_PROBE_BYTES && fingerprint.sizeBytes > tailBytes) {
      this.fileCache.oweTail(cacheKey, LONG_TAIL_PROBE_BYTES);
      return { kind: "pending" };
    }
    const tailOffsetBytes = Math.max(0, fingerprint.sizeBytes - tail.length);
    const updated = updateTurnStarterCursorFromTail({
      sessionProvider: provider,
      tail,
      inode: fingerprint.inode,
      sizeBytes: fingerprint.sizeBytes,
      offsetBytes: tailOffsetBytes,
      prev: known,
    });
    const nextTailBytes = nextRemoteStarterTailBytes({
      provider, known, inode: fingerprint.inode, sizeBytes: fingerprint.sizeBytes, tailBytes, updated,
    });
    if (nextTailBytes !== null) {
      const sameInodePrev = known?.starterCursor?.inode === fingerprint.inode;
      const starterCursor = sameInodePrev ? (known.starterCursor ?? null) : null;
      const lastTurnStarter =
        sameInodePrev && known.lastTurnStarter !== null
          ? { ...known.lastTurnStarter, scanComplete: false }
          : null;
      this.fileCache.set(cacheKey, {
        ...fingerprint,
        lastRecordIso,
        skippedRecordMs,
        lastTurnStarter,
        starterCursor,
        scanComplete: false,
      });
      this.fileCache.oweStarterTail(cacheKey, nextTailBytes, !expandedStarter && known?.inode === fingerprint.inode);
      return { kind: "read", lastRecordIso, mtimeMs: fingerprint.mtimeMs, lastTurnStarter };
    }
    const scanComplete = provider !== "claude_code" || updated.gapBytes === 0;
    const lastTurnStarter = observationFromTurnStarterCursor(updated.cursor, { scanComplete });
    this.fileCache.set(cacheKey, {
      ...fingerprint,
      lastRecordIso,
      skippedRecordMs,
      lastTurnStarter,
      starterCursor: updated.cursor,
      scanComplete,
    });
    return { kind: "read", lastRecordIso, mtimeMs: fingerprint.mtimeMs, lastTurnStarter };
  }
}
