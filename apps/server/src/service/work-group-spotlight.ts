import { posix } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { isSafeCleanupDirPath } from "./work-group-cleanup-exec.ts";
import { MAC_OS_NAME, buildExecParams, formatExecFailure, isLocalMac, shownPath } from "./work-group-worktree-helpers.ts";

/** 目录里有这个文件，macOS 的 Spotlight 就不索引它。 */
const SPOTLIGHT_MARKER_FILENAME = ".metadata_never_index";
const MARKER_TIMEOUT_SECONDS = 15;
/** 远端把「是不是 macOS」和「写标记」合成一次命令，少一趟往返；uname 失败时以它的退出码结束。 */
const REMOTE_MARKER_SCRIPT = `os=$(uname -s) || exit; [ "$os" != ${MAC_OS_NAME} ] || touch -- "$1"`;

export interface SpotlightMarkerDeps {
  readonly client: Pick<HerdrClientPort, "execOnMachine">;
  readonly logger?: Pick<ServerLogger, "warn">;
}

function warnSpotlightMarkerFailed(
  deps: SpotlightMarkerDeps,
  machine: string,
  dirPath: string,
  reason: string,
): void {
  deps.logger?.warn("work_group_spotlight_marker_failed", { machine, dirPath: shownPath(dirPath), reason });
}

async function execSpotlightMarker(
  deps: SpotlightMarkerDeps,
  machine: string,
  dirPath: string,
  argv: readonly string[],
): Promise<void> {
  try {
    const res = await deps.client.execOnMachine(buildExecParams(machine, argv, MARKER_TIMEOUT_SECONDS));
    if (res.timed_out || res.code !== 0) {
      warnSpotlightMarkerFailed(deps, machine, dirPath, formatExecFailure("write spotlight marker", machine, res));
    }
  } catch (err: unknown) {
    warnSpotlightMarkerFailed(deps, machine, dirPath, failureCode(err));
  }
}

/**
 * 已知目标机器是 macOS 时，直接经 argv `touch -- <dirPath>/.metadata_never_index` 写标记（不起 shell）。
 * 只是省索引开销，所以从不抛错：路径不干净就不执行命令，写不成就记一条 warn。
 */
export async function writeSpotlightMarkerKnownMac(
  deps: SpotlightMarkerDeps,
  machine: string,
  dirPath: string,
): Promise<void> {
  if (!isSafeCleanupDirPath(dirPath)) {
    warnSpotlightMarkerFailed(deps, machine, dirPath, "refused unsafe directory path");
    return;
  }
  const markerPath = posix.join(dirPath, SPOTLIGHT_MARKER_FILENAME);
  await execSpotlightMarker(deps, machine, dirPath, ["touch", "--", markerPath]);
}

/**
 * 目标机器是 macOS 时，在 dirPath 里放一个空的 `.metadata_never_index`；已经有就不动内容。
 * 只是省索引开销，所以从不抛错：路径不干净就不执行命令，写不成就记一条 warn。
 */
export async function writeSpotlightMarkerOnMac(
  deps: SpotlightMarkerDeps,
  machine: string,
  dirPath: string,
): Promise<void> {
  if (!isSafeCleanupDirPath(dirPath)) {
    warnSpotlightMarkerFailed(deps, machine, dirPath, "refused unsafe directory path");
    return;
  }
  const isLocal = machine === LOCAL_MACHINE_CODE;
  if (isLocal && !isLocalMac()) return;
  const markerPath = posix.join(dirPath, SPOTLIGHT_MARKER_FILENAME);
  const argv = isLocal ? ["touch", "--", markerPath] : ["sh", "-c", REMOTE_MARKER_SCRIPT, "sh", markerPath];
  await execSpotlightMarker(deps, machine, dirPath, argv);
}
