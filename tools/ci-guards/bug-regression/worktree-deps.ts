import type { Dirent } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readlink,
  rm,
  symlink,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { formatUnknownError } from "../../quality/check-shared.ts";
import {
  collectWorkspacePackageJsonPaths,
  extractMainPnpmLockDocument,
  inspectDonorEligibility,
  isMissingPathError,
} from "./worktree-deps-match.ts";

export { extractMainPnpmLockDocument };

const SKIPPED_NM_ENTRIES: ReadonlySet<string> = new Set([
  ".vite",
  ".vite-temp",
  ".vitest-cache",
  ".cache",
  ".pnpm-workspace-state-v1.json",
]);

const DIRECT_DIR_LINK_ENTRIES: ReadonlySet<string> = new Set([".pnpm", ".bin"]);
const DIR_SYMLINK_TYPE = process.platform === "win32" ? "junction" : "dir";

function resolveWorktreeSymlinkTarget(params: {
  readonly donorRoot: string;
  readonly worktreeDir: string;
  readonly srcEntryPath: string;
  readonly dstEntryPath: string;
  readonly rawLinkTarget: string;
}): string {
  const resolvedInDonor = resolve(dirname(params.srcEntryPath), params.rawLinkTarget);
  const relFromDonor = relative(params.donorRoot, resolvedInDonor);
  const isInsideDonorWorkspace =
    relFromDonor.length > 0 &&
    !relFromDonor.startsWith("..") &&
    !isAbsolute(relFromDonor) &&
    !relFromDonor.split(/[/\\]/u).includes("node_modules");

  if (isInsideDonorWorkspace) {
    return relative(dirname(params.dstEntryPath), join(params.worktreeDir, relFromDonor));
  }
  return isAbsolute(params.rawLinkTarget) ? resolvedInDonor : params.rawLinkTarget;
}

async function linkPackageEntry(params: {
  readonly donorRoot: string;
  readonly worktreeDir: string;
  readonly srcEntryPath: string;
  readonly dstEntryPath: string;
  readonly entry: Dirent;
}): Promise<void> {
  if (params.entry.isSymbolicLink()) {
    const rawLinkTarget = await readlink(params.srcEntryPath);
    const nextTarget = resolveWorktreeSymlinkTarget({
      donorRoot: params.donorRoot,
      worktreeDir: params.worktreeDir,
      srcEntryPath: params.srcEntryPath,
      dstEntryPath: params.dstEntryPath,
      rawLinkTarget,
    });
    await symlink(nextTarget, params.dstEntryPath);
    return;
  }
  if (params.entry.isDirectory()) {
    await symlink(params.srcEntryPath, params.dstEntryPath, DIR_SYMLINK_TYPE);
  }
}

async function linkScopedNamespaceDir(params: {
  readonly donorRoot: string;
  readonly worktreeDir: string;
  readonly srcScopeDir: string;
  readonly dstScopeDir: string;
}): Promise<void> {
  await mkdir(params.dstScopeDir, { recursive: true });
  const scopedEntries = await readdir(params.srcScopeDir, { withFileTypes: true });
  for (const sub of scopedEntries) {
    await linkPackageEntry({
      donorRoot: params.donorRoot,
      worktreeDir: params.worktreeDir,
      srcEntryPath: join(params.srcScopeDir, sub.name),
      dstEntryPath: join(params.dstScopeDir, sub.name),
      entry: sub,
    });
  }
}

async function linkSingleNmEntry(params: {
  readonly donorRoot: string;
  readonly worktreeDir: string;
  readonly donorNmDir: string;
  readonly targetNmDir: string;
  readonly entry: Dirent;
}): Promise<void> {
  const { entry } = params;
  if (SKIPPED_NM_ENTRIES.has(entry.name)) {
    return;
  }
  const srcPath = join(params.donorNmDir, entry.name);
  const dstPath = join(params.targetNmDir, entry.name);
  if (DIRECT_DIR_LINK_ENTRIES.has(entry.name)) {
    await symlink(srcPath, dstPath, DIR_SYMLINK_TYPE);
    return;
  }
  if (entry.isDirectory() && entry.name.startsWith("@")) {
    await linkScopedNamespaceDir({
      donorRoot: params.donorRoot,
      worktreeDir: params.worktreeDir,
      srcScopeDir: srcPath,
      dstScopeDir: dstPath,
    });
    return;
  }
  if (entry.isFile() && entry.name === ".modules.yaml") {
    await copyFile(srcPath, dstPath);
    return;
  }
  await linkPackageEntry({
    donorRoot: params.donorRoot,
    worktreeDir: params.worktreeDir,
    srcEntryPath: srcPath,
    dstEntryPath: dstPath,
    entry,
  });
}

