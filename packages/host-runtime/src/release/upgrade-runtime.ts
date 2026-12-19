import { existsSync, readlinkSync } from "node:fs";
import { basename, join } from "node:path";
import type { InstallMethod, InstallReceipt } from "@orca-board/contract";
import { isReadableRegularFile } from "../files/exclusive-pid-lock.ts";
import { readInstallReceipt } from "./install-receipt.ts";
import {
  UPGRADE_LOCK_FILE_NAME,
  hasUpgradeStateFile,
  readUpgradeState,
  type UpgradeStateRecord,
} from "./upgrade-lock-state.ts";

export function computeHighestOfficialReleaseSeq(params: {
  readonly candidateSeq?: number | null;
  readonly installedMetaSeq?: number | null;
  readonly receipt?: InstallReceipt | null;
}): number {
  return Math.max(
    0,
    params.candidateSeq ?? 0,
    params.installedMetaSeq ?? 0,
    params.receipt?.releaseSeq ?? 0,
    params.receipt?.lastOfficialReleaseSeq ?? 0,
  );
}

export function buildVerifiedUpgradeReceipt(params: {
  readonly method: InstallMethod;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly toSeq: number | null;
  readonly toBuildId: string;
  readonly backupPath: string | null;
  readonly previousReceipt: InstallReceipt | null;
  readonly installedAt?: string;
}): InstallReceipt {
  const highestOfficial = computeHighestOfficialReleaseSeq({
    candidateSeq: params.toSeq,
    receipt: params.previousReceipt,
  });
  return {
    installMethod: params.method,
    version: params.toVersion,
    releaseSeq: params.toSeq,
    buildId: params.toBuildId,
    installedAt: params.installedAt ?? new Date().toISOString(),
    ...(highestOfficial > 0 ? { lastOfficialReleaseSeq: highestOfficial } : {}),
    ...(params.fromVersion.length > 0 && params.fromVersion !== params.toVersion
      ? { previousVersion: params.fromVersion }
      : {}),
    ...(params.backupPath !== null ? { previousBackupPath: params.backupPath } : {}),
    ...(params.previousReceipt?.sourceRepo !== undefined
      ? { sourceRepo: params.previousReceipt.sourceRepo }
      : {}),
    ...(params.previousReceipt?.launcherPath !== undefined
      ? { launcherPath: params.previousReceipt.launcherPath }
      : {}),
  };
}

export function buildAdoptRollbackReceipt(r: InstallReceipt): InstallReceipt {
  return {
    installMethod: r.installMethod,
    version: r.version,
    releaseSeq: r.releaseSeq,
    buildId: r.buildId,
    installedAt: r.installedAt,
    ...(r.lastOfficialReleaseSeq !== undefined
      ? { lastOfficialReleaseSeq: r.lastOfficialReleaseSeq }
      : {}),
    ...(r.previousVersion !== undefined ? { previousVersion: r.previousVersion } : {}),
    ...(r.sourceRepo !== undefined ? { sourceRepo: r.sourceRepo } : {}),
    ...(r.launcherPath !== undefined ? { launcherPath: r.launcherPath } : {}),
  };
}

export function buildVersionRollbackReceipt(params: {
  readonly targetVersion: string;
  readonly seq: number | null;
  readonly buildId: string;
  readonly restoredReceipt: InstallReceipt | null;
  readonly currentReceipt: InstallReceipt | null;
}): InstallReceipt {
  if (params.restoredReceipt !== null) return params.restoredReceipt;
  const highestOfficial = computeHighestOfficialReleaseSeq({
    candidateSeq: params.seq,
    receipt: params.currentReceipt,
  });
  const prevMethod = params.currentReceipt?.installMethod;
  const method: InstallMethod =
    params.seq === null
      ? "checkout"
      : prevMethod === "checkout"
        ? "official-script"
        : (prevMethod ?? "official-script");
  return {
    installMethod: method,
    version: params.targetVersion,
    releaseSeq: params.seq,
    buildId: params.buildId.length > 0 ? params.buildId : params.targetVersion,
    installedAt: new Date().toISOString(),
    ...(highestOfficial > 0 ? { lastOfficialReleaseSeq: highestOfficial } : {}),
    ...(params.currentReceipt?.sourceRepo !== undefined
      ? { sourceRepo: params.currentReceipt.sourceRepo }
      : {}),
    ...(params.currentReceipt?.launcherPath !== undefined
      ? { launcherPath: params.currentReceipt.launcherPath }
      : {}),
  };
}

export type ManualRollbackPlan =
  | {
      readonly kind: "version";
      readonly source: "upgrade_state" | "receipt";
      readonly targetVersion: string;
      readonly targetVersionDir: string;
      readonly backupPath: string | null;
      readonly restoredReceipt: InstallReceipt | null;
      readonly currentReceipt: InstallReceipt | null;
    }
  | {
      readonly kind: "adopt_service";
      readonly source: "receipt";
      readonly serviceBackupDir: string;
      readonly backupPath: string | null;
      readonly currentReceipt: InstallReceipt;
    };

export type RollbackPlanErrorReason =
  | { readonly code: "invalid_upgrade_state"; readonly detail: string }
  | { readonly code: "no_previous_recorded" }
  | { readonly code: "receipt_invalid"; readonly detail: string }
  | { readonly code: "target_dir_missing"; readonly target: string }
  | { readonly code: "service_backup_missing"; readonly target: string }
  | { readonly code: "db_backup_missing"; readonly target: string };

