import {
  LOCAL_MACHINE_CODE, QUOTA_PROVIDERS, scrubEmailFromQuotaOutput,
  type AccountBindingEntry, type ListQuotaInput, type ListQuotaOutput, type QuotaProvider, type QuotaProviderGroup,
  type QuotaRecommendedTool, type QuotaToolsSection, type QuotaUnavailableReason,
} from "@orca-board/contract";
import type { AccountsConfigMap, QuotaSectionConfig } from "../adapters/config-schema.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ListProcessesOptions, ProcessNodeInfo } from "../adapters/process-tree.ts";
import { runQuotaCommand } from "../adapters/quota-command.ts";
import { parseQuotaCommandOutput, type QuotaRunningInstance } from "../adapters/quota-parsers.ts";
import type { LiveOrchestrationTables } from "./orchestration-config-holder.ts";
import { relabelQuotaGroup, type LabelledQuotaGroup } from "./quota-account-labels.ts";
import {
  countRunningInstancesByAccount, resolveAgentQuotaAccount, type ResolveAgentQuotaAccountInput,
} from "./quota-resolve-account.ts";

type ProviderQuotaCommands = Partial<Record<QuotaProvider, readonly string[] | undefined>>;

export interface CreateQuotaServiceOptions {
  readonly commands: ProviderQuotaCommands;
  readonly quotaTools?: QuotaToolsSection;
  readonly quotaConfig: QuotaSectionConfig;
  readonly accountsConfig: AccountsConfigMap;
  readonly accountBindings?: readonly AccountBindingEntry[] | undefined;
  /** 当前编排配置；传了就以它为准，不再看 accountBindings。 */
  readonly getOrchestration?: () => Pick<LiveOrchestrationTables, "accountBindings">;
  readonly localCoreId?: string | null | undefined;
  readonly getLocalCoreId?: (() => string | null | undefined) | undefined;
  readonly localMachineId?: string;
  readonly logger: ServerLogger;
  readonly now?: () => Date;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly listLocalProcesses?: (options?: ListProcessesOptions) => Promise<readonly ProcessNodeInfo[]>;
}

export interface QuotaService {
  listQuota(input?: ListQuotaInput): Promise<ListQuotaOutput>;
  resolveAgentQuotaAccount(input: ResolveAgentQuotaAccountInput): string | null;
  listLocalProcesses?(options?: ListProcessesOptions): Promise<readonly ProcessNodeInfo[]>;
  /** Local processes the quota tool saw running per account id (including ones started by hand). */
  getRunningAccountCounts?(provider: QuotaProvider): ReadonlyMap<string, number>;
  dispose(): void;
}

interface ProviderFetchOutcome extends LabelledQuotaGroup {
  readonly runningInstances: readonly QuotaRunningInstance[] | null;
}

interface CachedQuotaSnapshot {
  readonly providers: readonly LabelledQuotaGroup[];
  readonly fetchedAt: string;
  readonly cachedAtMs: number;
}

function resolveRecommendedTool(quotaTools: QuotaToolsSection | undefined, provider: QuotaProvider): QuotaRecommendedTool | null {
  const entry = quotaTools?.[provider];
  if (entry?.tool_name === undefined || entry.install_command === undefined) return null;
  return { toolName: entry.tool_name, installCommand: entry.install_command };
}

function unavailableGroup(provider: QuotaProvider, reason: QuotaUnavailableReason, recommendedTool: QuotaRecommendedTool | null): QuotaProviderGroup {
  return { provider, status: "unavailable", unavailableReason: reason, dataUpdatedAt: null, recommendedTool, accounts: [] };
}

function staleGroupFromPrevious(previous: QuotaProviderGroup, reason: QuotaUnavailableReason): QuotaProviderGroup {
  return {
    ...previous,
    stale: true,
    refreshErrorReason: reason,
  };
}

function buildFinalOutput(params: {
  readonly providers: readonly QuotaProviderGroup[];
  readonly fetchedAt: string;
  readonly cacheTtlSeconds: number;
  readonly nextManualRefreshAt: string | null;
  readonly logger: ServerLogger;
}): ListQuotaOutput {
  const rawOutput: ListQuotaOutput = {
    providers: [...params.providers],
    fetchedAt: params.fetchedAt,
    cacheTtlSeconds: params.cacheTtlSeconds,
    nextManualRefreshAt: params.nextManualRefreshAt,
  };
  const scrubbed = scrubEmailFromQuotaOutput(rawOutput);
  if (scrubbed.scrubbed) {
    params.logger.warn("quota_output_email_scrubbed", {
      hitCount: scrubbed.hitCount,
      paths: scrubbed.scrubbedPaths,
    });
  }
  return scrubbed.output;
}

