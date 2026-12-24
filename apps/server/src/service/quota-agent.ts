import {
  LOCAL_MACHINE_CODE,
  classifyQuotaUsageLevel,
  scrubEmailFromAgentQuotaOutput,
  selectAccountQuotaWindowsForModel,
  type AgentId,
  type AgentProvider,
  type AgentQuotaSource,
  type AgentQuotaUnavailableReason,
  type GetAgentQuotaInput,
  type GetAgentQuotaOutput,
  type ListQuotaOutput,
  type QuotaAccount,
  type QuotaProvider,
  type QuotaProviderGroup,
} from "@orca-board/contract";
import { QUOTA_CONFIG_DEFAULTS } from "../adapters/config-schema.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProcessNodeInfo } from "../adapters/process-tree.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";
import { extractTerminalModelId } from "./conversation-telemetry.ts";
import { buildSelfReportedOutput, readSelfReportedRecord } from "./quota-agent-self-reported.ts";
import type { QuotaService } from "./quota-service.ts";
import type { SessionQuotaStore } from "./quota-session-store.ts";

export interface AgentQuotaRuntimeView {
  readonly summary: Pick<AgentRuntimeTarget["summary"], "provider" | "machineCode">;
  readonly terminal: Pick<HerdrTerminal, "labels" | "argv" | "pid" | "foreground" | "created_ms"> | null;
}

export type ResolveAgentQuotaResult =
  | { readonly ok: true; readonly output: GetAgentQuotaOutput }
  | { readonly ok: false; readonly code: "AGENT_NOT_FOUND"; readonly agentId: AgentId };

export interface ResolveAgentQuotaParams {
  readonly quotaService: QuotaService;
  readonly boardService: { getAgentRuntime(agentId: AgentId): AgentQuotaRuntimeView | null };
  readonly logger: Pick<ServerLogger, "warn">;
  readonly input: GetAgentQuotaInput;
  readonly sessionQuotaStore?: SessionQuotaStore;
  readonly staleAfterSeconds?: number;
  readonly getCurrentSessionId?: (agentId: AgentId) => string | null;
  readonly now?: () => Date;
}

function isQuotaProvider(provider: AgentProvider): provider is QuotaProvider {
  return provider === "claude_code" || provider === "agy" || provider === "codex";
}

function finalizeOutput(raw: GetAgentQuotaOutput, logger: Pick<ServerLogger, "warn">): GetAgentQuotaOutput {
  const scrubbed = scrubEmailFromAgentQuotaOutput(raw);
  if (scrubbed.scrubbed) {
    logger.warn("agent_quota_output_email_scrubbed", { hitCount: scrubbed.hitCount, paths: scrubbed.scrubbedPaths });
  }
  return scrubbed.output;
}

function emptyOutput(params: {
  readonly agentId: AgentId;
  readonly provider: AgentProvider;
  /** Why the quota is unknown; `null` when this kind of agent has no account quota at all. */
  readonly reason: AgentQuotaUnavailableReason | null;
  readonly account: Pick<QuotaAccount, "accountId" | "slotNumber" | "shortName" | "dataUpdatedAt"> | null;
  readonly dataUpdatedAt: string | null;
  readonly stale: boolean;
  readonly fetchedAt: string;
  readonly source?: AgentQuotaSource | null;
}): GetAgentQuotaOutput {
  return {
    agentId: params.agentId,
    provider: params.provider,
    status: params.reason === null ? "not_reported" : "unavailable",
    unavailableReason: params.reason,
    accountId: params.account?.accountId ?? null,
    slotNumber: params.account?.slotNumber ?? null,
    shortName: params.account?.shortName ?? null,
    poolKey: null,
    fiveHour: null,
    sevenDay: null,
    hasHighUsage: false,
    dataUpdatedAt: params.account?.dataUpdatedAt ?? params.dataUpdatedAt,
    stale: params.stale,
    fetchedAt: params.fetchedAt,
    source: params.source !== undefined ? params.source : (params.account !== null ? "account_pool" : null),
    staleAt: null,
  };
}

