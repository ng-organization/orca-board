import {
  classifyQuotaUsageLevel,
  isQuotaWindowReset,
  type AgentId,
  type GetAgentQuotaOutput,
  type QuotaWindow,
  type SessionSelfReportedQuotaRecord,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { collectDescendantProcessNodes, type ProcessNodeInfo } from "../adapters/process-tree.ts";
import { SESSION_QUOTA_FILE_PROBLEMS, type SessionQuotaFileProblem, type SessionQuotaStore } from "./quota-session-store.ts";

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

/** How many "this conversation, this problem" pairs are remembered; past that the longest unseen one is forgotten. */
const MAX_REMEMBERED_WARNINGS = 500;
const warnedByStore = new WeakMap<SessionQuotaStore, Set<string>>();

/** Logs one warning per conversation and problem, however often the board asks. Only the problem word is written. */
function warnOncePerConversation(params: {
  readonly store: SessionQuotaStore;
  readonly logger: Pick<ServerLogger, "warn">;
  readonly conversationKey: string;
  readonly problems: ReadonlySet<SessionQuotaFileProblem>;
}): void {
  const warned = warnedByStore.get(params.store) ?? new Set<string>();
  warnedByStore.set(params.store, warned);
  for (const problem of params.problems) {
    const key = `${problem} ${params.conversationKey}`;
    const isNew = !warned.delete(key);
    warned.add(key);
    if (isNew) params.logger.warn("agent_self_reported_quota_unusable", { reason: problem });
  }
  for (const oldest of warned) {
    if (warned.size <= MAX_REMEMBERED_WARNINGS) break;
    warned.delete(oldest);
  }
}

export interface SelfReportedReadResult {
  readonly record: SessionSelfReportedQuotaRecord | null;
  /** The most serious problem among the files that exist but cannot be used. */
  readonly problem: SessionQuotaFileProblem | null;
}

export async function readSelfReportedRecord(params: {
  readonly sessionQuotaStore: SessionQuotaStore;
  readonly terminal: Pick<HerdrTerminal, "pid" | "foreground" | "created_ms"> | null;
  readonly agentId: AgentId;
  readonly getProcessTree: () => Promise<readonly ProcessNodeInfo[]>;
  readonly getCurrentSessionId: ((agentId: AgentId) => string | null) | undefined;
  readonly logger: Pick<ServerLogger, "warn">;
}): Promise<SelfReportedReadResult> {
  const { sessionQuotaStore: store, terminal } = params;
  const problems = new Set<SessionQuotaFileProblem>();
  const onProblem = (problem: SessionQuotaFileProblem): void => { problems.add(problem); };
  const terminalPid = terminal?.pid ?? null;
  let byPidSessionId: string | null = null;
  if (terminal !== null && terminalPid !== null && terminalPid > 0) {
    const nodes = collectDescendantProcessNodes(await params.getProcessTree(), terminalPid, terminal.foreground?.pid ?? null);
    byPidSessionId = await store.findSessionIdByProcessNodes({ nodes, terminalCreatedMs: terminal.created_ms }, onProblem);
  }
  const currentSessionId = params.getCurrentSessionId?.(params.agentId) ?? null;
  let record = byPidSessionId !== null ? await store.readBySessionId(byPidSessionId, onProblem) : null;
  if (record === null && currentSessionId !== null) record = await store.readBySessionId(currentSessionId, onProblem);
  const conversationKey = `${params.agentId} ${byPidSessionId ?? currentSessionId ?? ""}`;
  warnOncePerConversation({ store, logger: params.logger, conversationKey, problems });
  return { record, problem: SESSION_QUOTA_FILE_PROBLEMS.find((problem) => problems.has(problem)) ?? null };
}
