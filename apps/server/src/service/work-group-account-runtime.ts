import type { AccountSelectionLimits, ListQuotaOutput, OrchestrationLimits, QuotaProvider } from "@orca-board/contract";
import { DEFAULT_ORCHESTRATION_LIMITS } from "@orca-board/contract";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { QuotaService } from "./quota-service.ts";
import { AccountReservationRegistry } from "./work-group-account-reservations.ts";
import { createTargetModelChecker, type TargetModelChecker } from "./work-group-model-check.ts";

type QuotaReadResult =
  | { readonly ok: true; readonly output: ListQuotaOutput }
  | { readonly ok: false; readonly reason: string };

/** Shared state and dependencies of every account pick (role spawn and quota relaunch share one instance). */
export interface AccountSelectionRuntime {
  readonly registry: AccountReservationRegistry;
  readonly limits: AccountSelectionLimits;
  readonly logger: Pick<ServerLogger, "warn" | "info">;
  readonly now: () => number;
  readonly herdrClient: Pick<HerdrClientPort, "listTerminals"> | undefined;
  readonly modelChecker: TargetModelChecker | undefined;
  readQuota(forceRefresh: boolean): Promise<QuotaReadResult>;
  runningAccountCounts(provider: QuotaProvider): ReadonlyMap<string, number>;
}

function toAccountSelectionLimits(limits: OrchestrationLimits | undefined): AccountSelectionLimits {
  const source = limits ?? DEFAULT_ORCHESTRATION_LIMITS;
  return {
    accountQuotaCapPct: source.accountQuotaCapPct,
    fiveHourQuotaCapPct: source.fiveHourQuotaCapPct,
    burnBeforeResetHours: source.burnBeforeResetHours,
    borrowMinRemainingPct: source.borrowMinRemainingPct,
    quotaMaxStaleSeconds: source.quotaMaxStaleSeconds,
  };
}

export interface CreateAccountSelectionRuntimeOptions {
  readonly herdrClient?: Pick<HerdrClientPort, "listTerminals" | "execOnMachine">;
  readonly quotaService?: QuotaService | undefined;
  readonly limits?: OrchestrationLimits | undefined;
  readonly logger: Pick<ServerLogger, "warn" | "info">;
  readonly now: () => number;
}

export function createAccountSelectionRuntime(options: CreateAccountSelectionRuntimeOptions): AccountSelectionRuntime {
  const { herdrClient, quotaService, logger, now } = options;
  return {
    registry: new AccountReservationRegistry(now, logger),
    limits: toAccountSelectionLimits(options.limits),
    logger,
    now,
    herdrClient,
    modelChecker: herdrClient !== undefined ? createTargetModelChecker({ client: herdrClient, now }) : undefined,
    async readQuota(forceRefresh: boolean): Promise<QuotaReadResult> {
      if (quotaService === undefined) return { ok: false, reason: "not_configured" };
      try {
        return { ok: true, output: await quotaService.listQuota({ refresh: forceRefresh }) };
      } catch (err: unknown) {
        logger.warn("account_selection_quota_read_failed", { error: err instanceof Error ? err.name : "unknown" });
        return { ok: false, reason: "read_failed" };
      }
    },
    runningAccountCounts(provider: QuotaProvider): ReadonlyMap<string, number> {
      return quotaService?.getRunningAccountCounts?.(provider) ?? new Map<string, number>();
    },
  };
}
