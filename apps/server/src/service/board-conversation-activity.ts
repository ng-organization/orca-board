import {
  LOCAL_MACHINE_CODE, parseJson, type AgentId, type AgentProvider,
} from "@orca-board/contract";
import { z } from "zod";
import type {
  LocatedSession, SessionLocateTarget, SessionLocatorPort,
} from "../adapters/conversation-types.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue, createRemoteFileSliceReader } from "../adapters/remote-file-slice-reader.ts";
import type { StoragePort, StoredConversationSession } from "../adapters/sqlite-store.ts";
import { emitLiveDiff, snapshotBoardLiveFields, type BoardActivityEventState } from "./board-activity-events.ts";
import { maxIso } from "./board-activity-tracker.ts";
import type { MachineRegistry } from "./board-machine-registry.ts";
import { getEffectiveCwd, type ResolvedMachineTarget } from "./board-reconciler.ts";
import { SessionLocateCache } from "./session-locate-cache.ts";

const TAIL_PROBE_BYTES = 16_384;
const FUTURE_CLOCK_TOLERANCE_MS = 5_000;
const DEFAULT_REMOTE_EXEC_TIMEOUT_SECONDS = 15;

const TailTimestampRecordSchema = z.object({
  created_at: z.unknown().optional(),
  timestamp: z.unknown().optional(),
});

interface CachedFileActivity {
  readonly inode: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly lastRecordIso: string | null;
}

export interface BoardConversationActivityProbeOptions {
  readonly store: StoragePort;
  readonly herdrClient: HerdrClientPort;
  readonly logger: ServerLogger;
  readonly sessionLocator?: SessionLocatorPort | undefined;
  readonly localFileReader?: FileSliceReaderPort | undefined;
  readonly remoteQueue?: PerMachineSerialQueue | undefined;
  readonly remoteExecTimeoutSeconds?: number | undefined;
}

export interface ProbeConversationActivityInput {
  readonly agentId: AgentId;
  readonly provider: AgentProvider;
  readonly terminal: HerdrTerminal;
  readonly machineInfo: ResolvedMachineTarget;
  readonly nowMs: number;
}

export type ProbeConversationActivityFn = (input: ProbeConversationActivityInput) => Promise<string | null>;

function clampValidTimestampToIso(rawMs: number, nowMs: number): string | null {
  if (!Number.isFinite(rawMs) || rawMs <= 0 || rawMs > nowMs + FUTURE_CLOCK_TOLERANCE_MS) return null;
  return new Date(Math.min(rawMs, nowMs)).toISOString();
}

function parseIsoTimestampClamped(raw: unknown, nowMs: number): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const parsedMs = Date.parse(raw);
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) return null;
  if (parsedMs > nowMs + FUTURE_CLOCK_TOLERANCE_MS) return new Date(parsedMs).toISOString();
  return new Date(Math.min(parsedMs, nowMs)).toISOString();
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

export class BoardConversationActivityProbe {
  private readonly store: StoragePort;
  private readonly herdrClient: HerdrClientPort;
  private readonly logger: ServerLogger;
  private readonly locateCache: SessionLocateCache | null;
  private readonly localFileReader: FileSliceReaderPort;
  private readonly remoteQueue: PerMachineSerialQueue;
  private readonly remoteExecTimeoutSeconds: number;
  private readonly fileCache = new Map<string, CachedFileActivity>();

  constructor(options: BoardConversationActivityProbeOptions) {
    this.store = options.store;
    this.herdrClient = options.herdrClient;
    this.logger = options.logger;
    this.locateCache = options.sessionLocator !== undefined ? new SessionLocateCache(options.sessionLocator) : null;
    this.localFileReader = options.localFileReader ?? createLocalFileSliceReader();
    this.remoteQueue = options.remoteQueue ?? new PerMachineSerialQueue();
    this.remoteExecTimeoutSeconds = options.remoteExecTimeoutSeconds ?? DEFAULT_REMOTE_EXEC_TIMEOUT_SECONDS;
  }

  delete(agentId: AgentId): void { this.locateCache?.delete(agentId); }

  clear(): void {
    this.locateCache?.clear();
    this.fileCache.clear();
  }

  private getFileReader(machineInfo: ResolvedMachineTarget): FileSliceReaderPort | null {
    if (machineInfo.machineCode === LOCAL_MACHINE_CODE) return this.localFileReader;
    if (!machineInfo.machineConnected || machineInfo.hcMachineName === null) return null;
    return createRemoteFileSliceReader({
      herdrClient: this.herdrClient, machineName: machineInfo.hcMachineName,
      machineCode: machineInfo.machineCode, timeoutSeconds: this.remoteExecTimeoutSeconds, queue: this.remoteQueue,
    });
  }

