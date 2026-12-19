import type { InstallMethod, InstallReceipt } from "@orca-board/contract";
import { OwnerCopyCollisionError } from "../paths/owner-copy.ts";
import type { PrecheckCommandRunner } from "../release/upgrade-precheck.ts";
import {
  formatOrchestrationModelDiffDetail,
  type OrchestrationTableModelDiff,
} from "../release/upgrade-table-diff.ts";
import type { SharedUpgradeRuntimeHooks } from "./upgrade-resume-coordinator.ts";
import {
  resolveInstalledUpgradeBaseline,
  runAllUpgradePreflights,
  type CombinedPreflightOutcome,
  type ResolveInProcessConfigFn,
} from "./upgrade-flow.ts";
import { createInitialPostStopProgress, runPostStopUpgradeSequence } from "./upgrade-state-machine.ts";

export interface StagedCandidateDescriptor {
  readonly versionId: string;
  readonly releaseSeq: number | null;
  readonly buildId: string;
  readonly method: InstallMethod;
}

export type StagedUpgradeCoordinatorOutcome<TFailure> =
  | {
      readonly ok: true;
      readonly fromVersion: string;
      readonly candidate: StagedCandidateDescriptor;
      readonly backupPath: string | null;
      readonly port: number;
      readonly modelDiff: OrchestrationTableModelDiff;
      readonly warnings: readonly string[];
    }
  | { readonly ok: false; readonly failure: TFailure };

export interface StagedUpgradeCoordinatorParams<TFailure, TService> {
  readonly stagingDir: string;
  readonly installRoot: string;
  readonly configDir: string;
  readonly stateDir: string;
  readonly backupsDir: string;
  readonly dbFile: string;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly orcaHomeOverride?: string;
  readonly portOverride?: string;
  readonly yes: boolean;
  readonly json: boolean;
  readonly receipt: InstallReceipt | null;
  readonly hooks: SharedUpgradeRuntimeHooks<TFailure, TService>;
  readonly stageCandidate: (
    currentSeq: number,
  ) => Promise<
    | { readonly ok: true; readonly candidate: StagedCandidateDescriptor }
    | { readonly ok: false; readonly failure: TFailure }
  >;
  readonly runCommand: PrecheckCommandRunner;
  readonly resolveInProcessConfig: ResolveInProcessConfigFn<TFailure>;
  readonly exportVacuumCopy: (srcDbFile: string, destFile: string) => void;
  readonly fallbackCheckCopy: (
    copyPath: string,
  ) => { readonly ok: true } | { readonly ok: false; readonly detail: string };
  readonly mapPreflightFailure: (
    pre: Exclude<CombinedPreflightOutcome<TFailure>, { readonly ok: true }>,
  ) => TFailure;
  readonly printModelDiffPreview: (changes: string) => void;
  readonly buildDeclinedFailure: () => TFailure;
}

async function invokePostStopSequence<TFailure, TService>(
  params: StagedUpgradeCoordinatorParams<TFailure, TService>,
  fromVersion: string,
  candidate: StagedCandidateDescriptor,
  service: TService,
  previousPid: number | null,
  progress: ReturnType<typeof createInitialPostStopProgress>,
) {
  const { hooks } = params;
  return runPostStopUpgradeSequence({
    stagingDir: params.stagingDir,
    installRoot: params.installRoot,
    stateDir: params.stateDir,
    backupsDir: params.backupsDir,
    dbFile: params.dbFile,
    fromVersion,
    toVersion: candidate.versionId,
    toReleaseSeq: candidate.releaseSeq,
    toBuildId: candidate.buildId,
    installMethod: candidate.method,
    previousPid,
    previousReceipt: params.receipt,
    progress,
    exportDbToTemp: (tmp) => {
      params.exportVacuumCopy(params.dbFile, tmp);
    },
    refreshShims: hooks.refreshShims,
    startAndVerifyNewVersion: async (versionDir) => {
      const started = await hooks.startService(service);
      if (!started.ok) return { ok: false, reason: started.detail };
      return hooks.verifyThreePoint(service, {
        versionDir,
        expectedVersion: candidate.versionId,
        expectedBuildId: candidate.buildId,
        expectedReleaseSeq: candidate.releaseSeq,
        previousPid,
      });
    },
  });
}

