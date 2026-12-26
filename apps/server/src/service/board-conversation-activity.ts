import { LOCAL_MACHINE_CODE, parseJson, type AgentId, type MachineCode } from "@orca-board/contract";
import { z } from "zod";
import { readLocalClaudeTurnStarterFromTail, type TurnStarter } from "../adapters/claude-turn-starter.ts";
import type { LocatedSession, SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import {
  createLocalFileSliceReader, type FileRangeResult, type FileSliceReaderPort,
} from "../adapters/local-file-slice-reader.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import {
  readRemoteFileTails, type FileFingerprint, type TailBatchAnswer, type TailBatchRequest,
} from "../adapters/remote-file-tail-batch.ts";
import { readRemoteTurnStarters, type RemoteTurnStarterAnswer } from "../adapters/remote-turn-starter-batch.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { maxIso, type ConversationTimes } from "./board-activity-tracker.ts";
import { ConversationFileCache, type CachedFileActivity, type FileToAsk } from "./conversation-file-cache.ts";
import { ConversationSessionFinder, type ConversationActivityTarget } from "./conversation-session-finder.ts";

const TAIL_PROBE_BYTES = 16_384;
/** Asked for only when the short tail holds no timed record, as when the last one is very long. */
const LONG_TAIL_PROBE_BYTES = 65_536;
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
  readonly turnStarter?: TurnStarter;
}

export interface RemoteActivityItem {
  readonly target: ConversationActivityTarget;
  readonly session: LocatedSession;
}

interface CachedLocalTurnStarter {
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly starter: TurnStarter;
}

interface CachedRemoteTurnStarter extends FileFingerprint {
  readonly starter: TurnStarter;
}

