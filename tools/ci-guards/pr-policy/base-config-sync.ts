import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  RepoRelativePathSchema,
  compareCodeUnitOrder,
  isEnoentError,
  listGitWorkspaceFiles,
  runCommandBuffer,
} from "../../quality/check-shared.ts";
import { mergeBasePnpmWorkspaceWithPrCatalog } from "./pnpm-workspace-policy.ts";
import {
  classifyProtectedPath,
  type ChangedFileEntry,
  type PackageJsonDiffInput,
  type PnpmWorkspaceDiffInput,
} from "./policy.ts";

const PackageJsonObjectSchema = z.record(z.string(), z.unknown());

export interface SyncBaseConfigResult {
  readonly restoredProtectedFiles: readonly string[];
  readonly removedExtraProtectedFiles: readonly string[];
  readonly syncedPackageJsonScripts: readonly string[];
  readonly syncedPnpmWorkspace: boolean;
}

export async function ensureGitCommitAvailable(
  cwd: string,
  commitRef: string,
): Promise<void> {
  try {
    await runCommandBuffer("git", ["cat-file", "-e", `${commitRef}^{commit}`], cwd);
    return;
  } catch (err: unknown) {
    if (err instanceof Error && err.message.length === 0) {
      throw err;
    }
  }
  await runCommandBuffer("git", ["fetch", "--no-tags", "origin", commitRef], cwd);
}

export async function resolveMergeBase(
  cwd: string,
  baseRef: string,
  headRef: string,
): Promise<string> {
  const out = await runCommandBuffer("git", ["merge-base", baseRef, headRef], cwd);
  const sha = new TextDecoder("utf-8", { fatal: true }).decode(out).trim();
  if (sha.length < 7) {
    throw new Error(`无法解析 ${baseRef} 与 ${headRef} 的合并基准提交`);
  }
  return sha;
}

export async function listGitDiffChangedFiles(
  cwd: string,
  baseSha: string,
  headSha: string,
): Promise<readonly ChangedFileEntry[]> {
  const out = await runCommandBuffer(
    "git",
    ["diff", "--no-renames", "--name-status", "-z", baseSha, headSha],
    cwd,
  );
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(out);
  const tokens = decoded.split("\0");
  const entries: ChangedFileEntry[] = [];

  for (let idx = 0; idx + 1 < tokens.length; idx += 2) {
    const rawStatus = tokens[idx];
    const rawPath = tokens[idx + 1];
    if (
      rawStatus === undefined ||
      rawStatus.length === 0 ||
      rawPath === undefined ||
      rawPath.length === 0
    ) {
      continue;
    }
    const path = RepoRelativePathSchema.parse(rawPath);
    const code = rawStatus[0];
    const status: ChangedFileEntry["status"] =
      code === "A" ? "added" : code === "D" ? "deleted" : "modified";
    entries.push({ path, status });
  }
  return entries;
}

async function readGitBlobText(
  cwd: string,
  rev: string,
  filePath: string,
): Promise<string | null> {
  const validatedPath = RepoRelativePathSchema.parse(filePath);
  try {
    const out = await runCommandBuffer(
      "git",
      ["cat-file", "-p", `${rev}:${validatedPath}`],
      cwd,
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(out);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("Not a valid object name") ||
      msg.includes("does not exist") ||
      msg.includes("exists on disk, but not in")
    ) {
      return null;
    }
    throw err;
  }
}

export async function collectLocalPackageJsonDiffs(params: {
  readonly cwd: string;
  readonly mergeBaseSha: string;
  readonly headSha: string;
  readonly changedFiles: readonly ChangedFileEntry[];
}): Promise<ReadonlyMap<string, PackageJsonDiffInput>> {
  const diffs = new Map<string, PackageJsonDiffInput>();
  for (const entry of params.changedFiles) {
    if (classifyProtectedPath(entry.path).kind !== "package-json-scripts") {
      continue;
    }
    const [baseContent, headContent] = await Promise.all([
      entry.status === "added"
        ? Promise.resolve(null)
        : readGitBlobText(params.cwd, params.mergeBaseSha, entry.path),
      entry.status === "deleted"
        ? Promise.resolve(null)
        : readGitBlobText(params.cwd, params.headSha, entry.path),
    ]);
    diffs.set(entry.path, { path: entry.path, baseContent, headContent });
  }
  return diffs;
}

export async function collectLocalPnpmWorkspaceDiff(params: {
  readonly cwd: string;
  readonly mergeBaseSha: string;
  readonly headSha: string;
  readonly changedFiles: readonly ChangedFileEntry[];
}): Promise<PnpmWorkspaceDiffInput | null> {
  const entry = params.changedFiles.find((f) => f.path === "pnpm-workspace.yaml");
  if (entry === undefined) {
    return null;
  }
  const [baseContent, headContent] = await Promise.all([
    entry.status === "added"
      ? Promise.resolve(null)
      : readGitBlobText(params.cwd, params.mergeBaseSha, "pnpm-workspace.yaml"),
    entry.status === "deleted"
      ? Promise.resolve(null)
      : readGitBlobText(params.cwd, params.headSha, "pnpm-workspace.yaml"),
  ]);
  return { baseContent, headContent };
}