class QuotaServiceImpl implements QuotaService {
  private readonly commands: ProviderQuotaCommands;
  private readonly quotaTools: QuotaToolsSection | undefined;
  private readonly quotaConfig: QuotaSectionConfig;
  private readonly accountsConfig: AccountsConfigMap;
  private readonly getAccountBindings: () => readonly AccountBindingEntry[] | undefined;
  private readonly localCoreId: string | null | undefined;
  private readonly getLocalCoreId: (() => string | null | undefined) | undefined;
  private readonly localMachineId: string;
  private readonly logger: ServerLogger;
  private readonly now: () => Date;
  private readonly env: Readonly<Record<string, string | undefined>> | undefined;
  private readonly listLocalProcessesFn: ((options?: ListProcessesOptions) => Promise<readonly ProcessNodeInfo[]>) | undefined;
  private readonly activeCancels = new Set<() => void>();
  private readonly lastGoodGroups = new Map<QuotaProvider, LabelledQuotaGroup>();
  private readonly runningInstancesByProvider = new Map<QuotaProvider, readonly QuotaRunningInstance[]>();
  private cachedSnapshot: CachedQuotaSnapshot | null = null;
  private lastRefreshAttemptMs: number | null = null;
  private inflightPromise: Promise<CachedQuotaSnapshot> | null = null;
  private disposed = false;

  constructor(options: CreateQuotaServiceOptions) {
    this.commands = options.commands;
    this.quotaTools = options.quotaTools;
    this.quotaConfig = options.quotaConfig;
    this.accountsConfig = options.accountsConfig;
    const { accountBindings, getOrchestration } = options;
    this.getAccountBindings = getOrchestration !== undefined ? () => getOrchestration().accountBindings : () => accountBindings;
    this.localCoreId = options.localCoreId;
    this.getLocalCoreId = options.getLocalCoreId;
    this.localMachineId = options.localMachineId ?? LOCAL_MACHINE_CODE;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    this.env = options.env;
    this.listLocalProcessesFn = options.listLocalProcesses;
  }

  private effectiveLocalCoreId(): string | null | undefined {
    return this.getLocalCoreId?.() ?? this.localCoreId;
  }

  private computeNextManualRefreshAt(nowMs: number): string | null {
    if (this.lastRefreshAttemptMs === null) return null;
    const unlockMs = this.lastRefreshAttemptMs + this.quotaConfig.min_refresh_interval_seconds * 1_000;
    return nowMs < unlockMs ? new Date(unlockMs).toISOString() : null;
  }

  private shouldUseCache(nowMs: number, refreshRequested: boolean): boolean {
    if (this.cachedSnapshot === null) return false;
    const ttlMs = this.quotaConfig.cache_ttl_seconds * 1_000;
    const withinTtl = nowMs - this.cachedSnapshot.cachedAtMs < ttlMs;
    if (!withinTtl) return false;
    if (refreshRequested) {
      return this.computeNextManualRefreshAt(nowMs) !== null;
    }
    return true;
  }

  private buildFailureOutcome(provider: QuotaProvider, reason: QuotaUnavailableReason): ProviderFetchOutcome {
    const previous = this.lastGoodGroups.get(provider);
    if (previous !== undefined) {
      return { group: staleGroupFromPrevious(previous.group, reason), labelledWith: previous.labelledWith, runningInstances: null };
    }
    return {
      group: unavailableGroup(provider, reason, resolveRecommendedTool(this.quotaTools, provider)),
      labelledWith: undefined,
      runningInstances: null,
    };
  }

  private async fetchProvider(provider: QuotaProvider): Promise<ProviderFetchOutcome> {
    const argv = this.commands[provider];
    const recommendedTool = resolveRecommendedTool(this.quotaTools, provider);
    if (argv === undefined || argv.length === 0) {
      return { group: unavailableGroup(provider, "not_configured", recommendedTool), labelledWith: undefined, runningInstances: null };
    }

    const cmdResult = await runQuotaCommand({
      argv,
      timeoutMs: this.quotaConfig.timeout_seconds * 1_000,
      activeCancels: this.activeCancels,
      ...(this.env !== undefined ? { env: this.env } : {}),
    });
    if (!cmdResult.ok) {
      this.logger.warn("quota_command_failed", {
        provider,
        reason: cmdResult.reason,
        errorCategory: cmdResult.errorCategory,
        exitCode: cmdResult.exitCode,
        elapsedMs: cmdResult.elapsedMs,
        stdoutBytes: cmdResult.stdoutBytes,
      });
      return this.buildFailureOutcome(provider, cmdResult.reason);
    }

    const completedAtMs = this.now().getTime();
    const accountBindings = this.getAccountBindings();
    const parsed = parseQuotaCommandOutput({
      stdout: cmdResult.stdout,
      provider,
      machineId: this.localMachineId,
      accountsConfig: this.accountsConfig,
      accountBindings,
      localCoreId: this.effectiveLocalCoreId(),
      completedAtMs,
    });
    if (!parsed.ok) {
      this.logger.warn("quota_parse_failed", {
        provider,
        reason: parsed.reason,
        errorCategory: parsed.errorCategory,
        exitCode: cmdResult.exitCode,
        elapsedMs: cmdResult.elapsedMs,
        stdoutBytes: cmdResult.stdoutBytes,
        fieldPaths: parsed.fieldPaths,
      });
      return this.buildFailureOutcome(provider, parsed.reason);
    }

    const group: QuotaProviderGroup = {
      provider, status: "ok", unavailableReason: null,
      dataUpdatedAt: parsed.groupDataUpdatedAt ?? new Date(completedAtMs).toISOString(),
      recommendedTool, accounts: [...parsed.accounts],
    };
    return { group, labelledWith: accountBindings, runningInstances: parsed.runningInstances };
  }

