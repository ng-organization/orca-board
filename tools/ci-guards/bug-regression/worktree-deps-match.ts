import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  compareCodeUnitOrder,
  formatUnknownError,
  isEnoentError,
} from "../../quality/check-shared.ts";

const SKIPPED_SCAN_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "dist",
  "coverage",
  ".scratch",
]);

export type DonorInspectionResult =
  | { readonly ok: true; readonly importerDirs: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/**
 * 提取 pnpm-lock.yaml 中的主依赖锁文档（兼容 pnpm v12 多文档 `---` 头与单文档格式）。
 */
export function extractMainPnpmLockDocument(rawLockfile: string): string {
  const normalized = rawLockfile.replaceAll("\r\n", "\n");
  const splitMarker = "\n---\n";
  const splitIdx = normalized.lastIndexOf(splitMarker);
  if (splitIdx !== -1) {
    return normalized.slice(splitIdx + splitMarker.length);
  }
  return normalized.startsWith("---\n") ? normalized.slice(4) : normalized;
}

export function isMissingPathError(err: unknown): boolean {
  if (isEnoentError(err)) {
    return true;
  }
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    err.code === "ENOTDIR"
  );
}

async function readOptionalUtf8(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if (isMissingPathError(err)) {
      return null;
    }
    throw err;
  }
}

function areNormalizedTextsEqual(a: string | null, b: string | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.replaceAll("\r\n", "\n") === b.replaceAll("\r\n", "\n");
}

function joinRelativeChild(parentRel: string, name: string): string {
  return parentRel.length === 0 ? name : `${parentRel}/${name}`;
}

async function scanPackageJsonPathsInDir(
  rootDir: string,
  currentRelDir: string,
  results: string[],
): Promise<void> {
  const currentAbs = currentRelDir.length === 0 ? rootDir : join(rootDir, currentRelDir);
  const entries = await readdir(currentAbs, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && !SKIPPED_SCAN_DIRS.has(entry.name)) {
      await scanPackageJsonPathsInDir(rootDir, joinRelativeChild(currentRelDir, entry.name), results);
    } else if (entry.isFile() && entry.name === "package.json") {
      results.push(joinRelativeChild(currentRelDir, "package.json"));
    }
  }
}

export async function collectWorkspacePackageJsonPaths(
  rootDir: string,
): Promise<readonly string[]> {
  const found: string[] = [];
  await scanPackageJsonPathsInDir(rootDir, "", found);
  return found.sort(compareCodeUnitOrder);
}

async function doManifestFilesMatch(
  donorRoot: string,
  worktreeDir: string,
): Promise<boolean> {
  const [wtLock, donorLock, installedLock, modulesYaml, wtWs, donorWs, wtNpmrc, donorNpmrc] =
    await Promise.all([
      readOptionalUtf8(join(worktreeDir, "pnpm-lock.yaml")),
      readOptionalUtf8(join(donorRoot, "pnpm-lock.yaml")),
      readOptionalUtf8(join(donorRoot, "node_modules", ".pnpm", "lock.yaml")),
      readOptionalUtf8(join(donorRoot, "node_modules", ".modules.yaml")),
      readOptionalUtf8(join(worktreeDir, "pnpm-workspace.yaml")),
      readOptionalUtf8(join(donorRoot, "pnpm-workspace.yaml")),
      readOptionalUtf8(join(worktreeDir, ".npmrc")),
      readOptionalUtf8(join(donorRoot, ".npmrc")),
    ]);

  if (
    wtLock === null ||
    donorLock === null ||
    installedLock === null ||
    modulesYaml === null ||
    wtWs === null ||
    donorWs === null
  ) {
    return false;
  }
  const manifestsEqual =
    areNormalizedTextsEqual(wtLock, donorLock) &&
    areNormalizedTextsEqual(wtWs, donorWs) &&
    areNormalizedTextsEqual(wtNpmrc, donorNpmrc);
  if (!manifestsEqual) {
    return false;
  }
  return extractMainPnpmLockDocument(wtLock) === extractMainPnpmLockDocument(installedLock);
}

async function doAllPackageJsonsMatch(
  donorRoot: string,
  worktreeDir: string,
  pkgPaths: readonly string[],
): Promise<boolean> {
  const checks = await Promise.all(
    pkgPaths.map(async (relPath) => {
      const [wtPkg, donorPkg] = await Promise.all([
        readOptionalUtf8(join(worktreeDir, relPath)),
        readOptionalUtf8(join(donorRoot, relPath)),
      ]);
      return wtPkg !== null && areNormalizedTextsEqual(wtPkg, donorPkg);
    }),
  );
  return checks.every(Boolean);
}

export async function inspectDonorEligibility(
  donorRoot: string,
  worktreeDir: string,
): Promise<DonorInspectionResult> {
  if (resolve(donorRoot) === resolve(worktreeDir)) {
    return { ok: false, reason: "same_directory" };
  }
  try {
    if (!(await doManifestFilesMatch(donorRoot, worktreeDir))) {
      return { ok: false, reason: "manifest_mismatch" };
    }
    const [wtPkgPaths, donorPkgPaths] = await Promise.all([
      collectWorkspacePackageJsonPaths(worktreeDir),
      collectWorkspacePackageJsonPaths(donorRoot),
    ]);
    const sameList =
      wtPkgPaths.length > 0 &&
      wtPkgPaths.length === donorPkgPaths.length &&
      wtPkgPaths.every((p, idx) => p === donorPkgPaths[idx]);
    if (!sameList || !(await doAllPackageJsonsMatch(donorRoot, worktreeDir, wtPkgPaths))) {
      return { ok: false, reason: "package_json_mismatch" };
    }
    return { ok: true, importerDirs: wtPkgPaths.map((p) => dirname(p)) };
  } catch (err: unknown) {
    if (isMissingPathError(err)) {
      return { ok: false, reason: "missing_donor_path" };
    }
    return { ok: false, reason: formatUnknownError(err) };
  }
}
