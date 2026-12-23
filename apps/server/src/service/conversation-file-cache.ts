import type { AgentId } from "@orca-board/contract";
import type { FileFingerprint } from "../adapters/remote-file-tail-batch.ts";

export interface CachedFileActivity extends FileFingerprint {
  readonly lastRecordIso: string | null;
}

/** Last record time per conversation file, dropped once no agent uses the file any more. */
export class ConversationFileCache {
  private readonly files = new Map<string, CachedFileActivity>();
  private readonly fileKeysByAgent = new Map<AgentId, Set<string>>();
  private readonly agentsByFileKey = new Map<string, Set<AgentId>>();

  get(cacheKey: string): CachedFileActivity | undefined {
    return this.files.get(cacheKey);
  }

  set(cacheKey: string, activity: CachedFileActivity): void {
    this.files.set(cacheKey, activity);
  }

  clear(): void {
    this.files.clear();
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
