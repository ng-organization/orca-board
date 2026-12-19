import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InstallReceipt } from "@orca-board/contract";
import { OwnerCopyCollisionError } from "../paths/owner-copy.ts";
import { writeInstallReceiptAtomic } from "../release/install-receipt.ts";
import {
  pickPreRollbackBackupName,
  writeAtomicSqliteBackupFile,
} from "../release/upgrade-backup-rotation.ts";
import { clearUpgradeState, writeUpgradeStateAtomic } from "../release/upgrade-lock-state.ts";
import {
  resolvePrevalidatedRollbackPlan,
  type ManualRollbackPlan,
  type RollbackPlanErrorReason,
} from "../release/upgrade-runtime.ts";
import { preparePostStopBackupAndVersionMove } from "../release/upgrade-table-diff.ts";
import { replaceSymlinkAtomic } from "../tar/tar-gz-fs.ts";
import { restoreFileBytesRemovingSqliteSidecars } from "./atomic-fs.ts";

export interface PostStopUpgradeProgress {
  backupPath: string | null;
  stateWritten: boolean;
  currentSwitched: boolean;
  shimsUpdated: boolean;
  newServiceStarted: boolean;
}

export function createInitialPostStopProgress(): PostStopUpgradeProgress {
  return {
    backupPath: null,
    stateWritten: false,
    currentSwitched: false,
    shimsUpdated: false,
    newServiceStarted: false,
  };
}

export type PreviousReleaseRecoveryOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly step: "stop_failed"; readonly stopDetail: string }
  | {
      readonly ok: false;
      readonly step: "restart_failed";
      readonly hasRestartDetail: boolean;
      readonly restartDetail: string;
    };

export interface PreviousReleaseRecoveryParams {
  readonly installRoot: string;
  readonly stateDir: string;
  readonly dbFile: string;
  readonly fromVersion: string;
  readonly backupPath: string | null;
  readonly previousReceipt: InstallReceipt | null;
  readonly stopRunningFirst: boolean;
  readonly revertCurrentLink: boolean;
  readonly restoreOldShims: boolean;
  readonly clearStateOnRecovery: boolean;
  readonly stopService: () => Promise<
    { readonly ok: true } | { readonly ok: false; readonly detail: string }
  >;
  readonly refreshOldShims: (oldVersionDir: string) => Promise<void>;
  readonly restartAndCheckHealth: () => Promise<{
    readonly startedOk: boolean;
    readonly startDetail: string;
    readonly healthy: boolean;
  }>;
}

async function revertPreviousVersionDiskState(params: PreviousReleaseRecoveryParams): Promise<void> {
  if (params.fromVersion.length === 0) return;
  if (params.revertCurrentLink) {
    await replaceSymlinkAtomic(
      join(params.installRoot, "current"),
      join("versions", params.fromVersion),
    );
    if (params.previousReceipt !== null) {
      await writeInstallReceiptAtomic(params.installRoot, params.previousReceipt);
    }
  }
  if (params.restoreOldShims) {
    await params.refreshOldShims(join(params.installRoot, "versions", params.fromVersion));
  }
}

export async function runPreviousReleaseRecoverySequence(
  params: PreviousReleaseRecoveryParams,
): Promise<PreviousReleaseRecoveryOutcome> {
  if (params.stopRunningFirst) {
    const stopRes = await params.stopService();
    if (!stopRes.ok) return { ok: false, step: "stop_failed", stopDetail: stopRes.detail };
    if (params.backupPath !== null && existsSync(params.backupPath)) {
      restoreFileBytesRemovingSqliteSidecars(params.backupPath, params.dbFile);
    }
  }
  await revertPreviousVersionDiskState(params);
  const restarted = await params.restartAndCheckHealth();
  if (!restarted.startedOk || !restarted.healthy) {
    return {
      ok: false,
      step: "restart_failed",
      hasRestartDetail: !restarted.startedOk,
      restartDetail: restarted.startDetail,
    };
  }
  if (params.clearStateOnRecovery) clearUpgradeState(params.stateDir);
  return { ok: true };
}

