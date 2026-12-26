import { LOCAL_MACHINE_CODE, parseJson, type AgentId, type MachineCode } from "@orca-board/contract";
import { z } from "zod";
import {
  extractLastTurnStarterFromTail,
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

function resolveTurnStarterFromTail(params: {
  readonly sessionProvider: LocatedSession["provider"] | null;
  readonly tail: Buffer;
  readonly inode: string;
  readonly sizeBytes: number;
  readonly prev: CachedFileActivity | undefined;
}): ClaudeTurnStarterObservation | null {
  if (params.sessionProvider !== "claude_code") return null;
  const extracted = extractLastTurnStarterFromTail(params.tail, {
    inode: params.inode,
    sizeBytes: params.sizeBytes,
  });
  if (extracted !== null) return extracted;
  return params.prev?.inode === params.inode ? params.prev.lastTurnStarter : null;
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
    const { inode, sizeBytes, mtimeMs } = stat;
    const prev = this.fileCache.get(cacheKey);
    if (prev?.inode === inode && prev.sizeBytes === sizeBytes && prev.mtimeMs === mtimeMs) return readingOf(prev, nowMs);
    let lastRecordIso: string | null = null;
    let skippedRecordMs: number[] = [];
    let lastTurnStarter: ClaudeTurnStarterObservation | null = null;
    for (const tailBytes of [TAIL_PROBE_BYTES, LONG_TAIL_PROBE_BYTES]) {
      const tail = await this.localFileReader.readTail(filePath, tailBytes);
      if (!tail.exists) return { kind: "missing" };
      skippedRecordMs = [];
      lastRecordIso = extractLastRecordTimestampFromTail(tail.bytes.toString("utf8"), nowMs, skippedRecordMs);
      lastTurnStarter = resolveTurnStarterFromTail({ sessionProvider: provider, tail: tail.bytes, inode, sizeBytes, prev });
      if (lastRecordIso !== null || sizeBytes <= tailBytes) break;
    }
    this.fileCache.set(cacheKey, { inode, sizeBytes, mtimeMs, lastRecordIso, skippedRecordMs, lastTurnStarter });
    return { kind: "read", lastRecordIso, mtimeMs, lastTurnStarter };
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
    const answers = await readRemoteFileTails({
      ...machine, herdrClient: this.herdrClient, queue: this.remoteQueue,
      timeoutSeconds: this.remoteExecTimeoutSeconds, maxTailBytes: TAIL_PROBE_BYTES,
      requests: asked.map(({ cacheKey, known, tailBytes }): TailBatchRequest => ({
        filePath: pathByKey.get(cacheKey) ?? "", wantTail: true, tailBytes, known: known ?? null,
      })),
    });
    const nowMs = now();
    const files = new Map(asked.map((ask, index) => [
      ask.cacheKey,
      this.absorbAnswer(ask, answers[index], providerByKey.get(ask.cacheKey) ?? null, nowMs),
    ]));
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
    const lastTurnStarter = resolveTurnStarterFromTail({
      sessionProvider: provider,
      tail,
      inode: fingerprint.inode,
      sizeBytes: fingerprint.sizeBytes,
      prev: known,
    });
    this.fileCache.set(cacheKey, { ...fingerprint, lastRecordIso, skippedRecordMs, lastTurnStarter });
    return { kind: "read", lastRecordIso, mtimeMs: fingerprint.mtimeMs, lastTurnStarter };
  }
}