function createMemoizedProcessTreeLoader(
  quotaService: QuotaService,
  terminal: AgentQuotaRuntimeView["terminal"],
): () => Promise<readonly ProcessNodeInfo[]> {
  let pending: Promise<readonly ProcessNodeInfo[]> | null = null;
  return () => {
    const terminalPid = terminal?.pid ?? null;
    if (terminalPid === null || terminalPid <= 0) return Promise.resolve([]);
    pending ??=
      quotaService.listLocalProcesses?.({
        rootPid: terminalPid,
        foregroundPid: terminal?.foreground?.pid ?? null,
      }) ?? Promise.resolve([]);
    return pending;
  };
}

/** `identified` without an account means the tool's result does not list the account this agent uses. */
interface AccountLookup {
  readonly identified: boolean;
  readonly account: QuotaAccount | undefined;
}

async function lookupAccountForAgent(params: {
  readonly quotaService: QuotaService;
  readonly provider: QuotaProvider;
  readonly terminal: AgentQuotaRuntimeView["terminal"];
  readonly group: QuotaProviderGroup;
  readonly getProcessTree: () => Promise<readonly ProcessNodeInfo[]>;
}): Promise<AccountLookup> {
  const accountLabel = params.terminal?.labels["orca.account"] ?? null;
  const terminalPid = params.terminal?.pid ?? null;
  let accountId = params.quotaService.resolveAgentQuotaAccount({
    provider: params.provider, accountLabel, terminalPid, processTree: [],
  });
  if (accountId === null && terminalPid !== null && terminalPid > 0) {
    const processTree = await params.getProcessTree();
    if (processTree.length > 0) {
      accountId = params.quotaService.resolveAgentQuotaAccount({
        provider: params.provider, accountLabel, terminalPid, processTree,
      });
    }
  }
  return {
    identified: accountId !== null,
    account: accountId !== null ? params.group.accounts.find((a) => a.accountId === accountId) : undefined,
  };
}

function buildAccountOutput(params: {
  readonly agentId: AgentId;
  readonly provider: QuotaProvider;
  readonly runtime: AgentQuotaRuntimeView;
  readonly group: QuotaProviderGroup;
  readonly account: QuotaAccount;
  readonly quotaOutput: ListQuotaOutput;
  readonly requestedModelId: string | undefined;
}): GetAgentQuotaOutput {
  const { account, group, quotaOutput } = params;
  if (account.status !== "ok") {
    return emptyOutput({
      agentId: params.agentId, provider: params.provider, reason: account.unavailableReason ?? "no_data", account,
      dataUpdatedAt: account.dataUpdatedAt, stale: group.stale ?? false, fetchedAt: quotaOutput.fetchedAt,
    });
  }
  const effectiveModelId =
    params.requestedModelId ??
    extractTerminalModelId(
      params.runtime.terminal !== null
        ? {
            address: "", name: "", parent: null, labels: params.runtime.terminal.labels,
            argv: params.runtime.terminal.argv, cwd: "", state: "live",
            created_ms: params.runtime.terminal.created_ms, title: "",
            turn: 0, reported: false, pid: params.runtime.terminal.pid,
            foreground: params.runtime.terminal.foreground,
          }
        : null,
    );
  const selected = selectAccountQuotaWindowsForModel(account, effectiveModelId);
  const hasHighUsage =
    classifyQuotaUsageLevel(selected.fiveHour) !== "normal" ||
    classifyQuotaUsageLevel(selected.sevenDay) !== "normal";
  return {
    agentId: params.agentId, provider: params.provider, status: "matched", unavailableReason: null,
    accountId: account.accountId, slotNumber: account.slotNumber, shortName: account.shortName,
    poolKey: selected.poolKey, fiveHour: selected.fiveHour, sevenDay: selected.sevenDay,
    hasHighUsage, dataUpdatedAt: account.dataUpdatedAt, stale: group.stale ?? false, fetchedAt: quotaOutput.fetchedAt,
    source: "account_pool", staleAt: null,
  };
}

