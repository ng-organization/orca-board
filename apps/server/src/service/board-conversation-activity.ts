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
import { ConversationFileCache, type CachedFileActivity } from "./conversation-file-cache.ts";
import { SessionLocateCache } from "./session-locate-cache.ts";

const TAIL_PROBE_BYTES = 16_384;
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

/** `failed` means "try again": it never says the agent has been quiet. */
export interface ConversationActivityReading {
  readonly kind: "read" | "failed";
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

function sessionFilesOf(session: LocatedSession): readonly { readonly filePath: string; readonly wantTail: boolean }[] {
  const primary = { filePath: session.filePath, wantTail: true };
  return session.fullFilePath === null ? [primary] : [primary, { filePath: session.fullFilePath, wantTail: false }];
}

/** Names the failure without the message, which may carry a full file path. */
export function describeReadFailure(err: unknown): string {
  if (!(err instanceof Error)) return "unknown";
  return "code" in err && typeof err.code === "string" ? err.code : err.name;
}

interface ReadSingleFileActivityParams {
  readonly agentId: AgentId;
  readonly cacheKey: string;
  readonly filePath: string;
  readonly reader: FileSliceReaderPort;
  readonly nowMs: number;
  readonly parseTail: boolean;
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
  }

  clear(): void {
    this.locateCache?.clear();
    this.fileCache.clear();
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

  /** What the store alone says, for a machine that cannot be reached. */
  readStored(target: ConversationActivityTarget, nowMs: number): ConversationActivityReading {
    const stored = findCurrentStoredSession(this.store, target.agentId);
    return { kind: "read", lastActivityAt: parseIsoTimestampClamped(stored?.lastActivityAt, nowMs) };
  }

  private storedActivityOf(agentId: AgentId, session: LocatedSession, nowMs: number): string | null {
    const stored = findCurrentStoredSession(this.store, agentId);
    return stored?.sessionId === session.sessionId ? parseIsoTimestampClamped(stored.lastActivityAt, nowMs) : null;
  }

  private async readSingleFileActivity(params: ReadSingleFileActivityParams): Promise<string | null> {
    const stat = await params.reader.statFile(params.filePath);
    if (!stat.exists) {
      this.fileCache.evict(params.cacheKey);
      return null;
    }
    let lastRecordIso: string | null = null;
    if (params.parseTail && stat.sizeBytes > 0) {
      const prev = this.fileCache.get(params.cacheKey);
      if (prev?.inode === stat.inode && prev.sizeBytes === stat.sizeBytes && prev.mtimeMs === stat.mtimeMs) {
        lastRecordIso = prev.lastRecordIso;
      } else {
        const tail = await params.reader.readTail(params.filePath, TAIL_PROBE_BYTES);
        lastRecordIso = tail.exists ? extractLastRecordTimestampFromTail(tail.bytes.toString("utf8"), params.nowMs) : null;
        this.fileCache.set(params.cacheKey, {
          inode: stat.inode, sizeBytes: stat.sizeBytes, mtimeMs: stat.mtimeMs, lastRecordIso,
        });
      }
      this.fileCache.addOwner(params.agentId, params.cacheKey);
    }
    return maxIso([lastRecordIso, clampValidTimestampToIso(stat.mtimeMs, params.nowMs)]);
  }

  private async readLocalSessionFiles(agentId: AgentId, session: LocatedSession, nowMs: number): Promise<string | null> {
    const isos: (string | null)[] = [];
    const keepKeys = new Set<string>();
    for (const { filePath, wantTail } of sessionFilesOf(session)) {
      const cacheKey = fileKeyOf(LOCAL_MACHINE_CODE, filePath);
      keepKeys.add(cacheKey);
      isos.push(await this.readSingleFileActivity({
        agentId, cacheKey, filePath, reader: this.localFileReader, nowMs, parseTail: wantTail,
      }));
    }
    this.fileCache.keepOnly(agentId, keepKeys);
    return maxIso(isos);
  }

  /** Reads one agent whose conversation file is on this machine. */
  async readLocal(target: ConversationActivityTarget, now: () => number): Promise<ConversationActivityReading> {
    try {
      const lookup = await this.lookupSession(target);
      if (lookup.kind === "failed") return { kind: "failed", lastActivityAt: null };
      if (lookup.kind === "none") {
        this.fileCache.keepOnly(target.agentId, new Set());
        return { kind: "read", lastActivityAt: null };
      }
      const filesIso = await this.readLocalSessionFiles(target.agentId, lookup.session, now());
      return { kind: "read", lastActivityAt: maxIso([filesIso, this.storedActivityOf(target.agentId, lookup.session, now())]) };
    } catch (err: unknown) {
      this.logger.debug("board_conversation_activity_probe_failed", {
        agentId: target.agentId, reason: describeReadFailure(err),
      });
      return { ...this.readStored(target, now()), kind: "failed" };
    }
  }

  /** Reads every given agent of one remote machine with a single remote command. */
  async readRemoteBatch(
    machine: { readonly machineCode: MachineCode; readonly machineName: string },
    items: readonly RemoteActivityItem[],
    now: () => number,
  ): Promise<readonly ConversationActivityReading[]> {
    const wanted = new Map<string, boolean>();
    for (const { filePath, wantTail } of items.flatMap((item) => sessionFilesOf(item.session))) {
      wanted.set(filePath, wantTail || wanted.get(filePath) === true);
    }
    const known = new Map<string, CachedFileActivity>();
    const requests = [...wanted].map(([filePath, wantTail]): TailBatchRequest => {
      const cached = this.fileCache.get(fileKeyOf(machine.machineCode, filePath));
      if (cached !== undefined) known.set(filePath, cached);
      return { filePath, wantTail, known: cached ?? null };
    });
    const answers = await readRemoteFileTails({
      ...machine, requests, herdrClient: this.herdrClient, queue: this.remoteQueue,
      timeoutSeconds: this.remoteExecTimeoutSeconds, maxTailBytes: TAIL_PROBE_BYTES,
    });
    const nowMs = now();
    const activityByPath = new Map<string, string | null | undefined>();
    requests.forEach(({ filePath }, index) => {
      const cacheKey = fileKeyOf(machine.machineCode, filePath);
      activityByPath.set(filePath, this.absorbAnswer(cacheKey, answers[index], known.get(filePath), nowMs));
    });
    return items.map(({ target, session }) => {
      const files = sessionFilesOf(session);
      const keys = files.map(({ filePath }) => fileKeyOf(machine.machineCode, filePath));
      for (const key of keys) if (this.fileCache.get(key) !== undefined) this.fileCache.addOwner(target.agentId, key);
      this.fileCache.keepOnly(target.agentId, new Set(keys));
      const isos = files.map(({ filePath }) => activityByPath.get(filePath));
      return {
        kind: isos.includes(undefined) ? "failed" : "read",
        lastActivityAt: maxIso([...isos, this.storedActivityOf(target.agentId, session, nowMs)]),
      };
    });
  }

  /** Returns the file's last activity, null when it has none, undefined when it could not be read. */
  private absorbAnswer(
    cacheKey: string, answer: TailBatchAnswer | undefined, known: CachedFileActivity | undefined, nowMs: number,
  ): string | null | undefined {
    if (answer === undefined || answer.kind === "failed") return undefined;
    if (answer.kind === "missing") {
      this.fileCache.evict(cacheKey);
      return null;
    }
    if (answer.kind === "same") {
      return maxIso([known?.lastRecordIso, clampValidTimestampToIso(known?.mtimeMs ?? Number.NaN, nowMs)]);
    }
    let lastRecordIso: string | null = null;
    if (answer.tail !== null) {
      lastRecordIso = extractLastRecordTimestampFromTail(answer.tail.toString("utf8"), nowMs);
      this.fileCache.set(cacheKey, { ...answer.fingerprint, lastRecordIso });
    }
    return maxIso([lastRecordIso, clampValidTimestampToIso(answer.fingerprint.mtimeMs, nowMs)]);
  }
}