export async function runPostStopUpgradeSequence(
  params: Omit<Parameters<typeof preparePostStopBackupAndVersionMove>[0], "onBackupReady" | "onStateWritten"> & {
    readonly progress: PostStopUpgradeProgress;
    readonly refreshShims: (
      newVersionDir: string,
    ) => Promise<{ readonly changed: boolean; readonly warnings: readonly string[] }>;
    readonly startAndVerifyNewVersion: (
      newVersionDir: string,
    ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  },
): Promise<
  | { readonly ok: true; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly reason: string }
> {
  const { progress } = params;
  const { newVersionDir, baseState } = await preparePostStopBackupAndVersionMove({
    stagingDir: params.stagingDir,
    installRoot: params.installRoot,
    stateDir: params.stateDir,
    backupsDir: params.backupsDir,
    dbFile: params.dbFile,
    fromVersion: params.fromVersion,
    toVersion: params.toVersion,
    toReleaseSeq: params.toReleaseSeq,
    toBuildId: params.toBuildId,
    installMethod: params.installMethod,
    previousPid: params.previousPid,
    previousReceipt: params.previousReceipt,
    exportDbToTemp: params.exportDbToTemp,
    onBackupReady: (bp) => {
      progress.backupPath = bp;
    },
    onStateWritten: () => {
      progress.stateWritten = true;
    },
  });
  const shimRes = await params.refreshShims(newVersionDir);
  progress.shimsUpdated = shimRes.changed;
  writeUpgradeStateAtomic(params.stateDir, { ...baseState, phase: "starting" });
  await replaceSymlinkAtomic(
    join(params.installRoot, "current"),
    join("versions", params.toVersion),
  );
  progress.currentSwitched = true;
  progress.newServiceStarted = true;
  const verified = await params.startAndVerifyNewVersion(newVersionDir);
  return verified.ok ? { ok: true, warnings: shimRes.warnings } : verified;
}

export type LockedRollbackSequenceOutcome =
  | { readonly ok: true; readonly targetLabel: string; readonly preRollbackPath: string }
  | { readonly ok: false; readonly step: "plan_invalid"; readonly reason: RollbackPlanErrorReason }
  | { readonly ok: false; readonly step: "stop_failed"; readonly detail: string }
  | { readonly ok: false; readonly step: "pre_backup_failed"; readonly detail: string }
  | { readonly ok: false; readonly step: "restart_failed"; readonly detail: string }
  | {
      readonly ok: false;
      readonly step: "health_failed";
      readonly healthy: boolean;
      readonly expectedVersion: string | null;
      readonly expectedBuildId: string | null;
      readonly actualVersion: string | null;
      readonly actualBuildId: string | null;
    };

export interface LockedManualRollbackParams {
  readonly planArgs: Parameters<typeof resolvePrevalidatedRollbackPlan>[0];
  readonly backupsDir: string;
  readonly stopService: () => Promise<
    { readonly ok: true } | { readonly ok: false; readonly detail: string }
  >;
  readonly exportPreBackupToTemp: (tmpPath: string) => void;
  readonly applySwitch: (plan: ManualRollbackPlan) => Promise<{
    readonly targetLabel: string;
    readonly expectedVersion: string | null;
    readonly expectedBuildId: string | null;
  }>;
  readonly restartOldService: () => Promise<
    { readonly ok: true } | { readonly ok: false; readonly detail: string }
  >;
  readonly probeHealth: () => Promise<{
    readonly healthy: boolean;
    readonly releaseVersion: string | null;
    readonly buildId: string | null;
  }>;
}

async function capturePreRollbackSnapshotOrAbort(
  params: LockedManualRollbackParams,
): Promise<{ readonly ok: true; readonly path: string } | { readonly ok: false; readonly detail: string }> {
  if (!existsSync(params.planArgs.dbFile)) return { ok: true, path: "none" };
  try {
    const path = writeAtomicSqliteBackupFile({
      backupsDir: params.backupsDir,
      fileName: pickPreRollbackBackupName(params.backupsDir),
      exportToTempPath: params.exportPreBackupToTemp,
    });
    return { ok: true, path };
  } catch (err: unknown) {
    if (err instanceof OwnerCopyCollisionError) throw err;
    await params.restartOldService();
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function runLockedManualRollbackSequence(
  params: LockedManualRollbackParams,
): Promise<LockedRollbackSequenceOutcome> {
  const lockedPlan = await resolvePrevalidatedRollbackPlan(params.planArgs);
  if (!lockedPlan.ok) return { ok: false, step: "plan_invalid", reason: lockedPlan.reason };
  const stopRes = await params.stopService();
  if (!stopRes.ok) return { ok: false, step: "stop_failed", detail: stopRes.detail };
  const snapRes = await capturePreRollbackSnapshotOrAbort(params);
  if (!snapRes.ok) return { ok: false, step: "pre_backup_failed", detail: snapRes.detail };
  if (lockedPlan.plan.backupPath !== null) {
    restoreFileBytesRemovingSqliteSidecars(lockedPlan.plan.backupPath, params.planArgs.dbFile);
  }
  const switched = await params.applySwitch(lockedPlan.plan);
  const restarted = await params.restartOldService();
  if (!restarted.ok) return { ok: false, step: "restart_failed", detail: restarted.detail };
  const h = await params.probeHealth();
  const verBad = switched.expectedVersion !== null && h.releaseVersion !== switched.expectedVersion;
  const buildBad = switched.expectedBuildId !== null && h.buildId !== switched.expectedBuildId;
  if (!h.healthy || verBad || buildBad) {
    return {
      ok: false,
      step: "health_failed",
      healthy: h.healthy,
      expectedVersion: switched.expectedVersion,
      expectedBuildId: switched.expectedBuildId,
      actualVersion: h.releaseVersion,
      actualBuildId: h.buildId,
    };
  }
  clearUpgradeState(params.planArgs.stateDir);
  return { ok: true, targetLabel: switched.targetLabel, preRollbackPath: snapRes.path };
}

export type PreLockRollbackCheckOutcome =
  | { readonly ok: true; readonly targetLabel: string }
  | { readonly ok: false; readonly kind: "confirm_required" }
  | { readonly ok: false; readonly kind: "declined" }
  | { readonly ok: false; readonly kind: "external_pm"; readonly reason: string }
  | { readonly ok: false; readonly kind: "plan_invalid"; readonly reason: RollbackPlanErrorReason };

export async function validatePreLockManualRollback(params: {
  readonly yes: boolean;
  readonly isInteractiveTty: boolean;
  readonly installRoot: string;
  readonly launcherFile: string;
  readonly execPath: string;
  readonly planArgs: Parameters<typeof resolvePrevalidatedRollbackPlan>[0];
  readonly confirmRollback: (targetLabel: string) => Promise<boolean>;
}): Promise<PreLockRollbackCheckOutcome> {
  if (!params.yes && !params.isInteractiveTty) return { ok: false, kind: "confirm_required" };
  const { detectExternalPackageManager, readInstallReceipt } = await import(
    "../release/install-receipt.ts"
  );
  const receiptRes = await readInstallReceipt(params.installRoot);
  const ext = detectExternalPackageManager({
    receipt: receiptRes.ok ? receiptRes.receipt : null,
    installRoot: params.installRoot,
    launcherPath: params.launcherFile,
    execPath: params.execPath,
  });
  if (ext.external) return { ok: false, kind: "external_pm", reason: ext.reason ?? "external" };
  const prePlan = await resolvePrevalidatedRollbackPlan(params.planArgs);
  if (!prePlan.ok) return { ok: false, kind: "plan_invalid", reason: prePlan.reason };
  const targetLabel =
    prePlan.plan.kind === "version" ? prePlan.plan.targetVersion : prePlan.plan.serviceBackupDir;
  if (!params.yes && !(await params.confirmRollback(targetLabel))) {
    return { ok: false, kind: "declined" };
  }
  return { ok: true, targetLabel };
}