async function fetchPoolOutcome(params: {
  readonly quotaService: QuotaService;
  readonly provider: QuotaProvider;
  readonly terminal: AgentQuotaRuntimeView["terminal"];
  readonly refresh: boolean | undefined;
  readonly getProcessTree: () => Promise<readonly ProcessNodeInfo[]>;
}) {
  const quotaOutput = await params.quotaService.listQuota(
    params.refresh !== undefined ? { refresh: params.refresh } : undefined,
  );
  const group = quotaOutput.providers.find((g) => g.provider === params.provider);
  const lookup: AccountLookup =
    group !== undefined && group.status === "ok"
      ? await lookupAccountForAgent({ ...params, group })
      : { identified: false, account: undefined };
  return { quotaOutput, group, ...lookup };
}

async function resolvePoolOnlyQuota(params: {
  readonly agentId: AgentId;
  readonly provider: QuotaProvider;
  readonly runtime: AgentQuotaRuntimeView;
  readonly quotaService: QuotaService;
  readonly input: GetAgentQuotaInput;
  readonly hasAccountLabel: boolean;
  readonly getProcessTree: () => Promise<readonly ProcessNodeInfo[]>;
}): Promise<GetAgentQuotaOutput> {
  const { quotaOutput, group, account, identified } = await fetchPoolOutcome({
    quotaService: params.quotaService, provider: params.provider,
    terminal: params.runtime.terminal, refresh: params.input.refresh, getProcessTree: params.getProcessTree,
  });
  if (group === undefined || group.status !== "ok") {
    return emptyOutput({
      agentId: params.agentId, provider: params.provider, reason: group?.unavailableReason ?? "not_configured", account: null,
      dataUpdatedAt: group?.dataUpdatedAt ?? null, stale: group?.stale ?? false, fetchedAt: quotaOutput.fetchedAt,
      ...(params.hasAccountLabel ? { source: "account_pool" as const } : {}),
    });
  }
  if (account === undefined) {
    const unidentifiedReason = params.hasAccountLabel ? "account_label_unmapped" : "account_not_identified";
    // A failed refresh keeps the old result with status "ok"; the account may be missing only because it failed.
    const refreshFailure = group.refreshErrorReason ?? null;
    return emptyOutput({
      agentId: params.agentId, provider: params.provider, reason: refreshFailure ?? (identified ? "account_not_listed" : unidentifiedReason),
      ...(refreshFailure !== null && params.hasAccountLabel ? { source: "account_pool" as const } : {}),
      account: null, dataUpdatedAt: group.dataUpdatedAt, stale: group.stale ?? false, fetchedAt: quotaOutput.fetchedAt,
    });
  }
  return buildAccountOutput({
    agentId: params.agentId, provider: params.provider, runtime: params.runtime,
    group, account, quotaOutput, requestedModelId: params.input.modelId,
  });
}