async function linkImporterNodeModules(
  donorRoot: string,
  worktreeDir: string,
  importerRelDir: string,
): Promise<void> {
  const relNmDir = importerRelDir === "." ? "node_modules" : join(importerRelDir, "node_modules");
  const donorNmDir = join(donorRoot, relNmDir);
  let entries: Dirent[];
  try {
    entries = await readdir(donorNmDir, { withFileTypes: true });
  } catch (err: unknown) {
    if (isMissingPathError(err)) {
      return;
    }
    throw err;
  }
  const targetNmDir = join(worktreeDir, relNmDir);
  await mkdir(targetNmDir, { recursive: true });
  for (const entry of entries) {
    await linkSingleNmEntry({ donorRoot, worktreeDir, donorNmDir, targetNmDir, entry });
  }
}

async function unlinkDirectSymlinksInDir(dirPath: string): Promise<void> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      await unlink(entryPath);
    } else if (entry.isDirectory() && entry.name.startsWith("@")) {
      await unlinkDirectSymlinksInDir(entryPath);
    }
  }
}

async function unlinkShallowSymlinksInNodeModules(nmDir: string): Promise<void> {
  let stats;
  try {
    stats = await lstat(nmDir);
  } catch (err: unknown) {
    if (isMissingPathError(err)) {
      return;
    }
    throw err;
  }
  if (stats.isSymbolicLink()) {
    await unlink(nmDir);
    return;
  }
  if (stats.isDirectory()) {
    await unlinkDirectSymlinksInDir(nmDir);
    await rm(nmDir, { recursive: true, force: true });
  }
}

/**
 * 先逐一 unlink 临时工作树 node_modules 骨架中的符号链接（绝不递归穿透到宿主检出目录 .pnpm），再移除空骨架目录。
 */
export async function unlinkReusableWorktreeNodeModules(
  worktreeDir: string,
): Promise<void> {
  let pkgPaths: readonly string[];
  try {
    pkgPaths = await collectWorkspacePackageJsonPaths(worktreeDir);
  } catch (err: unknown) {
    if (isMissingPathError(err)) {
      return;
    }
    throw err;
  }
  for (const relPkgPath of pkgPaths) {
    const importerDir = dirname(relPkgPath);
    const nmDir =
      importerDir === "."
        ? join(worktreeDir, "node_modules")
        : join(worktreeDir, importerDir, "node_modules");
    await unlinkShallowSymlinksInNodeModules(nmDir);
  }
}

async function tryLinkFromDonor(
  donorRoot: string,
  worktreeDir: string,
  importerDirs: readonly string[],
): Promise<{ readonly linked: true } | { readonly linked: false; readonly reason: string }> {
  try {
    await Promise.all(
      importerDirs.map((dir) => linkImporterNodeModules(donorRoot, worktreeDir, dir)),
    );
    return { linked: true };
  } catch (err: unknown) {
    await unlinkReusableWorktreeNodeModules(worktreeDir);
    return { linked: false, reason: formatUnknownError(err) };
  }
}

/**
 * 当候选宿主检出目录已安装依赖且锁文件、pnpm-workspace.yaml 与全部 package.json 与旧代码完全一致时，
 * 为临时工作树建立隔离的 node_modules 符号链接骨架（仓内子包仍指向旧代码自身）。
 */
export async function tryPrepareReusableWorktreeDeps(params: {
  readonly worktreeDir: string;
  readonly candidateDonorRoots: readonly string[];
}): Promise<boolean> {
  const uniqueDonors = [...new Set(params.candidateDonorRoots.map((dir) => resolve(dir)))];
  for (const donorRoot of uniqueDonors) {
    const inspection = await inspectDonorEligibility(donorRoot, params.worktreeDir);
    if (!inspection.ok) {
      continue;
    }
    const outcome = await tryLinkFromDonor(donorRoot, params.worktreeDir, inspection.importerDirs);
    if (outcome.linked) {
      return true;
    }
    process.stderr.write(`复用宿主 node_modules 骨架失败，回退至完整安装：${outcome.reason}\n`);
    return false;
  }
  return false;
}
