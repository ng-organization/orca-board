// 工作组服务旁边的几个函数：编排配置的四张表和版本号从哪里拿，以及两个兜错的小步骤。
import type { WorkGroupDocGroupId } from "@orca-board/contract";
import type { ServerLogger } from "../adapters/logger.ts";
import type { LiveOrchestrationTables } from "./orchestration-config-holder.ts";
import { reapMergedIssueResources } from "./work-group-reap.ts";
import type { WorkGroupResult } from "./work-group-access.ts";
import type { WorkGroupServiceOptions } from "./work-group-service-types.ts";

/** 给了「当前配置」就每次现取；没给就一直是创建参数里那几项。 */
export function tablesSource(options: WorkGroupServiceOptions): () => LiveOrchestrationTables {
  const { getOrchestration } = options;
  if (getOrchestration !== undefined) return getOrchestration;
  const startup = startupTables(options);
  return () => startup;
}

function startupTables(options: WorkGroupServiceOptions): LiveOrchestrationTables {
  return {
    version: options.configVersion,
    // 创建参数给的是只读数组，配置表的类型是可变的：各复制一份。
    roles: [...(options.roles ?? [])], aiPrograms: [...(options.aiPrograms ?? [])],
    workflow: [...(options.workflow ?? [])], accountBindings: [...(options.accountBindings ?? [])],
  };
}

/** 报做完、合并完成以后按单回收；`spawning` 里的人还没收到任务，不关。 */
export async function reapIssueSafe(
  opts: WorkGroupServiceOptions, now: () => Date, spawning: ReadonlySet<string>, groupId: WorkGroupDocGroupId, completedIssue?: number,
): Promise<void> {
  try {
    await reapMergedIssueResources({ herdrClient: opts.herdrClient, herdrDispatch: opts.herdrDispatch, boardService: opts.boardService, store: opts.store, ...(opts.authService !== undefined ? { authService: opts.authService } : {}), ...(opts.sessionLocator !== undefined ? { sessionLocator: opts.sessionLocator } : {}), ...(opts.desktopRegistryPath !== undefined ? { desktopRegistryPath: opts.desktopRegistryPath } : {}), activeSpawningAgentIds: spawning, logger: opts.logger, nowIso: now().toISOString() }, { groupId, ...(completedIssue !== undefined ? { completedIssue } : {}) });
  } catch (err: unknown) {
    opts.logger.warn("work_group_reap_failed", { groupId, ...(completedIssue !== undefined ? { completedIssue } : {}), error: err instanceof Error ? err.message : String(err) });
  }
}

export async function wrapCall<T>(logger: ServerLogger, fn: () => Promise<WorkGroupResult<T>>): Promise<WorkGroupResult<T>> {
  try { return await fn(); } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn("work_group_service_error", { error: message });
    return { ok: false, code: "BACKEND_UNAVAILABLE", message };
  }
}
