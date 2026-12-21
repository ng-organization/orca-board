import { DEFAULT_SIDE_CONCLUSION_MARKER, LOCAL_MACHINE_CODE } from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";
import { SHORT_GIT_TIMEOUT_SECONDS, buildExecParams } from "./work-group-worktree-helpers.ts";

const MS_PER_SECOND = 1_000;

export interface SideAutoCloseDeps {
  readonly herdrClient: Pick<HerdrClientPort, "execOnMachine" | "readFile">;
  readonly herdrDispatch: Pick<HerdrDispatchPort, "killTerminal" | "removeTerminal">;
  readonly logger: ServerLogger;
}

interface SideTarget {
  readonly terminal: HerdrTerminal;
  readonly outputFile: string;
  readonly marker: string;
  readonly machine: string;
}

/** 结论文件路径必须是干净的绝对路径：不带控制字符、不含 `..`（也就不可能被当成命令选项）。 */
function isSafeOutputPath(path: string): boolean {
  return path.startsWith("/") && !/\p{Cc}/u.test(path) && !path.split("/").includes("..");
}

function resolveSideTarget(terminal: HerdrTerminal, machineCtx: MachineLookupContext): SideTarget | null {
  const outputFile = terminal.labels["orca.side.output"];
  if (terminal.state !== "live" || terminal.labels["orca.side"] !== "1" || outputFile === undefined || !isSafeOutputPath(outputFile)) return null;
  const resolved = resolveTerminalRef(terminal.address, machineCtx);
  if (resolved.isOffline) return null;
  const slash = resolved.address.indexOf("/");
  const marker = terminal.labels["orca.side.marker"]?.trim();
  return {
    terminal, outputFile,
    marker: marker !== undefined && marker.length > 0 ? marker : DEFAULT_SIDE_CONCLUSION_MARKER,
    machine: slash > 0 ? resolved.address.slice(0, slash) : LOCAL_MACHINE_CODE,
  };
}

async function runStat(deps: SideAutoCloseDeps, machine: string, flags: readonly string[], path: string): Promise<number | null> {
  const res = await deps.herdrClient.execOnMachine(buildExecParams(machine, ["stat", ...flags, path], SHORT_GIT_TIMEOUT_SECONDS));
  if (res.timed_out || res.code !== 0) return null;
  const seconds = Number(res.stdout.toString("utf8").trim());
  return Number.isInteger(seconds) && seconds >= 0 ? seconds * MS_PER_SECOND : null;
}

/** 文件修改时间（毫秒）；文件不存在或读不出来返回 null。先试 GNU stat，再试 BSD/macOS stat。 */
async function readMtimeMs(deps: SideAutoCloseDeps, machine: string, path: string): Promise<number | null> {
  return (await runStat(deps, machine, ["-c", "%Y"], path)) ?? (await runStat(deps, machine, ["-f", "%m"], path));
}

function lastNonEmptyLine(text: string): string | null {
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  return lines[lines.length - 1] ?? null;
}

/** 只有「文件比终端启动得晚」且「最后一行非空行恰好是结束标记」才算写完。 */
async function isSideConclusionDone(deps: SideAutoCloseDeps, target: SideTarget): Promise<boolean> {
  const mtimeMs = await readMtimeMs(deps, target.machine, target.outputFile);
  if (mtimeMs === null || mtimeMs <= target.terminal.created_ms) return false;
  const file = await deps.herdrClient.readFile?.({
    path: target.outputFile, ...(target.machine === LOCAL_MACHINE_CODE ? {} : { on: target.machine }),
  });
  return file !== undefined && lastNonEmptyLine(file.text) === target.marker;
}

async function closeIfDone(deps: SideAutoCloseDeps, target: SideTarget): Promise<void> {
  try {
    if (!(await isSideConclusionDone(deps, target))) return;
    await stopMemberTerminal(deps.herdrDispatch, target.terminal.address);
    deps.logger.info("side_terminal_auto_closed", { terminal: target.terminal.address, outputFile: target.outputFile });
  } catch (err: unknown) {
    deps.logger.warn("side_terminal_auto_close_failed", {
      terminal: target.terminal.address, error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 巡检时顺带关掉已写完结论的旁活终端；任何一个出错只记日志，不影响其他终端和整轮巡检。 */
export async function closeFinishedSideTerminals(
  deps: SideAutoCloseDeps, terminals: readonly HerdrTerminal[], machineCtx: MachineLookupContext,
): Promise<void> {
  for (const terminal of terminals) {
    const target = resolveSideTarget(terminal, machineCtx);
    if (target !== null) await closeIfDone(deps, target);
  }
}
