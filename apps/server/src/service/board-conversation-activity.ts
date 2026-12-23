import {
  LOCAL_MACHINE_CODE, parseJson, type AgentId, type AgentProvider, type MachineCode,
} from "@orca-board/contract";
import { z } from "zod";
import type {
  LocatedSession, SessionLocateTarget, SessionLocatorPort,
} from "../adapters/conversation-types.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import {
  readRemoteFileTails, type TailBatchAnswer, type TailBatchRequest,
} from "../adapters/remote-file-tail-batch.ts";
import type { StoragePort, StoredConversationSession } from "../adapters/sqlite-store.ts";
import { maxIso } from "./board-activity-tracker.ts";
import { getEffectiveCwd, type ResolvedMachineTarget } from "./board-reconciler.ts";
import { ConversationFileCache, type FileToAsk } from "./conversation-file-cache.ts";
import { SessionLocateCache } from "./session-locate-cache.ts";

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

export interface ConversationActivityTarget {
  readonly agentId: AgentId;
  readonly provider: AgentProvider;
  readonly terminal: HerdrTerminal;
  readonly machineInfo: ResolvedMachineTarget;
}

/**
 * `failed` and `pending` mean "try again": they never say the agent has been quiet. `pending`
 * is a file that answered but whose tail is still to come, so it is not on the way to unreadable.
 */
export interface ConversationActivityReading {
  readonly kind: "read" | "failed" | "pending";
  readonly lastActivityAt: string | null;
}

export type ConversationSessionLookup = (
  | { readonly kind: "found"; readonly session: LocatedSession }
  | { readonly kind: "none" }
  | { readonly kind: "failed" }
) & {
  /** The machine could not be reached or did not answer in time. */
  readonly unanswered: boolean;
};

export interface RemoteActivityItem {
  readonly target: ConversationActivityTarget;
  readonly session: LocatedSession;
}

type FileReading =
  | { readonly kind: "read"; readonly lastRecordIso: string | null; readonly mtimeMs: number }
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

export function extractLastRecordTimestampFromTail(tailText: string, nowMs: number): string | null {
  const lines = tailText.split("\n");
  for (let idx = lines.length - 1; idx >= 0; idx -= 1) {
    const trimmed = (lines[idx] ?? "").trim();
    if (!trimmed.startsWith("{")) continue;
    const parsed = tryParseTailTimestampRecord(trimmed);
    if (parsed === null) continue;
    const iso = parseIsoTimestampClamped(parsed.created_at ?? parsed.timestamp, nowMs);
    if (iso !== null) return iso;
  }
  return null;
}

function toLocatedFromStored(stored: StoredConversationSession | undefined): LocatedSession | null {
  if (stored === undefined || stored.filePath === null) return null;
  return {
    provider: stored.provider, sessionId: stored.sessionId,
    filePath: stored.filePath, fullFilePath: stored.fullFilePath, fileExists: true,
  };
}

function findCurrentStoredSession(store: StoragePort, agentId: AgentId): StoredConversationSession | undefined {
  const sessions = store.listConversationSessions(agentId);
  return sessions.find((s) => s.isCurrent) ?? sessions.at(-1);
}

function toLookup(session: LocatedSession | null, otherwise: "none" | "failed", unanswered = false): ConversationSessionLookup {
  return session === null ? { kind: otherwise, unanswered } : { kind: "found", session, unanswered };
}