async function resolveUnlabeledClaudeQuota(params: {
  readonly agentId: AgentId;
  readonly runtime: AgentQuotaRuntimeView;
  readonly quotaService: QuotaService;
  readonly sessionQuotaStore: SessionQuotaStore;
  readonly input: GetAgentQuotaInput;
  readonly staleAfterSeconds: number;
  readonly getCurrentSessionId: ((agentId: AgentId) => string | null) | undefined;
  readonly getProcessTree: () => Promise<readonly ProcessNodeInfo[]>;
  readonly nowFn: () => Date;
  readonly logger: Pick<ServerLogger, "warn">;
}): Promise<GetAgentQuotaOutput> {
  const [poolOutcome, selfReported] = await Promise.all([
    fetchPoolOutcome({
      quotaService: params.quotaService, provider: "claude_code",
      terminal: params.runtime.terminal, refresh: params.input.refresh, getProcessTree: params.getProcessTree,
    }),
    readSelfReportedRecord({
      sessionQuotaStore: params.sessionQuotaStore, terminal: params.runtime.terminal,
      agentId: params.agentId, getProcessTree: params.getProcessTree, getCurrentSessionId: params.getCurrentSessionId,
      logger: params.logger,
    }),
  ]);
  if (poolOutcome.group !== undefined && poolOutcome.group.status === "ok" && poolOutcome.account !== undefined) {
    return buildAccountOutput({
      agentId: params.agentId, provider: "claude_code", runtime: params.runtime,
      group: poolOutcome.group, account: poolOutcome.account, quotaOutput: poolOutcome.quotaOutput,
      requestedModelId: params.input.modelId,
    });
  }
  if (selfReported.record !== null) {
    return buildSelfReportedOutput({
      agentId: params.agentId, record: selfReported.record, staleAfterSeconds: params.staleAfterSeconds,
      nowMs: params.nowFn().getTime(), fetchedAt: poolOutcome.quotaOutput.fetchedAt,
    });
  }
  const { group, quotaOutput } = poolOutcome;
  const failureReason = group?.status === "ok" ? (group.refreshErrorReason ?? null) : (group?.unavailableReason ?? "not_configured");
  if (group !== undefined && failureReason !== null && failureReason !== "not_configured") {
    // source stays null: no account was attributed, so nothing here came from the account pool for this agent.
    return emptyOutput({
      agentId: params.agentId, provider: "claude_code", reason: failureReason,
      account: null, dataUpdatedAt: group.dataUpdatedAt, stale: group.stale ?? false,
      fetchedAt: quotaOutput.fetchedAt, source: null,
    });
  }
  const missingReason = poolOutcome.identified ? "account_not_listed" : "session_quota_missing";
  return emptyOutput({
    agentId: params.agentId, provider: "claude_code", reason: selfReported.problem ?? failureReason ?? missingReason,
    account: null, dataUpdatedAt: null, stale: false, fetchedAt: quotaOutput.fetchedAt, source: null,
  });
}

/**
 * Attributes an agent terminal to its provider account and selects governing
 * quota windows without guessing from global `active`. Unlabeled local
 * `claude_code` terminals run tier-2 account pool and tier-3 self-reported
 * reads in parallel.
 */
export async function resolveAgentQuota(params: ResolveAgentQuotaParams): Promise<ResolveAgentQuotaResult> {
  const { quotaService, boardService, logger, input } = params;
  const nowFn = params.now ?? (() => new Date());
  const runtime = boardService.getAgentRuntime(input.agentId);
  if (runtime === null) {
    return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
  }
  const provider = runtime.summary.provider;
  const hasQuota = isQuotaProvider(provider);
  if (!hasQuota || runtime.summary.machineCode !== LOCAL_MACHINE_CODE) {
    return {
      ok: true,
      output: finalizeOutput(emptyOutput({
        agentId: input.agentId, provider, reason: hasQuota ? "remote_quota_not_queried" : null,
        account: null, dataUpdatedAt: null, stale: false, fetchedAt: nowFn().toISOString(),
      }), logger),
    };
  }
  const hasAccountLabel = (runtime.terminal?.labels["orca.account"]?.trim() ?? "").length > 0;
  const getProcessTree = createMemoizedProcessTreeLoader(quotaService, runtime.terminal);
  const output =
    provider !== "claude_code" || hasAccountLabel || params.sessionQuotaStore === undefined
      ? await resolvePoolOnlyQuota({ agentId: input.agentId, provider, runtime, quotaService, input, hasAccountLabel, getProcessTree })
      : await resolveUnlabeledClaudeQuota({
          agentId: input.agentId, runtime, quotaService, sessionQuotaStore: params.sessionQuotaStore, input,
          staleAfterSeconds: params.staleAfterSeconds ?? QUOTA_CONFIG_DEFAULTS.session_self_reported_stale_seconds,
          getCurrentSessionId: params.getCurrentSessionId, getProcessTree, nowFn, logger,
        });
  return { ok: true, output: finalizeOutput(output, logger) };
}