function verifyRollbackBackupReadable(
  dbFile: string,
  backupPath: string | null,
): RollbackPlanErrorReason | null {
  if (backupPath !== null) {
    return isReadableRegularFile(backupPath)
      ? null
      : { code: "db_backup_missing", target: backupPath };
  }
  return existsSync(dbFile) ? { code: "db_backup_missing", target: dbFile } : null;
}

function buildVersionRollbackPlan(params: {
  readonly source: "upgrade_state" | "receipt";
  readonly targetVersion: string;
  readonly backupPath: string | null;
  readonly restoredReceipt: InstallReceipt | null;
  readonly currentReceipt: InstallReceipt | null;
  readonly installRoot: string;
  readonly dbFile: string;
}):
  | { readonly ok: true; readonly plan: ManualRollbackPlan }
  | { readonly ok: false; readonly reason: RollbackPlanErrorReason } {
  const trimmed = params.targetVersion.trim();
  if (trimmed.length === 0) return { ok: false, reason: { code: "no_previous_recorded" } };
  const targetDir = join(params.installRoot, "versions", trimmed);
  if (!existsSync(targetDir)) return { ok: false, reason: { code: "target_dir_missing", target: targetDir } };
  const dbErr = verifyRollbackBackupReadable(params.dbFile, params.backupPath);
  if (dbErr !== null) return { ok: false, reason: dbErr };
  return {
    ok: true,
    plan: {
      kind: "version",
      source: params.source,
      targetVersion: trimmed,
      targetVersionDir: targetDir,
      backupPath: params.backupPath,
      restoredReceipt: params.restoredReceipt,
      currentReceipt: params.currentReceipt,
    },
  };
}

function validateStateRollbackPlan(
  st: UpgradeStateRecord,
  currentReceipt: InstallReceipt | null,
  params: { readonly installRoot: string; readonly dbFile: string },
):
  | { readonly ok: true; readonly plan: ManualRollbackPlan }
  | { readonly ok: false; readonly reason: RollbackPlanErrorReason } {
  return buildVersionRollbackPlan({
    source: "upgrade_state",
    targetVersion: st.fromVersion,
    backupPath: st.backupPath ?? null,
    restoredReceipt: st.previousReceipt ?? null,
    currentReceipt: st.previousReceipt ?? currentReceipt,
    installRoot: params.installRoot,
    dbFile: params.dbFile,
  });
}

async function buildAdoptServiceRollbackPlan(params: {
  readonly receipt: InstallReceipt;
  readonly serviceBackupDir: string;
  readonly dbFile: string;
  readonly platform: "linux" | "darwin";
  readonly readServiceFileIfExists: (path: string) => Promise<string | null>;
}): Promise<
  | { readonly ok: true; readonly plan: ManualRollbackPlan }
  | { readonly ok: false; readonly reason: RollbackPlanErrorReason }
> {
  const unitFile = join(
    params.serviceBackupDir,
    params.platform === "darwin" ? "service.plist" : "service.unit",
  );
  if ((await params.readServiceFileIfExists(unitFile)) === null) {
    return { ok: false, reason: { code: "service_backup_missing", target: unitFile } };
  }
  const dbErr = verifyRollbackBackupReadable(params.dbFile, params.receipt.previousBackupPath ?? null);
  if (dbErr !== null) return { ok: false, reason: dbErr };
  return {
    ok: true,
    plan: {
      kind: "adopt_service",
      source: "receipt",
      serviceBackupDir: params.serviceBackupDir,
      backupPath: params.receipt.previousBackupPath ?? null,
      currentReceipt: params.receipt,
    },
  };
}

export async function resolvePrevalidatedRollbackPlan(params: {
  readonly installRoot: string;
  readonly stateDir: string;
  readonly dbFile: string;
  readonly platform: "linux" | "darwin";
  readonly readServiceFileIfExists: (path: string) => Promise<string | null>;
}): Promise<
  | { readonly ok: true; readonly plan: ManualRollbackPlan }
  | { readonly ok: false; readonly reason: RollbackPlanErrorReason }
> {
  const receiptRes = await readInstallReceipt(params.installRoot);
  const currentReceipt = receiptRes.ok ? receiptRes.receipt : null;
  if (hasUpgradeStateFile(params.stateDir)) {
    const stateRes = await readUpgradeState(params.stateDir);
    if (!stateRes.ok) return { ok: false, reason: { code: "invalid_upgrade_state", detail: stateRes.detail } };
    return validateStateRollbackPlan(stateRes.state, currentReceipt, params);
  }
  if (!receiptRes.ok) {
    const reason: RollbackPlanErrorReason =
      receiptRes.kind === "missing"
        ? { code: "no_previous_recorded" }
        : { code: "receipt_invalid", detail: receiptRes.detail };
    return { ok: false, reason };
  }
  const receipt = receiptRes.receipt;
  if (receipt.previousServiceBackup !== undefined) {
    return buildAdoptServiceRollbackPlan({
      receipt,
      serviceBackupDir: receipt.previousServiceBackup,
      dbFile: params.dbFile,
      platform: params.platform,
      readServiceFileIfExists: params.readServiceFileIfExists,
    });
  }
  return buildVersionRollbackPlan({
    source: "receipt",
    targetVersion: receipt.previousVersion ?? "",
    backupPath: receipt.previousBackupPath ?? null,
    restoredReceipt: null,
    currentReceipt: receipt,
    installRoot: params.installRoot,
    dbFile: params.dbFile,
  });
}

export function readCurrentLinkVersionId(installRoot: string): string {
  const curLink = join(installRoot, "current");
  return existsSync(curLink) ? basename(readlinkSync(curLink)) : "";
}

export const STATE_LOCK_BASENAME_SET: ReadonlySet<string> = new Set([UPGRADE_LOCK_FILE_NAME]);
