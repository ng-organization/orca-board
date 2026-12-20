import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, posix } from "node:path";
import type { InstallMethod, InstallReceipt } from "@orca-board/contract";
import { parse as parseToml } from "smol-toml";
import { CLAUDE_STATUSLINE_WRAPPER_BIN_NAME } from "../paths/install-locations.ts";
import { assertNotOwnerCopyInIsolatedRun } from "../paths/owner-copy.ts";
import { writeInstallReceiptAtomic } from "./install-receipt.ts";
import {
  moveStagedVersionIntoVersionsAtomic,
  pickUpgradeBeforeBackupName,
  rotateUpgradeBeforeBackups,
  writeAtomicSqliteBackupFile,
} from "./upgrade-backup-rotation.ts";
import {
  clearUpgradeState,
  writeUpgradeStateAtomic,
  type UpgradeStateRecord,
} from "./upgrade-lock-state.ts";
import { buildVerifiedUpgradeReceipt } from "./upgrade-runtime.ts";

export interface OrchestrationModelRoleChange {
  readonly roleId: string;
  readonly fromModel: string | null;
  readonly toModel: string | null;
}

export interface OrchestrationTableModelDiff {
  readonly hasChanges: boolean;
  readonly addedModels: readonly string[];
  readonly removedModels: readonly string[];
  readonly roleChanges: readonly OrchestrationModelRoleChange[];
}

export interface OldVersionCleanupPlan {
  readonly deleteIds: readonly string[];
  readonly skippedReferencedIds: readonly string[];
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractOrchestrationRoleModels(
  tomlText: string | null | undefined,
): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  if (tomlText === null || tomlText === undefined || tomlText.trim().length === 0) {
    return result;
  }
  const parsed: unknown = parseToml(tomlText);
  if (!isPlainRecord(parsed)) return result;
  const roles = parsed["roles"];
  if (!isPlainRecord(roles)) return result;
  for (const [roleId, row] of Object.entries(roles)) {
    if (!isPlainRecord(row)) continue;
    const model = row["model"];
    if (typeof model === "string" && model.trim().length > 0) {
      result.set(roleId, model.trim());
    }
  }
  return result;
}

export function diffOrchestrationTableModels(
  oldTomlText: string | null | undefined,
  newTomlText: string | null | undefined,
): OrchestrationTableModelDiff {
  const oldRoles = extractOrchestrationRoleModels(oldTomlText);
  const newRoles = extractOrchestrationRoleModels(newTomlText);
  const allRoleIds = [...new Set([...oldRoles.keys(), ...newRoles.keys()])].sort();

  const roleChanges: OrchestrationModelRoleChange[] = [];
  for (const roleId of allRoleIds) {
    const fromModel = oldRoles.get(roleId) ?? null;
    const toModel = newRoles.get(roleId) ?? null;
    if (fromModel !== toModel) {
      roleChanges.push({ roleId, fromModel, toModel });
    }
  }

  const oldModelSet = new Set(oldRoles.values());
  const newModelSet = new Set(newRoles.values());
  const addedModels = [...newModelSet].filter((m) => !oldModelSet.has(m)).sort();
  const removedModels = [...oldModelSet].filter((m) => !newModelSet.has(m)).sort();

  return {
    hasChanges: roleChanges.length > 0 || addedModels.length > 0 || removedModels.length > 0,
    addedModels,
    removedModels,
    roleChanges,
  };
}