type FileReading =
  | {
      readonly kind: "read";
      readonly lastRecordIso: string | null;
      readonly mtimeMs: number;
      readonly turnStarter?: TurnStarter;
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
type ReadFileReading = Extract<FileReading, { readonly kind: "read" }>;

function readingOf(file: CachedFileActivity, nowMs: number): ReadFileReading {
  const dueIsos = file.skippedRecordMs.map((ms) => clampValidTimestampToIso(ms, nowMs));
  return { kind: "read", lastRecordIso: dueIsos.find((iso) => iso !== null) ?? file.lastRecordIso, mtimeMs: file.mtimeMs };
}

function fileKeyOf(machineCode: MachineCode, filePath: string): string {
  return `${machineCode}\0${filePath}`;
}

function sessionFilesOf(session: LocatedSession): readonly string[] {
  return session.fullFilePath === null ? [session.filePath] : [session.filePath, session.fullFilePath];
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
  private readonly localTurnStarters = new Map<string, CachedLocalTurnStarter>();
  private readonly localKeysByAgent = new Map<AgentId, Set<string>>();
  private readonly remoteTurnStarters = new Map<string, CachedRemoteTurnStarter>();
  private readonly remoteStarterKeysByAgent = new Map<AgentId, Set<string>>();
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
    const localKeys = this.localKeysByAgent.get(agentId);
    if (localKeys !== undefined) {
      for (const key of localKeys) this.localTurnStarters.delete(key);
      this.localKeysByAgent.delete(agentId);
    }
    const remoteKeys = this.remoteStarterKeysByAgent.get(agentId);
    if (remoteKeys !== undefined) {
      for (const key of remoteKeys) this.remoteTurnStarters.delete(key);
      this.remoteStarterKeysByAgent.delete(agentId);
    }
    this.recordSessions.delete(agentId);
  }

  clear(): void {
    this.sessions.clear();
    this.fileCache.clear();
    this.localTurnStarters.clear();
    this.localKeysByAgent.clear();
    this.remoteTurnStarters.clear();
    this.remoteStarterKeysByAgent.clear();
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
    if (lastRecordIso !== null) {
      this.recordSessions.set(agentId, session.sessionId);
      return { kind, lastActivityAt: lastRecordIso, storedAt: null };
    }
    if (kind !== "read" || this.recordSessions.get(agentId) === session.sessionId) return { kind, lastActivityAt: null };
    return {
      kind,
      lastActivityAt: maxIso(read.map((file) => clampValidTimestampToIso(file.mtimeMs, nowMs))),
      storedAt: this.storedActivityOf(agentId, session, nowMs) ?? undefined,
    };
  }

  private storedActivityOf(agentId: AgentId, session: LocatedSession, nowMs: number): string | null {
    if (this.recordSessions.has(agentId)) return null;
    const stored = this.sessions.currentStored(agentId);
    return stored?.sessionId === session.sessionId ? parseIsoTimestampClamped(stored.lastActivityAt, nowMs) : null;
  }

  private readCachedLocalFile(
    cacheKey: string,
    stat: { readonly inode: string; readonly sizeBytes: number; readonly mtimeMs: number },
    nowMs: number,
    detectStarter: boolean,
  ): FileReading | null {
    const prev = this.fileCache.get(cacheKey);
    if (prev?.inode !== stat.inode || prev.sizeBytes !== stat.sizeBytes || prev.mtimeMs !== stat.mtimeMs) {
      return null;
    }
    if (!detectStarter) return readingOf(prev, nowMs);
    const prevStarter = this.localTurnStarters.get(cacheKey);
    if (prevStarter?.sizeBytes !== stat.sizeBytes || prevStarter.mtimeMs !== stat.mtimeMs) {
      return null;
    }
    return { ...readingOf(prev, nowMs), turnStarter: prevStarter.starter };
  }

  private async readLocalFile(
    cacheKey: string,
    filePath: string,
    nowMs: number,
    detectStarter = false,
  ): Promise<FileReading> {
    const stat = await this.localFileReader.statFile(filePath);
    if (!stat.exists) {
      this.fileCache.evict(cacheKey);
      this.localTurnStarters.delete(cacheKey);
      return { kind: "missing" };
    }
    const cached = this.readCachedLocalFile(cacheKey, stat, nowMs, detectStarter);
    if (cached !== null) return cached;
    const { inode, sizeBytes, mtimeMs } = stat;
    let lastRecordIso: string | null = null;
    let skippedRecordMs: number[] = [];
    let lastTail: FileRangeResult | null = null;
    for (const tailBytes of [TAIL_PROBE_BYTES, LONG_TAIL_PROBE_BYTES]) {
      const tail = await this.localFileReader.readTail(filePath, tailBytes);
      if (!tail.exists) {
        this.fileCache.evict(cacheKey);
        this.localTurnStarters.delete(cacheKey);
        return { kind: "missing" };
      }
      lastTail = tail;
      skippedRecordMs = [];
      lastRecordIso = extractLastRecordTimestampFromTail(tail.bytes.toString("utf8"), nowMs, skippedRecordMs);
      if (lastRecordIso !== null || sizeBytes <= tailBytes) break;
    }
    this.fileCache.set(cacheKey, { inode, sizeBytes, mtimeMs, lastRecordIso, skippedRecordMs });
    if (!detectStarter || lastTail === null) return { kind: "read", lastRecordIso, mtimeMs };
    const turnStarter = await readLocalClaudeTurnStarterFromTail(this.localFileReader, filePath, lastTail);
    if (turnStarter === null) {
      this.localTurnStarters.delete(cacheKey);
      return { kind: "read", lastRecordIso, mtimeMs };
    }
    if (lastTail.sizeBytes === sizeBytes && lastTail.inode === inode) {
      this.localTurnStarters.set(cacheKey, { sizeBytes, mtimeMs, starter: turnStarter });
    } else {
      this.localTurnStarters.delete(cacheKey);
    }
    return { kind: "read", lastRecordIso, mtimeMs, turnStarter };
  }

  /** Ties the files just read to the agent and lets go of those it no longer uses. */
  private keepFiles(agentId: AgentId, keys: readonly string[]): void {
    for (const key of keys) this.fileCache.addOwner(agentId, key);
    this.fileCache.keepOnly(agentId, new Set(keys));
  }

  private keepLocalStarterKeys(agentId: AgentId, keys: readonly string[]): void {
    const prev = this.localKeysByAgent.get(agentId);
    const keep = new Set(keys);
    if (prev !== undefined) {
      for (const key of prev) {
        if (!keep.has(key)) this.localTurnStarters.delete(key);
      }
    }
    if (keep.size === 0) this.localKeysByAgent.delete(agentId);
    else this.localKeysByAgent.set(agentId, keep);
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
        this.keepLocalStarterKeys(agentId, []);
        return { kind: "read", lastActivityAt: null };
      }
      const nowMs = now();
      const files: FileReading[] = [];
      const keys: string[] = [];
      const detectStarter = lookup.session.provider === "claude_code";
      let turnStarter: TurnStarter | undefined;
      for (const [index, filePath] of sessionFilesOf(lookup.session).entries()) {
        const cacheKey = fileKeyOf(LOCAL_MACHINE_CODE, filePath);
        keys.push(cacheKey);
        const reading = await this.readLocalFile(cacheKey, filePath, nowMs, detectStarter && index === 0)
          .catch((err: unknown): FileReading => {
            logFailure(err);
            return { kind: "failed" };
          });
        if (reading.kind === "read" && reading.turnStarter !== undefined) {
          turnStarter = reading.turnStarter;
        }
        files.push(reading);
      }
      this.keepFiles(agentId, keys);
      this.keepLocalStarterKeys(agentId, detectStarter ? keys.slice(0, 1) : []);
      const judged = this.judge(agentId, lookup.session, files, nowMs);
      return judged.kind === "read" && turnStarter !== undefined
        ? { ...judged, turnStarter }
        : judged;
    } catch (err: unknown) {
      logFailure(err);
      return { kind: "failed", lastActivityAt: null };
    }
  }

  remoteFileFingerprint(machineCode: MachineCode, session: LocatedSession): FileFingerprint | null {
    const cached = this.fileCache.get(fileKeyOf(machineCode, session.filePath));
    if (cached === undefined) return null;
    return { inode: cached.inode, sizeBytes: cached.sizeBytes, mtimeMs: cached.mtimeMs };
  }

  cachedRemoteTurnStarter(
    machineCode: MachineCode,
    session: LocatedSession,
    fingerprint: FileFingerprint,
  ): TurnStarter | null {
    const cached = this.remoteTurnStarters.get(fileKeyOf(machineCode, session.filePath));
    if (
      cached?.inode !== fingerprint.inode ||
      cached.sizeBytes !== fingerprint.sizeBytes ||
      cached.mtimeMs !== fingerprint.mtimeMs
    ) {
      return null;
    }
    return cached.starter;
  }

  setRemoteTurnStarter(
    agentId: AgentId,
    machineCode: MachineCode,
    session: LocatedSession,
    entry: CachedRemoteTurnStarter,
  ): void {
    const key = fileKeyOf(machineCode, session.filePath);
    this.remoteTurnStarters.set(key, entry);
    let keys = this.remoteStarterKeysByAgent.get(agentId);
    if (keys === undefined) {
      keys = new Set();
      this.remoteStarterKeysByAgent.set(agentId, keys);
    }
    keys.add(key);
  }

  readRemoteTurnStarters(
    machine: { readonly machineCode: MachineCode; readonly machineName: string },
    items: readonly RemoteActivityItem[],
  ): Promise<readonly RemoteTurnStarterAnswer[]> {
    return readRemoteTurnStarters({
      ...machine,
      herdrClient: this.herdrClient,
      queue: this.remoteQueue,
      timeoutSeconds: this.remoteExecTimeoutSeconds,
      requests: items.map(({ session }) => ({ filePath: session.filePath })),
    });
  }

  /** Reads every given agent of one remote machine with a single remote command. */
  async readRemoteBatch(
    machine: { readonly machineCode: MachineCode; readonly machineName: string },
    items: readonly RemoteActivityItem[],
    now: () => number,
  ): Promise<readonly ConversationActivityReading[]> {
    const pathByKey = new Map(items.flatMap(({ session }) => sessionFilesOf(session))
      .map((filePath) => [fileKeyOf(machine.machineCode, filePath), filePath]));
    const asked = this.fileCache.planRound([...pathByKey.keys()], TAIL_PROBE_BYTES);
    const answers = await readRemoteFileTails({
      ...machine, herdrClient: this.herdrClient, queue: this.remoteQueue,
      timeoutSeconds: this.remoteExecTimeoutSeconds, maxTailBytes: TAIL_PROBE_BYTES,
      requests: asked.map(({ cacheKey, known, tailBytes }): TailBatchRequest => ({
        filePath: pathByKey.get(cacheKey) ?? "", wantTail: true, tailBytes, known: known ?? null,
      })),
    });
    const nowMs = now();
    const files = new Map(asked.map((ask, index) => [ask.cacheKey, this.absorbAnswer(ask, answers[index], nowMs)]));
    return items.map(({ target, session }) => {
      const keys = sessionFilesOf(session).map((filePath) => fileKeyOf(machine.machineCode, filePath));
      this.keepFiles(target.agentId, keys);
      return this.judge(target.agentId, session, keys.map((key) => files.get(key) ?? { kind: "failed" }), nowMs);
    });
  }

  private absorbAnswer(ask: FileToAsk, answer: TailBatchAnswer | undefined, nowMs: number): FileReading {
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
    this.fileCache.set(cacheKey, { ...fingerprint, lastRecordIso, skippedRecordMs });
    return { kind: "read", lastRecordIso, mtimeMs: fingerprint.mtimeMs };
  }
}
