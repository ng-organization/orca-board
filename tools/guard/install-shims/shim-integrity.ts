import { dirname } from "node:path";
import {
  computeSnapshotDigest as computeSharedSnapshotDigest,
  lockSnapshotReadonly as lockSharedSnapshotReadonly,
  unlockTreeWritable,
  verifySnapshotReadonlyPermissions,
  type SnapshotDigestResult,
  type SnapshotIntegrityMessages,
} from "@orca-board/host-runtime";
import { REINSTALL_SHIMS_HINT } from "../git-push/shim-config.ts";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

const ZH_SNAPSHOT_MESSAGES: SnapshotIntegrityMessages = {
  disallowedSymlink: (rel) => `快照目录包含非法符号链接：${rel}`,
  disallowedFileType: (rel) => `快照目录包含非法文件类型：${rel}`,
  notRegularDirectory: "快照路径不是普通目录",
  readFailed: (detail) => `读取快照目录失败（${detail}）`,
  missingRequiredFile: (req) => `快照缺少核心文件：${req}`,
};

export {
  unlockTreeWritable,
  verifySnapshotReadonlyPermissions,
};

export function computeSnapshotDigest(
  releaseDir: string,
  options?: { readonly requireManifest?: boolean },
): Promise<SnapshotDigestResult> {
  return computeSharedSnapshotDigest(releaseDir, {
    ...options,
    messages: ZH_SNAPSHOT_MESSAGES,
  });
}

export function lockSnapshotReadonly(releaseDir: string): Promise<void> {
  return lockSharedSnapshotReadonly(releaseDir, ZH_SNAPSHOT_MESSAGES);
}

export async function verifyRuntimeSnapshotIntegrity(params: {
  readonly scriptPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<string | null> {
  if (!params.scriptPath.endsWith(".mjs")) {
    return null;
  }
  const expectedDigest = params.env["ORCA_BOARD_SHIM_DIGEST"]?.trim();
  if (expectedDigest === undefined || !SHA256_HEX_RE.test(expectedDigest)) {
    return `防泄露替身快照完整性校验失败：缺少有效的 ORCA_BOARD_SHIM_DIGEST 摘要。${REINSTALL_SHIMS_HINT}`;
  }
  const actual = await computeSnapshotDigest(dirname(params.scriptPath));
  if (!actual.ok) {
    return `防泄露替身快照完整性校验失败：${actual.reason}。${REINSTALL_SHIMS_HINT}`;
  }
  if (actual.digest !== expectedDigest) {
    return `防泄露替身快照完整性校验失败：快照文件已被改动或损坏（摘要不匹配）。${REINSTALL_SHIMS_HINT}`;
  }
  return null;
}