async function listTreeFilesAtRev(
  cwd: string,
  rev: string,
): Promise<readonly string[]> {
  const out = await runCommandBuffer(
    "git",
    ["ls-tree", "-r", "--name-only", "-z", rev],
    cwd,
  );
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(out);
  return decoded
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => RepoRelativePathSchema.parse(entry))
    .sort(compareCodeUnitOrder);
}

async function syncSinglePackageJsonScripts(params: {
  readonly cwd: string;
  readonly baseSha: string;
  readonly filePath: string;
}): Promise<boolean> {
  const fullPath = join(params.cwd, params.filePath);
  let workingRaw: string;
  try {
    workingRaw = await readFile(fullPath, "utf8");
  } catch (err: unknown) {
    if (isEnoentError(err)) {
      return false;
    }
    throw err;
  }

  const workingObj = parseJson(workingRaw, PackageJsonObjectSchema);
  const baseRaw = await readGitBlobText(params.cwd, params.baseSha, params.filePath);
  const baseObj = baseRaw === null ? null : parseJson(baseRaw, PackageJsonObjectSchema);

  const nextObj: Record<string, unknown> = { ...workingObj };
  const restoreField = (key: string): void => {
    const baseVal = baseObj?.[key];
    if (baseVal === undefined) {
      Reflect.deleteProperty(nextObj, key);
    } else {
      nextObj[key] = baseVal;
    }
  };
  for (const key of [
    "scripts",
    "pnpm",
    "overrides",
    "resolutions",
    "bundledDependencies",
    "bundleDependencies",
  ]) {
    restoreField(key);
  }

  const nextRaw = `${JSON.stringify(nextObj, null, 2)}\n`;
  if (nextRaw === workingRaw) {
    return false;
  }
  await writeFile(fullPath, nextRaw, "utf8");
  return true;
}

async function syncPnpmWorkspaceFile(cwd: string, baseSha: string): Promise<boolean> {
  const baseContent = await readGitBlobText(cwd, baseSha, "pnpm-workspace.yaml");
  if (baseContent === null) {
    return false;
  }
  const fullPath = join(cwd, "pnpm-workspace.yaml");
  let workingContent: string | null = null;
  try {
    workingContent = await readFile(fullPath, "utf8");
  } catch (err: unknown) {
    if (!isEnoentError(err)) {
      throw err;
    }
  }
  const merged = mergeBasePnpmWorkspaceWithPrCatalog({ baseContent, workingContent });
  if (merged === workingContent) {
    return false;
  }
  await writeFile(fullPath, merged, "utf8");
  return true;
}

/**
 * 将主干（baseSha）的受保护整文件（含根 package.json）、tools/、子包 package.json 的 scripts/pnpm
 * 与 pnpm-workspace.yaml 非 catalog 及已有 catalog 条目同步到当前工作目录，
 * 同时保留 PR 对子包依赖及合法新增精确版本 catalog 条目的改动。
 */
export async function syncBaseProtectedConfigs(params: {
  readonly cwd: string;
  readonly baseSha: string;
}): Promise<SyncBaseConfigResult> {
  const [baseFiles, workspaceFiles] = await Promise.all([
    listTreeFilesAtRev(params.cwd, params.baseSha),
    listGitWorkspaceFiles(params.cwd),
  ]);

  const baseFullProtected = baseFiles.filter(
    (filePath) => classifyProtectedPath(filePath).kind === "full",
  );
  const baseFullSet = new Set(baseFullProtected);

  const extraProtected = workspaceFiles.filter(
    (filePath) =>
      classifyProtectedPath(filePath).kind === "full" && !baseFullSet.has(filePath),
  );
  for (const extraPath of extraProtected) {
    await rm(join(params.cwd, extraPath), { force: true });
  }
  if (baseFullProtected.length > 0) {
    await runCommandBuffer(
      "git",
      ["checkout", params.baseSha, "--", ...baseFullProtected],
      params.cwd,
    );
  }

  const workspacePkgPaths = [
    ...new Set(
      [...baseFiles, ...workspaceFiles].filter(
        (filePath) =>
          classifyProtectedPath(filePath).kind === "package-json-scripts",
      ),
    ),
  ].sort(compareCodeUnitOrder);

  const syncedPackageJsonScripts: string[] = [];
  for (const pkgPath of workspacePkgPaths) {
    const changed = await syncSinglePackageJsonScripts({
      cwd: params.cwd,
      baseSha: params.baseSha,
      filePath: pkgPath,
    });
    if (changed) {
      syncedPackageJsonScripts.push(pkgPath);
    }
  }

  const syncedPnpmWorkspace = await syncPnpmWorkspaceFile(params.cwd, params.baseSha);
  return {
    restoredProtectedFiles: baseFullProtected,
    removedExtraProtectedFiles: extraProtected,
    syncedPackageJsonScripts,
    syncedPnpmWorkspace,
  };
}
