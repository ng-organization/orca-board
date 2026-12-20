import {
  classifyQuotaUsageLevel,
  isQuotaWindowReset,
  type AgentId,
  type GetAgentQuotaOutput,
  type QuotaWindow,
  type SessionSelfReportedQuotaRecord,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { collectDescendantProcessNodes, type ProcessNodeInfo } from "../adapters/process-tree.ts";
import type { SessionQuotaStore } from "./quota-session-store.ts";

function isActiveHighQuotaWindow(window: QuotaWindow, nowMs: number): boolean {
  return !isQuotaWindowReset(window, nowMs) && classifyQuotaUsageLevel(window) !== "normal";
}

export function buildSelfReportedOutput(params: {
  readonly agentId: AgentId;
  readonly record: SessionSelfReportedQuotaRecord;
  readonly staleAfterSeconds: number;
  readonly nowMs: number;
  readonly fetchedAt: string;
}): GetAgentQuotaOutput {
  const staleAtMs = Date.parse(params.record.receivedAt) + params.staleAfterSeconds * 1_000;
  const stale = params.nowMs > staleAtMs;
  const hasHighUsage =
    !stale &&
    (isActiveHighQuotaWindow(params.record.fiveHour, params.nowMs) ||
      isActiveHighQuotaWindow(params.record.sevenDay, params.nowMs));
  return {
    agentId: params.agentId,
    provider: "claude_code",
    status: "matched",
    unavailableReason: null,
    accountId: null,
    slotNumber: null,
    shortName: null,
    poolKey: null,
    fiveHour: params.record.fiveHour,
    sevenDay: params.record.sevenDay,
    hasHighUsage,
    dataUpdatedAt: params.record.receivedAt,
    stale,
    fetchedAt: params.fetchedAt,
    source: "session_self_reported",
    staleAt: new Date(staleAtMs).toISOString(),
  };
}

export async function readSelfReportedRecord(params: {
  readonly sessionQuotaStore: SessionQuotaStore;
  readonly terminal: Pick<HerdrTerminal, "pid" | "foreground" | "created_ms"> | null;
  readonly agentId: AgentId;
  readonly getProcessTree: () => Promise<readonly ProcessNodeInfo[]>;
  readonly getCurrentSessionId: ((agentId: AgentId) => string | null) | undefined;
}): Promise<SessionSelfReportedQuotaRecord | null> {
  const terminalPid = params.terminal?.pid ?? null;
  if (params.terminal !== null && terminalPid !== null && terminalPid > 0) {
    const descendants = collectDescendantProcessNodes(
      await params.getProcessTree(),
      terminalPid,
      params.terminal.foreground?.pid ?? null,
    );
    const byPidSessionId = await params.sessionQuotaStore.findSessionIdByProcessNodes({
      nodes: descendants,
      terminalCreatedMs: params.terminal.created_ms,
    });
    if (byPidSessionId !== null) {
      const record = await params.sessionQuotaStore.readBySessionId(byPidSessionId);
      if (record !== null) return record;
    }
  }
  const fallbackSessionId = params.getCurrentSessionId?.(params.agentId) ?? null;
  return fallbackSessionId !== null
    ? params.sessionQuotaStore.readBySessionId(fallbackSessionId)
    : null;
}