  private async resolveSession(
    input: ProbeConversationActivityInput,
    stored: StoredConversationSession | undefined,
  ): Promise<LocatedSession | null> {
    if (this.locateCache === null) return toLocatedFromStored(stored);
    if (input.machineInfo.machineCode !== LOCAL_MACHINE_CODE && !input.machineInfo.machineConnected) {
      return toLocatedFromStored(stored);
    }
    const target: SessionLocateTarget = {
      provider: input.provider, machineCode: input.machineInfo.machineCode,
      hcMachineName: input.machineInfo.hcMachineName, machineConnected: input.machineInfo.machineConnected,
      rootPid: input.terminal.pid ?? null, foregroundPid: input.terminal.foreground?.pid ?? null,
      cwd: getEffectiveCwd(input.terminal),
    };
    const reason = input.machineInfo.machineCode === LOCAL_MACHINE_CODE ? "recheck" : "read";
    const located = await this.locateCache.locate(input.agentId, target, reason);
    if (located.kind === "located") return located.session;
    if (located.kind === "temporarily_unavailable") return toLocatedFromStored(stored);
    return null;
  }

  private async readSingleFileActivity(
    cacheKey: string, filePath: string, reader: FileSliceReaderPort, nowMs: number, parseTail: boolean,
  ): Promise<string | null> {
    const stat = await reader.statFile(filePath);
    if (!stat.exists) {
      this.fileCache.delete(cacheKey);
      return null;
    }
    let lastRecordIso: string | null = null;
    if (parseTail && stat.sizeBytes > 0) {
      const prev = this.fileCache.get(cacheKey);
      if (prev?.inode === stat.inode && prev.sizeBytes === stat.sizeBytes && prev.mtimeMs === stat.mtimeMs) {
        lastRecordIso = prev.lastRecordIso;
      } else {
        const tail = await reader.readTail(filePath, TAIL_PROBE_BYTES);
        lastRecordIso = tail.exists ? extractLastRecordTimestampFromTail(tail.bytes.toString("utf8"), nowMs) : null;
        this.fileCache.set(cacheKey, { inode: stat.inode, sizeBytes: stat.sizeBytes, mtimeMs: stat.mtimeMs, lastRecordIso });
      }
    }
    return maxIso([lastRecordIso, clampValidTimestampToIso(stat.mtimeMs, nowMs)]);
  }

  async probe(input: ProbeConversationActivityInput): Promise<string | null> {
    if (input.terminal.state !== "live" || (input.provider !== "agy" && input.provider !== "claude_code")) {
      return null;
    }
    const stored = findCurrentStoredSession(this.store, input.agentId);
    try {
      const session = await this.resolveSession(input, stored);
      const storedMatchesSession = stored !== undefined && (session === null || session.sessionId === stored.sessionId);
      const storedIso = storedMatchesSession && session !== null
        ? parseIsoTimestampClamped(stored.lastActivityAt, input.nowMs)
        : null;
      if (session === null) return null;
      const reader = this.getFileReader(input.machineInfo);
      if (reader === null) return storedIso;
      const primaryIso = await this.readSingleFileActivity(
        `${input.machineInfo.machineCode}\0${session.filePath}`, session.filePath, reader, input.nowMs, true,
      );
      const fullIso = session.fullFilePath !== null
        ? await this.readSingleFileActivity(
            `${input.machineInfo.machineCode}\0${session.fullFilePath}`, session.fullFilePath, reader, input.nowMs, false,
          )
        : null;
      return maxIso([primaryIso, fullIso, storedIso]);
    } catch (err: unknown) {
      this.logger.debug("board_conversation_activity_probe_failed", {
        agentId: input.agentId, error: err instanceof Error ? err.message : String(err),
      });
      return stored !== undefined ? parseIsoTimestampClamped(stored.lastActivityAt, input.nowMs) : null;
    }
  }
}

export async function refreshConversationActivitiesOnBoard(
  state: BoardActivityEventState & {
    readonly machines: MachineRegistry;
    readonly conversationActivityProbe: BoardConversationActivityProbe;
  },
): Promise<void> {
  const prev = snapshotBoardLiveFields(state);
  const nowMs = state.now().getTime();
  let advancedAny = false;
  for (const entry of state.publishedByAgentId.values()) {
    const addr = state.addressByAgentId.get(entry.summary.id);
    if (addr === undefined) continue;
    const terminal = state.terminalsByAddress.get(addr);
    const machineInfo = state.machines.resolveForAddress(addr);
    if (terminal?.state !== "live" || machineInfo === null) continue;
    const convIso = await state.conversationActivityProbe.probe({
      agentId: entry.summary.id, provider: entry.summary.provider, terminal, machineInfo, nowMs,
    });
    if (state.activityTracker.recordConversationActivity(entry.summary.id, convIso)) {
      advancedAny = true;
    }
  }
  if (advancedAny) emitLiveDiff(state, prev, true);
}