function toLocateTarget({ provider, terminal, machineInfo }: ConversationActivityTarget): SessionLocateTarget {
  return {
    provider, machineCode: machineInfo.machineCode,
    hcMachineName: machineInfo.hcMachineName, machineConnected: machineInfo.machineConnected,
    rootPid: terminal.pid ?? null, foregroundPid: terminal.foreground?.pid ?? null,
    cwd: getEffectiveCwd(terminal),
  };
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
  private readonly store: StoragePort;
  private readonly herdrClient: HerdrClientPort;
  private readonly logger: ServerLogger;
  private readonly locateCache: SessionLocateCache | null;
  private readonly localFileReader: FileSliceReaderPort;
  private readonly remoteQueue: PerMachineSerialQueue;
  private readonly remoteExecTimeoutSeconds: number;
  private readonly fileCache = new ConversationFileCache();
  /** The session each agent's last timed record came from, since this start. */
  private readonly recordSessions = new Map<AgentId, LocatedSession["sessionId"]>();

  constructor(options: BoardConversationActivityProbeOptions) {
    this.store = options.store;
    this.herdrClient = options.herdrClient;
    this.logger = options.logger;
    this.locateCache = options.sessionLocator !== undefined ? new SessionLocateCache(options.sessionLocator) : null;
    this.localFileReader = options.localFileReader ?? createLocalFileSliceReader();
    this.remoteQueue = options.remoteQueue ?? new PerMachineSerialQueue();
    this.remoteExecTimeoutSeconds = options.remoteExecTimeoutSeconds ?? DEFAULT_REMOTE_EXEC_TIMEOUT_SECONDS;
  }

  delete(agentId: AgentId): void {
    this.locateCache?.delete(agentId);
    this.fileCache.keepOnly(agentId, new Set());
    this.recordSessions.delete(agentId);
  }

  clear(): void {
    this.locateCache?.clear();
    this.fileCache.clear();
    this.recordSessions.clear();
  }

  /** False when nothing can ever be read, so there is no first read to wait for. */
  canRead(target: ConversationActivityTarget): boolean {
    if (target.provider !== "agy" && target.provider !== "claude_code") return false;
    return this.locateCache !== null || this.storedSession(target) !== null;
  }

  /** The remote session a batch can read right now, without any remote call. */
  peekSession(target: ConversationActivityTarget): LocatedSession | null {
    if (this.locateCache === null) return this.storedSession(target);
    return this.locateCache.peek(target.agentId, toLocateTarget(target));
  }

  /** The session the store remembers; may be out of date, but needs no lookup. */
  storedSession(target: ConversationActivityTarget): LocatedSession | null {
    return toLocatedFromStored(findCurrentStoredSession(this.store, target.agentId));
  }

  async lookupSession(target: ConversationActivityTarget): Promise<ConversationSessionLookup> {
    const stored = this.storedSession(target);
    const { machineCode, machineConnected } = target.machineInfo;
    const isLocal = machineCode === LOCAL_MACHINE_CODE;
    if (this.locateCache === null || (!isLocal && !machineConnected)) return toLookup(stored, "none");
    const located = await this.locateCache.locate(target.agentId, toLocateTarget(target), isLocal ? "recheck" : "read");
    if (located.kind === "located") return toLookup(located.session, "none");
    if (located.kind === "temporarily_unavailable") {
      return toLookup(stored, "failed", located.reason === "remote_exec_timeout");
    }
    return located.kind === "unreachable" ? toLookup(null, "failed", true) : toLookup(null, "none");
  }

  /** What the store alone says, when the files cannot be read; nothing once a record has been read. */
  readStored(target: ConversationActivityTarget, nowMs: number): ConversationActivityReading {
    const stored = this.recordSessions.has(target.agentId) ? undefined : findCurrentStoredSession(this.store, target.agentId);
    return { kind: "read", lastActivityAt: parseIsoTimestampClamped(stored?.lastActivityAt, nowMs) };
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
      return { kind, lastActivityAt: lastRecordIso };
    }
    if (kind !== "read" || this.recordSessions.get(agentId) === session.sessionId) return { kind, lastActivityAt: null };
    return {
      kind,
      lastActivityAt: maxIso([
        ...read.map((file) => clampValidTimestampToIso(file.mtimeMs, nowMs)),
        this.storedActivityOf(agentId, session, nowMs),
      ]),
    };
  }

  private storedActivityOf(agentId: AgentId, session: LocatedSession, nowMs: number): string | null {
    if (this.recordSessions.has(agentId)) return null;
    const stored = findCurrentStoredSession(this.store, agentId);
    return stored?.sessionId === session.sessionId ? parseIsoTimestampClamped(stored.lastActivityAt, nowMs) : null;
  }

  private async readLocalFile(cacheKey: string, filePath: string, nowMs: number): Promise<FileReading> {
    const stat = await this.localFileReader.statFile(filePath);
    if (!stat.exists) {
      this.fileCache.evict(cacheKey);
      return { kind: "missing" };
    }
    const { inode, sizeBytes, mtimeMs } = stat;
    const prev = this.fileCache.get(cacheKey);
    if (prev?.inode === inode && prev.sizeBytes === sizeBytes && prev.mtimeMs === mtimeMs) return { ...prev, kind: "read" };
    let lastRecordIso: string | null = null;
    for (const tailBytes of [TAIL_PROBE_BYTES, LONG_TAIL_PROBE_BYTES]) {
      const tail = await this.localFileReader.readTail(filePath, tailBytes);
      if (!tail.exists) return { kind: "missing" };
      lastRecordIso = extractLastRecordTimestampFromTail(tail.bytes.toString("utf8"), nowMs);
      if (lastRecordIso !== null || sizeBytes <= tailBytes) break;
    }
    this.fileCache.set(cacheKey, { inode, sizeBytes, mtimeMs, lastRecordIso });
    return { kind: "read", lastRecordIso, mtimeMs };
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
      const lookup = await this.lookupSession(target);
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
        files.push(await this.readLocalFile(cacheKey, filePath, nowMs).catch((err: unknown): FileReading => {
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
    if (answer.kind === "same") return known === undefined ? { kind: "failed" } : { ...known, kind: "read" };
    const { fingerprint, tail } = answer;
    if (tail === null) {
      this.fileCache.oweTail(cacheKey, tailBytes);
      return { kind: "pending" };
    }
    const lastRecordIso = extractLastRecordTimestampFromTail(tail.toString("utf8"), nowMs);
    if (lastRecordIso === null && tailBytes < LONG_TAIL_PROBE_BYTES && fingerprint.sizeBytes > tailBytes) {
      this.fileCache.oweTail(cacheKey, LONG_TAIL_PROBE_BYTES);
      return { kind: "pending" };
    }
    this.fileCache.set(cacheKey, { ...fingerprint, lastRecordIso });
    return { kind: "read", lastRecordIso, mtimeMs: fingerprint.mtimeMs };
  }
}
