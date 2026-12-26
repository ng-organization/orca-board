import type { AgentId } from "@orca-board/contract";
import type {
  ClaudeTurnStarterCursor,
  ClaudeTurnStarterObservation,
} from "../adapters/claude-turn-starter.ts";
import type { FileFingerprint } from "../adapters/remote-file-tail-batch.ts";

export interface CachedFileActivity extends FileFingerprint {
  readonly lastRecordIso: string | null;
  /** Records after that one whose time had not come yet when the file was read, last one first. */
  readonly skippedRecordMs: readonly number[];
  /** Most recent turn-starting observation for a Claude Code transcript. */
  readonly lastTurnStarter: ClaudeTurnStarterObservation | null;
  /** Incremental forward-scan cursor for Claude Code turn starters. */
  readonly starterCursor?: ClaudeTurnStarterCursor | null;
  /** False when the last starter scan stopped before reaching EOF and must continue next round. */
  readonly scanComplete?: boolean;
}

export interface FileToAsk {
  readonly cacheKey: string;
  readonly known: CachedFileActivity | undefined;
  readonly tailBytes: number;
}

/** Last record time per conversation file, dropped once no agent uses the file any more. */
export class ConversationFileCache {
  private readonly files = new Map<string, CachedFileActivity>();
  /** Files whose tail is still owed, longest waiting first, with how many bytes to ask for. */
  private readonly owedTailBytes = new Map<string, number>();
  private readonly owedStarterTailBytes = new Map<string, number>();
  private readonly fileKeysByAgent = new Map<AgentId, Set<string>>();
  private readonly agentsByFileKey = new Map<string, Set<AgentId>>();

  get(cacheKey: string): CachedFileActivity | undefined {
    return this.files.get(cacheKey);
  }

  set(cacheKey: string, activity: CachedFileActivity): void {
    this.files.set(cacheKey, activity);
    this.owedTailBytes.delete(cacheKey);
    this.owedStarterTailBytes.delete(cacheKey);
  }

  /** The changed file could not be judged this round; it goes ahead of the others in the next one. */
  oweTail(cacheKey: string, tailBytes: number): void {
    this.owedTailBytes.set(cacheKey, tailBytes);
  }

  oweStarterTail(cacheKey: string, tailBytes: number, keepLarger = false): void {
    const existing = this.owedStarterTailBytes.get(cacheKey);
    this.owedStarterTailBytes.set(cacheKey, keepLarger && existing !== undefined ? Math.max(existing, tailBytes) : tailBytes);
  }

  getStarterTail(cacheKey: string): number | undefined {
    return this.owedStarterTailBytes.get(cacheKey);
  }

  /** The same files in the order to ask for them, those owed a tail first. */
  planRound(cacheKeys: readonly string[], usualTailBytes: number): readonly FileToAsk[] {
    const wanted = new Set(cacheKeys);
    const owed = [...this.owedTailBytes.keys()].filter((key) => wanted.has(key));
    return [...new Set([...owed, ...cacheKeys])].map((cacheKey) => ({
      cacheKey, known: this.files.get(cacheKey), tailBytes: this.owedTailBytes.get(cacheKey) ?? usualTailBytes,
    }));
  }

  clear(): void {
    this.files.clear();
    this.owedTailBytes.clear();
    this.owedStarterTailBytes.clear();
    this.fileKeysByAgent.clear();
    this.agentsByFileKey.clear();
  }

  addOwner(agentId: AgentId, cacheKey: string): void {
    let keys = this.fileKeysByAgent.get(agentId);
    if (keys === undefined) {
      keys = new Set();
      this.fileKeysByAgent.set(agentId, keys);
    }
    keys.add(cacheKey);
    let owners = this.agentsByFileKey.get(cacheKey);
    if (owners === undefined) {
      owners = new Set();
      this.agentsByFileKey.set(cacheKey, owners);
    }
    owners.add(agentId);
  }

  evict(cacheKey: string): void {
    this.files.delete(cacheKey);
    this.owedTailBytes.delete(cacheKey);
    this.owedStarterTailBytes.delete(cacheKey);
    const owners = this.agentsByFileKey.get(cacheKey);
    if (owners === undefined) return;
    this.agentsByFileKey.delete(cacheKey);
    for (const ownerId of owners) {
      const keys = this.fileKeysByAgent.get(ownerId);
      keys?.delete(cacheKey);
      if (keys?.size === 0) this.fileKeysByAgent.delete(ownerId);
    }
  }

  private detachSingleFileKey(agentId: AgentId, cacheKey: string): void {
    const owners = this.agentsByFileKey.get(cacheKey);
    owners?.delete(agentId);
    if (owners === undefined || owners.size === 0) {
      this.agentsByFileKey.delete(cacheKey);
      this.files.delete(cacheKey);
      this.owedTailBytes.delete(cacheKey);
      this.owedStarterTailBytes.delete(cacheKey);
    }
  }

  /** Drops every file of this agent that is not in `keepKeys`; shared files stay for their other agents. */
  keepOnly(agentId: AgentId, keepKeys: ReadonlySet<string>): void {
    const keys = this.fileKeysByAgent.get(agentId);
    if (keys === undefined) return;
    for (const cacheKey of [...keys]) {
      if (keepKeys.has(cacheKey)) continue;
      keys.delete(cacheKey);
      this.detachSingleFileKey(agentId, cacheKey);
    }
    if (keys.size === 0) this.fileKeysByAgent.delete(agentId);
  }
}
