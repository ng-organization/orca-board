import { dirname } from "node:path";
import {
  computeSnapshotDigest,
  lockSnapshotReadonly,
  unlockTreeWritable,
  verifySnapshotReadonlyPermissions,
} from "@orca-board/host-runtime";
import { REINSTALL_SHIMS_HINT } from "../git-push/shim-config.ts";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

export {
  computeSnapshotDigest,
  lockSnapshotReadonly,
  unlockTreeWritable,
  verifySnapshotReadonlyPermissions,
};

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
