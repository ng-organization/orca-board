import {
  LOCAL_MACHINE_CODE,
  classifyQuotaUsageLevel,
  scrubEmailFromAgentQuotaOutput,
  selectAccountQuotaWindowsForModel,
  type AgentId,
  type AgentProvider,
  type GetAgentQuotaInput,
  type GetAgentQuotaOutput,
  type ListQuotaOutput,
  type QuotaAccount,
  type QuotaProvider,
  type QuotaProviderGroup,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";
import { extractTerminalModelId } from "./conversation-telemetry.ts";
import type { QuotaService } from "./quota-service.ts";

export interface AgentQuotaRuntimeView {
  readonly summary: Pick<AgentRuntimeTarget["summary"], "provider" | "machineCode">;
  readonly terminal: Pick<HerdrTerminal, "labels" | "argv" | "pid" | "foreground"> | null;
}

export type ResolveAgentQuotaResult =
  | { readonly ok: true; readonly output: GetAgentQuotaOutput }
  | { readonly ok: false; readonly code: "AGENT_NOT_FOUND"; readonly agentId: AgentId };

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
  readonly status: "unidentified" | "unavailable";
  readonly unavailableReason: GetAgentQuotaOutput["unavailableReason"];
  readonly account: Pick<QuotaAccount, "accountId" | "slotNumber" | "shortName" | "dataUpdatedAt"> | null;
  readonly dataUpdatedAt: string | null;
  readonly stale: boolean;
  readonly fetchedAt: string;
}): GetAgentQuotaOutput {
  return {
    agentId: params.agentId,
    provider: params.provider,
    status: params.status,
    unavailableReason: params.unavailableReason,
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
    source: params.account !== null ? "account_pool" : null,
    staleAt: null,
  };
}

async function lookupAccountForAgent(params: {
  readonly quotaService: QuotaService;
  readonly provider: QuotaProvider;
  readonly terminal: AgentQuotaRuntimeView["terminal"];
  readonly group: QuotaProviderGroup;
}): Promise<QuotaAccount | undefined> {
  const accountLabel = params.terminal?.labels["orca.account"] ?? null;
  const terminalPid = params.terminal?.pid ?? null;
  let accountId = params.quotaService.resolveAgentQuotaAccount({
    provider: params.provider, accountLabel, terminalPid, processTree: [],
  });
  if (accountId === null && terminalPid !== null && terminalPid > 0) {
    const processTree = (await params.quotaService.listLocalProcesses?.()) ?? [];
    if (processTree.length > 0) {
      accountId = params.quotaService.resolveAgentQuotaAccount({
        provider: params.provider, accountLabel, terminalPid, processTree,
      });
    }
  }
  return accountId !== null ? params.group.accounts.find((a) => a.accountId === accountId) : undefined;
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
      agentId: params.agentId, provider: params.provider, status: "unavailable",
      unavailableReason: account.unavailableReason ?? "no_data", account,
      dataUpdatedAt: account.dataUpdatedAt, stale: group.stale ?? false, fetchedAt: quotaOutput.fetchedAt,
    });
  }
  const effectiveModelId =
    params.requestedModelId ??
    extractTerminalModelId(
      params.runtime.terminal !== null
        ? {
            address: "", name: "", parent: null, labels: params.runtime.terminal.labels,
            argv: params.runtime.terminal.argv, cwd: "", state: "live", created_ms: 0, title: "",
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

/**
 * Attributes an agent terminal to its provider account and selects the quota
 * windows governing its active model, sharing `QuotaService`'s cache and
 * single-flight execution without ever guessing from global `active`.
 */
export async function resolveAgentQuota(params: {
  readonly quotaService: QuotaService;
  readonly boardService: { getAgentRuntime(agentId: AgentId): AgentQuotaRuntimeView | null };
  readonly logger: Pick<ServerLogger, "warn">;
  readonly input: GetAgentQuotaInput;
  readonly now?: () => Date;
}): Promise<ResolveAgentQuotaResult> {
  const { quotaService, boardService, logger, input } = params;
  const runtime = boardService.getAgentRuntime(input.agentId);
  if (runtime === null) {
    return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
  }
  const provider = runtime.summary.provider;
  if (runtime.summary.machineCode !== LOCAL_MACHINE_CODE || !isQuotaProvider(provider)) {
    const nowIso = (params.now ?? (() => new Date()))().toISOString();
    return {
      ok: true,
      output: finalizeOutput(emptyOutput({
        agentId: input.agentId, provider, status: "unidentified", unavailableReason: null,
        account: null, dataUpdatedAt: null, stale: false, fetchedAt: nowIso,
      }), logger),
    };
  }
  const quotaOutput = await quotaService.listQuota(input.refresh !== undefined ? { refresh: input.refresh } : undefined);
  const group = quotaOutput.providers.find((g) => g.provider === provider);
  if (group === undefined || group.status !== "ok") {
    return {
      ok: true,
      output: finalizeOutput(emptyOutput({
        agentId: input.agentId, provider, status: "unavailable",
        unavailableReason: group?.unavailableReason ?? "not_configured", account: null,
        dataUpdatedAt: group?.dataUpdatedAt ?? null, stale: group?.stale ?? false, fetchedAt: quotaOutput.fetchedAt,
      }), logger),
    };
  }
  const account = await lookupAccountForAgent({ quotaService, provider, terminal: runtime.terminal, group });
  if (account === undefined) {
    return {
      ok: true,
      output: finalizeOutput(emptyOutput({
        agentId: input.agentId, provider, status: "unidentified", unavailableReason: null,
        account: null, dataUpdatedAt: group.dataUpdatedAt, stale: group.stale ?? false, fetchedAt: quotaOutput.fetchedAt,
      }), logger),
    };
  }
  return {
    ok: true,
    output: finalizeOutput(buildAccountOutput({
      agentId: input.agentId, provider, runtime, group, account, quotaOutput, requestedModelId: input.modelId,
    }), logger),
  };
}
