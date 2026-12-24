import { posix } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";
import { SHORT_GIT_TIMEOUT_SECONDS, buildExecParams, formatExecFailure } from "./work-group-worktree-helpers.ts";
import { roleDirsToRemove } from "./work-groups/command-sandbox/output-dir.ts";

export interface CleanupExecDeps {
  readonly herdrClient: Pick<HerdrClientPort, "execOnMachine">;
  readonly logger: ServerLogger;
}

export type CleanupExecResult = { readonly ok: true } | { readonly ok: false; readonly detail: string };

export function resolveOnlineMachine(machineCode: string, machineCtx: MachineLookupContext): { readonly hcMachineName: string } | null {
  if (machineCode === LOCAL_MACHINE_CODE) return { hcMachineName: LOCAL_MACHINE_CODE };
  const info = machineCtx.byCode.get(machineCode);
  return info !== undefined && info.state === "connected" ? { hcMachineName: info.hcMachineName } : null;
}

const isValidSessionName = (sessionName: string): boolean => sessionName.length > 0 && !/[\s=\p{Cc}]/u.test(sessionName);

export function isSafeCleanupDirPath(dirPath: string): boolean {
  if (!dirPath.startsWith("/") || /\p{Cc}/u.test(dirPath)) return false;
  if (dirPath.split("/").includes("..")) return false;
  const normalized = posix.normalize(dirPath).replace(/\/+$/u, "");
  return normalized.startsWith("/") && normalized.length > 1;
}

/**
 * 传进来的整条路径就是角色目录时，连它旁边的产出目录一起删；别的路径只删它自己。
 * 有一个没删掉就照实报没清完。
 */
export async function execRmRf(deps: CleanupExecDeps, machine: string, dirPath: string): Promise<CleanupExecResult> {
  for (const path of roleDirsToRemove(dirPath)) {
    const removed = await removeOne(deps, machine, path);
    if (!removed.ok) return removed;
  }
  return { ok: true };
}

/** fail-closed：路径不是干净的绝对路径就拒绝，不执行删除。 */
async function removeOne(deps: CleanupExecDeps, machine: string, dirPath: string): Promise<CleanupExecResult> {
  if (!isSafeCleanupDirPath(dirPath)) {
    const detail = "refused unsafe cleanup directory path";
    deps.logger.warn("work_group_reap_rm_unsafe_path", { machine, dirPath, detail });
    return { ok: false, detail };
  }
  try {
    const res = await deps.herdrClient.execOnMachine(buildExecParams(machine, ["rm", "-rf", "--", dirPath], SHORT_GIT_TIMEOUT_SECONDS));
    if (res.timed_out || res.code !== 0) {
      const detail = formatExecFailure("rm -rf", machine, res);
      deps.logger.warn("work_group_reap_rm_failed", { machine, dirPath, detail });
      return { ok: false, detail };
    }
    return { ok: true };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.logger.warn("work_group_reap_rm_failed", { machine, dirPath, error: detail });
    return { ok: false, detail };
  }
}

/** 停掉成员隔离会话（`HC_SESSION=<名> hc server stop`）；会话名带空白、`=` 或控制字符就拒绝。 */
export async function execStopIsolatedSession(
  deps: CleanupExecDeps, machine: string, sessionName: string, logContext: Readonly<Record<string, string>>,
): Promise<CleanupExecResult> {
  if (!isValidSessionName(sessionName)) return { ok: false, detail: "invalid session name" };
  try {
    const argv = ["env", `HC_SESSION=${sessionName}`, "hc", "server", "stop"];
    const res = await deps.herdrClient.execOnMachine(buildExecParams(machine, argv, SHORT_GIT_TIMEOUT_SECONDS));
    if (!res.timed_out && res.code === 0) return { ok: true };
    const detail = formatExecFailure("hc server stop", machine, res);
    deps.logger.warn("work_group_reap_isolated_session_failed", { ...logContext, sessionName, detail });
    return { ok: false, detail };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.logger.warn("work_group_reap_isolated_session_failed", { ...logContext, sessionName, error: detail });
    return { ok: false, detail };
  }
}
