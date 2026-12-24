import type { ServerConfig } from "../adapters/config.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { isProcessCommandFailure, type LocalProcessProbe } from "../adapters/process-tree.ts";
import type { LiveOrchestrationTables } from "./orchestration-config-holder.ts";
import { createQuotaService, type QuotaService } from "./quota-service.ts";

export function createQuotaServiceForRuntime(
  config: ServerConfig, getOrchestration: () => LiveOrchestrationTables, localProbe: LocalProcessProbe, getLocalCoreId: () => string | null, logger: ServerLogger, nowOpt: { readonly now?: () => Date },
): QuotaService {
  return createQuotaService({
    commands: { claude_code: config.providers.claude_code?.quota_command, agy: config.providers.agy?.quota_command, codex: config.providers.codex?.quota_command },
    quotaTools: config.quotaTools, quotaConfig: config.quota, accountsConfig: config.accounts, accountBindings: getOrchestration().accountBindings, getOrchestration, getLocalCoreId, logger, ...nowOpt,
    listLocalProcesses: (opts) => localProbe.listProcesses(opts).catch((err: unknown) => {
      if (!isProcessCommandFailure(err)) throw err;
      logger.debug("quota_process_list_failed", { error: err }); return [];
    }),
  });
}
