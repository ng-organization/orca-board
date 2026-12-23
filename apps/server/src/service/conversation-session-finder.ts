import { LOCAL_MACHINE_CODE, type AgentId, type AgentProvider } from "@orca-board/contract";
import type { LocatedSession, SessionLocateTarget, SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { StoragePort, StoredConversationSession } from "../adapters/sqlite-store.ts";
import { getEffectiveCwd, type ResolvedMachineTarget } from "./board-reconciler.ts";
import { SessionLocateCache } from "./session-locate-cache.ts";

export interface ConversationActivityTarget {
  readonly agentId: AgentId;
  readonly provider: AgentProvider;
  readonly terminal: HerdrTerminal;
  readonly machineInfo: ResolvedMachineTarget;
}

export type ConversationSessionLookup = (
  | { readonly kind: "found"; readonly session: LocatedSession }
  | { readonly kind: "none" }
  | { readonly kind: "failed" }
) & {
  /** The machine could not be reached or did not answer in time. */
  readonly unanswered: boolean;
};

function toLocatedFromStored(stored: StoredConversationSession | undefined): LocatedSession | null {
  if (stored === undefined || stored.filePath === null) return null;
  return {
    provider: stored.provider, sessionId: stored.sessionId,
    filePath: stored.filePath, fullFilePath: stored.fullFilePath, fileExists: true,
  };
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

/** Finds which conversation an agent is in: by looking it up on its machine, or from the store. */
export class ConversationSessionFinder {
  private readonly store: StoragePort;
  private readonly locateCache: SessionLocateCache | null;

  constructor(store: StoragePort, sessionLocator: SessionLocatorPort | undefined) {
    this.store = store;
    this.locateCache = sessionLocator !== undefined ? new SessionLocateCache(sessionLocator) : null;
  }

  delete(agentId: AgentId): void {
    this.locateCache?.delete(agentId);
  }

  clear(): void {
    this.locateCache?.clear();
  }

  currentStored(agentId: AgentId): StoredConversationSession | undefined {
    const sessions = this.store.listConversationSessions(agentId);
    return sessions.find((s) => s.isCurrent) ?? sessions.at(-1);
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
    return toLocatedFromStored(this.currentStored(target.agentId));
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
}
