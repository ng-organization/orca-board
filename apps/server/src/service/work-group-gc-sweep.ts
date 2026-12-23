import type { WorkGroupRosterDoc } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { sweepOrphanWorktrees } from "./work-group-orphan-worktrees.ts";
import { reapRosterResources, type WorkGroupReapDeps, type WorktreeReapGate } from "./work-group-reap.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";

const MS_PER_SECOND = 1_000;
const MAX_GATE_ENTRIES = 2_000;

/**
 * 判过「不能收」的歇 `gapSeconds` 秒再判，填 0 就不歇；孤儿工作目录也按这个间隔计时，填 0 就不收孤儿。
 * 全放内存：后台重启就重新计，宁可晚收。
 */
export function createWorktreeReapGate(params: { readonly gapSeconds: number; readonly nowMs: () => number }): WorktreeReapGate {
  const skippedAtMs = new Map<string, number>();
  const orphanSinceMs = new Map<string, number>();
  const gapMs = params.gapSeconds * MS_PER_SECOND;
  return {
    gapSeconds: params.gapSeconds,
    isCoolingDown: (key) => {
      const at = skippedAtMs.get(key);
      if (at === undefined) return false;
      if (params.nowMs() - at < gapMs) return true;
      skippedAtMs.delete(key);
      return false;
    },
    recordSkip: (key) => {
      skippedAtMs.delete(key);
      skippedAtMs.set(key, params.nowMs());
      const oldest = skippedAtMs.keys().next().value;
      if (skippedAtMs.size > MAX_GATE_ENTRIES && oldest !== undefined) skippedAtMs.delete(oldest);
    },
    markOrphan: (key) => {
      const since = orphanSinceMs.get(key);
      if (since !== undefined) return params.nowMs() - since >= gapMs;
      orphanSinceMs.set(key, params.nowMs());
      return false;
    },
    keepOrphans: (keys) => {
      for (const key of orphanSinceMs.keys()) if (!keys.has(key)) orphanSinceMs.delete(key);
    },
  };
}

export interface GcSweepInput {
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly terminals: readonly HerdrTerminal[];
  readonly machineCtx: MachineLookupContext;
  /** false 时只清已退出成员的临时目录与隔离会话，不碰工作目录（启动恢复和事件对账用）。 */
  readonly worktrees: boolean;
  readonly gate?: WorktreeReapGate;
}

/**
 * 兜底清扫：把每个工作组里「该收却漏收」的东西收掉——已合入、干净、无活终端的工作目录与本地分支，
 * 目录已删但 git 还留登记的 prune，已退出成员的角色临时目录和隔离会话，已完结单的验收临时目录，以及没登记的孤儿工作目录。
 * 判定全部复用 reap / gc-rules；单个组出错只记日志，不影响其余组。
 */
export async function runGcSweep(deps: WorkGroupReapDeps, input: GcSweepInput): Promise<void> {
  for (const roster of input.rosters) {
    try {
      await reapRosterResources(deps, {
        roster, terminals: input.terminals, machineCtx: input.machineCtx,
        scope: { issueNumber: null, worktrees: input.worktrees, ...(input.gate !== undefined ? { gate: input.gate } : {}) },
      });
    } catch (err: unknown) {
      deps.logger.warn("work_group_gc_sweep_failed", { groupId: roster.groupId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (input.worktrees && input.gate !== undefined) {
    await sweepOrphanWorktrees(deps, { rosters: input.rosters, terminals: input.terminals, machineCtx: input.machineCtx, gate: input.gate });
  }
}
