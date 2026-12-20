import { lstat, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import {
  canonicalizePath,
  resolveDefaultAppDirs,
  resolveEffectiveHomeDir,
  resolveInstallPaths,
  resolveLegacyShimsInstallDir,
  resolveShimsInstallDir,
  type DefaultAppDirs,
} from "@orca-board/host-runtime";
import { formatUnknownError, isEnoentError } from "../../quality/check-shared.ts";
import { shellSingleQuote } from "./shim-installer-render.ts";
import { unlockTreeWritable } from "./shim-integrity.ts";

export type LegacyMigrationOutcome =
  | { readonly status: "none" }
  | { readonly status: "migrated"; readonly legacyDir: string }
  | { readonly status: "deferred_custom_bin_dir"; readonly legacyDir: string };

export interface ResolvedInstallLocationPlan {
  readonly homeDir: string;
  readonly binDir: string;
  readonly isDefaultBinDir: boolean;
  readonly installDir: string;
  readonly legacyInstallDir: string;
}

function isSameOrInsideDir(candidate: string, ancestor: string): boolean {
  if (candidate === ancestor) return true;
  if (ancestor === sep) return candidate.startsWith(sep);
  return candidate.startsWith(`${ancestor}${sep}`);
}

function resolveOptionalDir(raw: string | undefined, cwd: string): string | null {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) return null;
  return resolve(cwd, trimmed);
}

function assertInstallDirNotInOrcaDefaultDirs(params: {
  readonly installDir: string;
  readonly accountShimsDir: string;
  readonly defaultAppDirs: DefaultAppDirs;
}): void {
  const canonicalInstall = canonicalizePath(params.installDir);
  const forbidden: readonly (readonly [string, string])[] = [
    ["配置目录", params.defaultAppDirs.configDir],
    ["数据目录", params.defaultAppDirs.dataDir],
    ["状态目录", params.defaultAppDirs.stateDir],
  ];
  for (const [label, ownerDir] of forbidden) {
    const canonicalOwner = canonicalizePath(ownerDir);
    if (isSameOrInsideDir(canonicalInstall, canonicalOwner)) {
      throw new Error(
        `拒绝将防泄露替身安装到 orca-board 默认${label}内（${params.installDir} 命中 ${ownerDir}）；请改用账号级默认位置：${params.accountShimsDir}（或不传 --install-dir）。`,
      );
    }
  }
}

export function resolveInstallLocationPlan(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly binDir?: string;
  readonly installDir?: string;
}): ResolvedInstallLocationPlan {
  const homeDir = resolveEffectiveHomeDir(params.env);
  const installPaths = resolveInstallPaths({ env: params.env, homeDir });
  const accountShimsDir = resolveShimsInstallDir({ env: params.env });
  const legacyInstallDir = resolveLegacyShimsInstallDir({ env: params.env });
  const defaultAppDirs = resolveDefaultAppDirs({ env: params.env });

  const explicitBinDir = resolveOptionalDir(params.binDir, params.cwd);
  const binDir = explicitBinDir ?? installPaths.binDir;
  const isDefaultBinDir =
    !installPaths.isolated &&
    (explicitBinDir === null ||
      canonicalizePath(binDir) === canonicalizePath(installPaths.binDir));
  const explicitInstallDir = resolveOptionalDir(params.installDir, params.cwd);
  const installDir = explicitInstallDir ?? installPaths.shimsDir;

  assertInstallDirNotInOrcaDefaultDirs({ installDir, accountShimsDir, defaultAppDirs });
  return { homeDir, binDir, isDefaultBinDir, installDir, legacyInstallDir };
}

async function legacyEntryExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (err: unknown) {
    if (isEnoentError(err)) return false;
    if (err instanceof Error && "code" in err && err.code === "ENOTDIR") return false;
    throw err;
  }
}

export async function migrateLegacyShimsIfNeeded(params: {
  readonly legacyDir: string;
  readonly installDir: string;
  readonly isDefaultBinDir: boolean;
}): Promise<LegacyMigrationOutcome> {
  if (!(await legacyEntryExists(params.legacyDir))) {
    return { status: "none" };
  }
  if (!params.isDefaultBinDir) {
    return { status: "deferred_custom_bin_dir", legacyDir: params.legacyDir };
  }
  try {
    await unlockTreeWritable(params.legacyDir);
    await rm(params.legacyDir, { recursive: true, force: true });
  } catch (err: unknown) {
    const quoted = shellSingleQuote(params.legacyDir);
    throw new Error(
      `新版本替身已安装到 ${params.installDir} 且启动文件已切换生效，但自动清理旧位置失败（${params.legacyDir}：${formatUnknownError(err)}）。请检查目录权限后手动删除旧位置：chmod -R u+w ${quoted} && rm -rf ${quoted}`,
      { cause: err },
    );
  }
  return { status: "migrated", legacyDir: params.legacyDir };
}