export function formatOrchestrationModelDiffDetail(diff: OrchestrationTableModelDiff): string {
  const parts = [
    ...diff.roleChanges.map((c) => `${c.roleId}: ${c.fromModel ?? "none"} -> ${c.toModel ?? "removed"}`),
    ...(diff.addedModels.length > 0 ? [`+${diff.addedModels.join(",")}`] : []),
    ...(diff.removedModels.length > 0 ? [`-${diff.removedModels.join(",")}`] : []),
  ];
  return parts.join("; ");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function collectPatternCaptures(text: string, pattern: RegExp, target: Set<string>): void {
  for (const match of text.matchAll(pattern)) {
    const captured = match[1];
    if (captured !== undefined && captured.length > 0) target.add(captured);
  }
}

export function scanShimReferencedVersionIds(
  shimContents: readonly string[],
  installRoot?: string | null,
): ReadonlySet<string> {
  const referenced = new Set<string>();
  const trimmedRoot = installRoot?.trim() ?? "";
  const normalizedRoot = posix.normalize(trimmedRoot.replaceAll("\\", "/")).replace(/\/+$/u, "");
  const scopedPattern =
    trimmedRoot.length > 0
      ? new RegExp(`${escapeRegExp(normalizedRoot)}/versions/([^/'"\\s]+)/`, "gu")
      : null;
  const genericPattern = /\/versions\/([^/'"\s]+)\//gu;

  for (const raw of shimContents) {
    const normalizedText = raw.replaceAll("\\", "/");
    if (scopedPattern !== null) collectPatternCaptures(normalizedText, scopedPattern, referenced);
    collectPatternCaptures(normalizedText, genericPattern, referenced);
  }
  return referenced;
}

export function planOldVersionCleanup(options: {
  readonly availableVersionIds: readonly string[];
  readonly keepVersionIds: readonly string[];
  readonly shimContents: readonly string[];
  readonly installRoot?: string | null;
}): OldVersionCleanupPlan {
  const keepSet = new Set(options.keepVersionIds.filter((id) => id.length > 0));
  const referenced = scanShimReferencedVersionIds(options.shimContents, options.installRoot);
  const deleteIds: string[] = [];
  const skippedReferencedIds: string[] = [];

  for (const id of [...options.availableVersionIds].sort()) {
    if (id.startsWith(".") || keepSet.has(id)) continue;
    if (referenced.has(id)) skippedReferencedIds.push(id);
    else deleteIds.push(id);
  }
  return { deleteIds, skippedReferencedIds };
}

export function pruneOldVersionDirectories(options: {
  readonly installRoot: string;
  readonly binDir: string;
  readonly keepVersionIds: readonly string[];
}): OldVersionCleanupPlan {
  const versionsRoot = join(options.installRoot, "versions");
  if (!existsSync(versionsRoot)) return { deleteIds: [], skippedReferencedIds: [] };
  const shimContents = ["git", "gh", CLAUDE_STATUSLINE_WRAPPER_BIN_NAME]
    .map((bin) => join(options.binDir, bin))
    .filter((p) => existsSync(p))
    .map((p) => readFileSync(p, "utf8"));
  const plan = planOldVersionCleanup({
    availableVersionIds: readdirSync(versionsRoot),
    keepVersionIds: options.keepVersionIds,
    shimContents,
    installRoot: options.installRoot,
  });
  for (const delId of plan.deleteIds) {
    const target = join(versionsRoot, delId);
    assertNotOwnerCopyInIsolatedRun({ dirs: [target] });
    rmSync(target, { recursive: true, force: true });
  }
  return plan;
}

export async function preparePostStopBackupAndVersionMove(params: {
  readonly stagingDir: string;
  readonly installRoot: string;
  readonly stateDir: string;
  readonly backupsDir: string;
  readonly dbFile: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly toReleaseSeq: number | null;
  readonly toBuildId: string;
  readonly installMethod: InstallMethod;
  readonly previousPid: number | null;
  readonly previousReceipt: InstallReceipt | null;
  readonly exportDbToTemp: (tmpPath: string) => void;
  readonly onBackupReady: (backupPath: string | null) => void;
  readonly onStateWritten: () => void;
}): Promise<{ readonly newVersionDir: string; readonly baseState: Omit<UpgradeStateRecord, "phase"> }> {
  const backupLabel = params.fromVersion.length > 0 ? params.fromVersion : "current";
  const backupPath = existsSync(params.dbFile)
    ? writeAtomicSqliteBackupFile({
        backupsDir: params.backupsDir,
        fileName: pickUpgradeBeforeBackupName(params.backupsDir, backupLabel),
        exportToTempPath: params.exportDbToTemp,
      })
    : null;
  params.onBackupReady(backupPath);
  const baseState: Omit<UpgradeStateRecord, "phase"> = {
    fromVersion: params.fromVersion,
    toVersion: params.toVersion,
    toReleaseSeq: params.toReleaseSeq,
    toBuildId: params.toBuildId,
    installMethod: params.installMethod,
    backupPath,
    previousPid: params.previousPid,
    previousReceipt: params.previousReceipt,
    startedAt: new Date().toISOString(),
  };
  writeUpgradeStateAtomic(params.stateDir, { ...baseState, phase: "backed_up" });
  params.onStateWritten();
  if (backupPath !== null) {
    await rotateUpgradeBeforeBackups({
      backupsDir: params.backupsDir,
      stateDir: params.stateDir,
      installRoot: params.installRoot,
      extraProtectedPaths: [backupPath],
    });
  }
  const newVersionDir = moveStagedVersionIntoVersionsAtomic(
    params.stagingDir,
    params.installRoot,
    params.toVersion,
  );
  return { newVersionDir, baseState };
}

export async function commitVerifiedUpgradeDiskState(params: {
  readonly installRoot: string;
  readonly binDir: string;
  readonly stateDir: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly toSeq: number | null;
  readonly toBuildId: string;
  readonly method: InstallMethod;
  readonly backupPath: string | null;
  readonly previousReceipt: InstallReceipt | null;
  readonly modelDiff: OrchestrationTableModelDiff | null;
}): Promise<{
  readonly receipt: InstallReceipt;
  readonly skippedReferencedIds: readonly string[];
  readonly modelDiffChanges: string | null;
}> {
  const receipt = buildVerifiedUpgradeReceipt({
    method: params.method,
    fromVersion: params.fromVersion,
    toVersion: params.toVersion,
    toSeq: params.toSeq,
    toBuildId: params.toBuildId,
    backupPath: params.backupPath,
    previousReceipt: params.previousReceipt,
  });
  await writeInstallReceiptAtomic(params.installRoot, receipt);
  clearUpgradeState(params.stateDir);
  const pruned = pruneOldVersionDirectories({
    installRoot: params.installRoot,
    binDir: params.binDir,
    keepVersionIds: [params.toVersion, params.fromVersion],
  });
  const modelDiffChanges =
    params.modelDiff?.hasChanges === true
      ? formatOrchestrationModelDiffDetail(params.modelDiff)
      : null;
  return { receipt, skippedReferencedIds: pruned.skippedReferencedIds, modelDiffChanges };
}