async function runProtectedPostStopPhase<TFailure, TService>(
  params: StagedUpgradeCoordinatorParams<TFailure, TService>,
  fromVersion: string,
  candidate: StagedCandidateDescriptor,
  service: TService,
  port: number,
  previousPid: number | null,
  modelDiff: OrchestrationTableModelDiff,
): Promise<StagedUpgradeCoordinatorOutcome<TFailure>> {
  const { hooks } = params;
  const progress = createInitialPostStopProgress();
  try {
    const seqOut = await invokePostStopSequence(
      params, fromVersion, candidate, service, previousPid, progress,
    );
    if (!seqOut.ok) {
      const failure = await hooks.autoRollback({
        service, fromVersion, backupPath: progress.backupPath,
        previousReceipt: params.receipt, restoreOldShims: progress.shimsUpdated,
        missingTarget: false, reason: seqOut.reason,
      });
      return { ok: false, failure };
    }
    return { ok: true, fromVersion, candidate, backupPath: progress.backupPath, port, modelDiff, warnings: seqOut.warnings };
  } catch (err: unknown) {
    if (err instanceof OwnerCopyCollisionError) {
      if (!progress.newServiceStarted && !progress.currentSwitched) {
        await hooks.startService(service);
      }
      throw err;
    }
    const failure = await hooks.recoverPostStopException({ err, service, fromVersion, progress });
    return { ok: false, failure };
  }
}

export async function executeStagedUpgradeCoordinator<TFailure, TService>(
  params: StagedUpgradeCoordinatorParams<TFailure, TService>,
): Promise<StagedUpgradeCoordinatorOutcome<TFailure>> {
  const { hooks } = params;
  const { fromVersion, currentSeq } = await resolveInstalledUpgradeBaseline({
    installRoot: params.installRoot,
    receipt: params.receipt,
    readCurrentMetaSeq: async (curLink) => (await hooks.readMeta(curLink))?.releaseSeq ?? null,
  });
  const staged = await params.stageCandidate(currentSeq);
  if (!staged.ok) return staged;
  const pre = await runAllUpgradePreflights({
    stagingDir: params.stagingDir,
    installRoot: params.installRoot,
    configDir: params.configDir,
    dbFile: params.dbFile,
    homeDir: params.homeDir,
    env: params.env,
    ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}),
    ...(params.portOverride !== undefined ? { portOverride: params.portOverride } : {}),
    runCommand: params.runCommand,
    resolveInProcessConfig: params.resolveInProcessConfig,
    exportVacuumCopy: params.exportVacuumCopy,
    fallbackCheckCopy: params.fallbackCheckCopy,
  });
  if (!pre.ok) return { ok: false, failure: params.mapPreflightFailure(pre) };
  if (!params.yes) {
    if (!params.json && pre.modelDiff.hasChanges) {
      params.printModelDiffPreview(formatOrchestrationModelDiffDetail(pre.modelDiff));
    }
    const fromLabel = fromVersion.length > 0 ? fromVersion : "none";
    if (!(await hooks.confirmPrompt(fromLabel, staged.candidate.versionId))) {
      return { ok: false, failure: params.buildDeclinedFailure() };
    }
  }
  const opened = await hooks.openService(pre.port);
  if (!opened.ok) return opened;
  const stopped = await hooks.stopOldService(opened.service);
  if (!stopped.ok) return stopped;
  return runProtectedPostStopPhase(
    params,
    fromVersion,
    staged.candidate,
    opened.service,
    opened.port,
    stopped.previousPid,
    pre.modelDiff,
  );
}
