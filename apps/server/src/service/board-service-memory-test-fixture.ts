// In-memory BoardService for service tests: it keeps the AIs that are really on the board and emits the same
// lifecycle events as the real one, always after the state they announce is readable through getAgentRuntime / listAgents.
//
//   const board = createMemoryBoard();
//   board.reconcile([{ project, agent }], ["m1", "m2"]);  // the startup snapshot; once per board. Reconnects are not modelled: the real
//                                                         // service first emits updated / removed for every difference. A reconnect with
//                                                         // nothing changed is covered by the integration tests
//   board.upsert({ project, agent });                     // new state of one AI
//   board.remove(agent.id, "terminal_finished");          // gone from the board
//   board.service.markAgentRead(agent.id);                // the owner read it; new_reply turns idle only once the latest turn is read
import {
  LOCAL_MACHINE_CODE,
  type AgentId,
  type AgentSummary,
  type MachineCode,
  type ProjectSummary,
} from "@orca-board/contract";
import { snapshotOf } from "./alert-rule-engine-test-fixture.ts";
import type { AgentLifecycleEvent, AgentLifecycleListener, AgentRuntimeTarget, BoardService } from "./board-service.ts";

interface BoardEntry {
  readonly project: ProjectSummary;
  readonly agent: AgentSummary;
}

export interface MemoryBoard {
  readonly service: BoardService;
  readonly reconcile: (entries: readonly BoardEntry[], connectedMachines?: readonly MachineCode[]) => void;
  readonly upsert: (entry: BoardEntry) => void;
  readonly remove: (agentId: AgentId, how: "removed" | "terminal_finished") => void;
}

function runtimeOf({ project, agent }: BoardEntry): AgentRuntimeTarget {
  return {
    summary: agent,
    project,
    terminal: null,
    hcAddress: null,
    machineInfo: { machineCode: agent.machineCode, hcMachineName: null, machineConnected: agent.machineReachable !== false },
  };
}

/** The AI after its replies up to `readTurn` were read; the same object when that changes nothing. */
function afterRead(agent: AgentSummary, readTurn: number): AgentSummary {
  if (agent.status !== "new_reply" || readTurn < Math.max(agent.turnSeq, 1)) return agent;
  return { ...agent, status: "idle", waitingKind: null, statusSince: new Date().toISOString() };
}

function notInMemoryBoard(): never {
  throw new Error("the in-memory board has no terminals or event stream");
}

export function createMemoryBoard(): MemoryBoard {
  const entries = new Map<AgentId, BoardEntry>();
  const readUpToTurn = new Map<AgentId, number>();
  const listeners = new Set<AgentLifecycleListener>();
  let reconciled = false;
  const emit = (event: AgentLifecycleEvent): void => {
    for (const listener of listeners) listener(event);
  };
  const upsert = (entry: BoardEntry): void => {
    const { id, status, statusSince, turnSeq } = entry.agent;
    entries.set(id, entry);
    emit({ kind: "updated", agentId: id, status, statusSince, turnSeq });
  };
  const service: BoardService = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: new Date().toISOString(), latestSeq: 0, projects: snapshotOf([...entries.values()]) }),
    markAgentRead: (agentId, upToTurn) => {
      const entry = entries.get(agentId);
      if (entry === undefined) return { ok: false, code: "AGENT_NOT_FOUND" };
      const readTurn = Math.max(readUpToTurn.get(agentId) ?? 0, upToTurn ?? Math.max(entry.agent.turnSeq, 1));
      readUpToTurn.set(agentId, readTurn);
      const agent = afterRead(entry.agent, readTurn);
      const changed = agent !== entry.agent;
      if (changed) upsert({ ...entry, agent });
      emit({ kind: "marked_read", agentId });
      return { ok: true, output: { agentId, readUpToTurn: readTurn, status: agent.status, changed } };
    },
    subscribeEvents: notInMemoryBoard,
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: (agentId) => {
      const entry = entries.get(agentId);
      return entry === undefined ? null : runtimeOf(entry);
    },
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    readTerminalScreen: notInMemoryBoard,
    watchTerminalScreen: notInMemoryBoard,
  };
  return {
    service,
    reconcile: (next, connectedMachines = [LOCAL_MACHINE_CODE]) => {
      if (reconciled) throw new Error("the in-memory board only models the startup snapshot; use upsert / remove afterwards");
      reconciled = true;
      for (const entry of next) entries.set(entry.agent.id, entry);
      emit({ kind: "snapshot_reconciled", liveAgentIds: new Set(entries.keys()), connectedMachines: new Set(connectedMachines), isInitial: true });
    },
    upsert,
    remove: (agentId, how) => {
      entries.delete(agentId);
      emit({ kind: how, agentId });
    },
  };
}