  private async refreshAllProviders(attemptMs: number): Promise<CachedQuotaSnapshot> {
    this.lastRefreshAttemptMs = attemptMs;
    const outcomes = await Promise.all(
      QUOTA_PROVIDERS.map((provider) => this.fetchProvider(provider)),
    );
    for (const outcome of outcomes) {
      if (outcome.runningInstances !== null) {
        this.runningInstancesByProvider.set(outcome.group.provider, outcome.runningInstances);
        this.lastGoodGroups.set(outcome.group.provider, outcome);
      }
    }
    const completedMs = this.now().getTime();
    const snapshot: CachedQuotaSnapshot = {
      providers: outcomes,
      fetchedAt: new Date(completedMs).toISOString(),
      cachedAtMs: completedMs,
    };
    if (!this.disposed) {
      this.cachedSnapshot = snapshot;
    }
    return snapshot;
  }

  private buildOutput(snapshot: Pick<CachedQuotaSnapshot, "providers" | "fetchedAt">, nowMs: number): ListQuotaOutput {
    const context = {
      accounts: this.accountsConfig, accountBindings: this.getAccountBindings(),
      localCoreId: this.effectiveLocalCoreId(), machineId: this.localMachineId,
    };
    return buildFinalOutput({
      providers: snapshot.providers.map((labelled) => relabelQuotaGroup(labelled, context)),
      fetchedAt: snapshot.fetchedAt,
      cacheTtlSeconds: this.quotaConfig.cache_ttl_seconds,
      nextManualRefreshAt: this.computeNextManualRefreshAt(nowMs),
      logger: this.logger,
    });
  }

  async listQuota(input?: ListQuotaInput): Promise<ListQuotaOutput> {
    const refreshRequested = input?.refresh === true;
    const nowMs = this.now().getTime();
    if (this.disposed) {
      return this.buildOutput(this.cachedSnapshot ?? {
        providers: QUOTA_PROVIDERS.map((provider) => ({
          group: unavailableGroup(provider, "command_failed", resolveRecommendedTool(this.quotaTools, provider)),
          labelledWith: undefined,
        })),
        fetchedAt: new Date(nowMs).toISOString(),
      }, nowMs);
    }
    if (this.shouldUseCache(nowMs, refreshRequested) && this.cachedSnapshot !== null) {
      return this.buildOutput(this.cachedSnapshot, nowMs);
    }

    if (this.inflightPromise === null) {
      const task = this.refreshAllProviders(nowMs).finally(() => {
        if (this.inflightPromise === task) {
          this.inflightPromise = null;
        }
      });
      this.inflightPromise = task;
    }

    const snapshot = await this.inflightPromise;
    return this.buildOutput(snapshot, this.now().getTime());
  }

  resolveAgentQuotaAccount(input: ResolveAgentQuotaAccountInput): string | null {
    const runningInstances = this.runningInstancesByProvider.get(input.provider) ?? [];
    return resolveAgentQuotaAccount(input, {
      accounts: this.accountsConfig,
      accountBindings: this.getAccountBindings(),
      localCoreId: this.effectiveLocalCoreId(),
      machineId: this.localMachineId,
      runningInstances,
    });
  }

  getRunningAccountCounts(provider: QuotaProvider): ReadonlyMap<string, number> {
    return countRunningInstancesByAccount(this.runningInstancesByProvider.get(provider) ?? []);
  }

  async listLocalProcesses(options?: ListProcessesOptions): Promise<readonly ProcessNodeInfo[]> {
    return (await this.listLocalProcessesFn?.(options)) ?? [];
  }

  dispose(): void {
    this.disposed = true;
    this.inflightPromise = null;
    for (const cancel of [...this.activeCancels]) {
      cancel();
    }
  }
}

export function createQuotaService(options: CreateQuotaServiceOptions): QuotaService {
  return new QuotaServiceImpl(options);
}
