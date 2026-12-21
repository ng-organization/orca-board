import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InstallMethod, InstallReceipt } from "@orca-board/contract";
import {
  acquireUpgradeLock, applyRollbackSwitchWithCallbacks, commitVerifiedUpgradeDiskState,
  refreshClaudeStatuslineIfManaged, resolveInstallPaths, resolvePrevalidatedRollbackPlan,
  resolveRuntimePaths, runLockedManualRollbackSequence, runPreviousReleaseRecoverySequence,
  validatePreLockManualRollback, type OrchestrationTableModelDiff,
  type PostStopUpgradeProgress, type PreviousReleaseRecoveryOutcome,
  type PreviousReleaseRecoveryParams,
  type ResolvedInstallPaths, type ResolvedRuntimePaths,
} from "@orca-board/host-runtime";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";
import {
  CLI_DETAIL_I18N_KEYS, describeLockedRollbackFailure,
  describePreLockRollbackFailure, describeRecoveryFailure, type CliFailure,
} from "../shared/messages.ts";
import { stopInstalledService } from "../system-service/service-command.ts";
import { parseSystemdUnitEnvironmentFile } from "../system-service/service-installed.ts";
import { probeServerHealth } from "../system-service/service-platform.ts";
import type { ServicePlatform } from "../system-service/service-spec.ts";
import type { ServiceOpContext } from "../system-service/service-types.ts";
import {
  buildReleaseFailure, deriveVersionDirBuildId,
  exportReadOnlySqliteVacuum, readInstalledReleaseMetadata,
} from "./artifact-verify.ts";
import {
  buildReleaseServiceOpContext, checkAdapterProcessAlive, startOrRestartInstalledService,
} from "./extract.ts";
import { collectPostUpgradeTailscaleIssues, refreshShimsFromVersionDir } from "../config/setup-checks.ts";
import type { ReleaseBuiltinContext } from "./setup-command.ts";

interface CliRecoveryParams extends Omit<
  PreviousReleaseRecoveryParams,
  "installRoot" | "stopService" | "refreshOldShims" | "restartAndCheckHealth"
> {
  readonly opCtx: ServiceOpContext;
  readonly installPaths: ResolvedInstallPaths;
  readonly ctx: ReleaseBuiltinContext;
}

function runCliRecovery(params: CliRecoveryParams): Promise<PreviousReleaseRecoveryOutcome> {
  const { opCtx, installPaths, ctx } = params;
  return runPreviousReleaseRecoverySequence({
    installRoot: installPaths.installRoot, stateDir: params.stateDir, dbFile: params.dbFile,
    fromVersion: params.fromVersion, backupPath: params.backupPath, previousReceipt: params.previousReceipt,
    stopRunningFirst: params.stopRunningFirst, revertCurrentLink: params.revertCurrentLink,
    restoreOldShims: params.restoreOldShims, clearStateOnRecovery: params.clearStateOnRecovery,
    stopService: () => stopInstalledService(opCtx),
    refreshOldShims: async (versionDir) => {
      await refreshShimsFromVersionDir({
        versionDir, installPaths, env: ctx.env, homeDir: ctx.homeDir,
        adapter: ctx.adapter, translator: ctx.translator, writeStderr: ctx.writeStderr,
      });
    },
    restartAndCheckHealth: async () => {
      const r = await startOrRestartInstalledService(opCtx, { preserveExistingPlist: true });
      const healthy = r.ok && (await probeServerHealth(opCtx.baseUrl, opCtx.adapter.fetchImpl)).ok;
      return { startedOk: r.ok, startDetail: r.ok ? "" : r.detail, healthy };
    },
  });
}

export async function recoverFromPostStopException(params: {
  readonly err: unknown;
  readonly progress: PostStopUpgradeProgress;
  readonly opCtx: ServiceOpContext;
  readonly installPaths: ResolvedInstallPaths;
  readonly rt: ResolvedRuntimePaths;
  readonly fromVersion: string;
  readonly receipt: InstallReceipt | null;
  readonly ctx: ReleaseBuiltinContext;
}): Promise<CliFailure> {
  const detail = params.err instanceof Error ? params.err.message : String(params.err);
  const res = await runCliRecovery({
    opCtx: params.opCtx, installPaths: params.installPaths, stateDir: params.rt.stateDir,
    dbFile: params.rt.dbFile, fromVersion: params.fromVersion, backupPath: params.progress.backupPath,
    previousReceipt: params.receipt, stopRunningFirst: params.progress.newServiceStarted,
    revertCurrentLink: params.progress.currentSwitched, restoreOldShims: params.progress.shimsUpdated,
    clearStateOnRecovery: params.progress.stateWritten, ctx: params.ctx,
  });
  if (!res.ok) {
    const d = describeRecoveryFailure(res, detail, params.fromVersion, params.opCtx.logDir, params.ctx.translator);
    return buildReleaseFailure(d.detailKey, d.params, params.ctx.translator, d.code);
  }
  const fromLabel = params.fromVersion.length > 0 ? params.fromVersion : "current";
  const key = CLI_DETAIL_I18N_KEYS.UPGRADE_POST_STOP_EXCEPTION_RECOVERED;
  const p = { detail, fromVersion: fromLabel, logDir: params.opCtx.logDir };
  return buildReleaseFailure(key, p, params.ctx.translator, "INTERNAL_ERROR");
}

export async function executeAutoRollbackAfterFailure(params: {
  readonly opCtx: ServiceOpContext;
  readonly installPaths: ResolvedInstallPaths;
  readonly stateDir: string;
  readonly dbFile: string;
  readonly fromVersion: string;
  readonly backupPath: string | null;
  readonly previousReceipt: InstallReceipt | null;
  readonly restoreOldShims: boolean;
  readonly reason: string;
  readonly ctx: ReleaseBuiltinContext;
}): Promise<CliFailure> {
  const res = await runCliRecovery({
    ...params, stopRunningFirst: true, revertCurrentLink: true, clearStateOnRecovery: true,
  });
  if (!res.ok) {
    const { reason, fromVersion, opCtx, ctx } = params;
    const d = describeRecoveryFailure(res, reason, fromVersion, opCtx.logDir, ctx.translator);
    return buildReleaseFailure(d.detailKey, d.params, ctx.translator, d.code);
  }
  const key = CLI_DETAIL_I18N_KEYS.UPGRADE_AUTO_ROLLBACK_REVERTED;
  const p = { reason: params.reason, fromVersion: params.fromVersion, logDir: params.opCtx.logDir };
  return buildReleaseFailure(key, p, params.ctx.translator, "BACKEND_UNAVAILABLE");
}

async function refreshStatuslineAfterSwitch(
  installPaths: ResolvedInstallPaths,
  rt: ResolvedRuntimePaths,
  port: number,
  ctx: ReleaseBuiltinContext,
): Promise<void> {
  if (!existsSync(installPaths.claudeStatuslineWrapperFile)) return;
  const optHome = rt.orcaHomeRoot !== null ? { orcaHomeOverride: rt.orcaHomeRoot } : {};
  const newOrcaBin = join(installPaths.installRoot, "current", "bin", "orca");
  if (existsSync(newOrcaBin)) {
    const argv = [
      "setup", "--refresh-claude-statusline", "--non-interactive", "--json",
      ...(rt.orcaHomeRoot !== null ? ["--orca-home", rt.orcaHomeRoot] : []),
    ];
    const res = await ctx.adapter.runCommand(newOrcaBin, argv, 10_000, { env: ctx.env });
    if (res.spawnErrorCode === null && !res.timedOut && res.exitCode === 0) return;
  }
  const svcCtxRes = await buildReleaseServiceOpContext({ env: ctx.env, homeDir: ctx.homeDir, installRoot: installPaths.installRoot, ...optHome, fallbackPort: port, adapter: ctx.adapter, translator: ctx.translator });
  await refreshClaudeStatuslineIfManaged({ installPaths, runtimePaths: rt, serviceStateDir: svcCtxRes.ok ? svcCtxRes.serviceStateDir : null, env: ctx.env, homeDir: ctx.homeDir, ...optHome });
}

export async function finalizeVerifiedUpgrade(params: {
  readonly installPaths: ResolvedInstallPaths;
  readonly rt: ResolvedRuntimePaths;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly toSeq: number | null;
  readonly toBuildId: string;
  readonly method: InstallMethod;
  readonly backupPath: string | null;
  readonly previousReceipt: InstallReceipt | null;
  readonly port: number;
  readonly modelDiff: OrchestrationTableModelDiff | null;
  readonly extraNotices: readonly string[];
  readonly json: boolean;
  readonly ctx: ReleaseBuiltinContext;
}): Promise<CliExitCode> {
  const committed = await commitVerifiedUpgradeDiskState({
    installRoot: params.installPaths.installRoot, binDir: params.installPaths.binDir,
    stateDir: params.rt.stateDir, fromVersion: params.fromVersion, toVersion: params.toVersion,
    toSeq: params.toSeq, toBuildId: params.toBuildId, method: params.method,
    backupPath: params.backupPath, previousReceipt: params.previousReceipt, modelDiff: params.modelDiff,
  });
  const notices = [...params.extraNotices];
  try {
    await refreshStatuslineAfterSwitch(params.installPaths, params.rt, params.port, params.ctx);
  } catch (err: unknown) {
    const msg = params.ctx.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_STATUSLINE_REFRESH_WARN, { detail: err instanceof Error ? err.message : String(err) });
    params.ctx.writeStderr(`${msg}\n`);
    notices.push(msg);
  }
  if (committed.modelDiffChanges !== null) {
    const key = CLI_DETAIL_I18N_KEYS.UPGRADE_MODEL_DIFF_SUMMARY;
    notices.push(params.ctx.translator(key, { changes: committed.modelDiffChanges }));
  }
  if (committed.skippedReferencedIds.length > 0) {
    const versions = committed.skippedReferencedIds.join(", ");
    notices.push(params.ctx.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_OLD_VERSION_REFERENCED_WARN, { versions }));
  }
  const tsWarn = await collectPostUpgradeTailscaleIssues({
    port: params.port, orcaHomeRoot: params.rt.orcaHomeRoot, homeDir: params.ctx.homeDir,
    realHomeDir: params.ctx.realHomeDir, runTailscaleCommand: params.ctx.runTailscaleCommand,
    translator: params.ctx.translator,
  });
  if (tsWarn !== null) notices.push(tsWarn);
  const fromLabel = params.fromVersion.length > 0 ? params.fromVersion : "none";
  const summary = params.ctx.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_SUCCESS_SUMMARY, {
    fromVersion: fromLabel, toVersion: params.toVersion, buildId: params.toBuildId,
  });
  if (params.json) {
    params.ctx.emitJsonStdout({
      ok: true, fromVersion: params.fromVersion, toVersion: params.toVersion,
      buildId: params.toBuildId, releaseSeq: params.toSeq, receipt: committed.receipt, notices,
    });
  } else {
    params.ctx.writeStdout(`${[summary, ...notices].join("\n")}\n`);
  }
  return CLI_EXIT_CODES.OK;
}

async function executeLockedRollbackCore(
  planArgs: Parameters<typeof resolvePrevalidatedRollbackPlan>[0],
  installRoot: string,
  rt: ResolvedRuntimePaths,
  platform: ServicePlatform,
  opCtx: ServiceOpContext,
  warningText: string,
  json: boolean,
  ctx: ReleaseBuiltinContext,
): Promise<CliExitCode> {
  const res = await runLockedManualRollbackSequence({
    planArgs, backupsDir: rt.backupsDir,
    stopService: () => stopInstalledService(opCtx),
    exportPreBackupToTemp: (tmp) => {
      exportReadOnlySqliteVacuum(rt.dbFile, tmp);
    },
    applySwitch: (plan) =>
      applyRollbackSwitchWithCallbacks({
        plan, installRoot, serviceFilePath: opCtx.spec.paths.serviceFile, platform,
        readFileIfExists: (p) => opCtx.adapter.readFileIfExists(p),
        writeFileAtomic: (p, c, m) => opCtx.adapter.writeFileAtomic(p, c, m),
        parseSystemdEnvFilePath: parseSystemdUnitEnvironmentFile,
        readTargetMeta: async (dir) => {
          const m = await readInstalledReleaseMetadata(dir);
          return m.ok ? m.metadata : null;
        },
        deriveBuildId: deriveVersionDirBuildId,
      }),
    restartOldService: () => startOrRestartInstalledService({ ...opCtx, explicitPortOverride: false }, { preserveExistingPlist: true }),
    probeHealth: async () => {
      const h = await probeServerHealth(opCtx.baseUrl, ctx.adapter.fetchImpl);
      return {
        healthy: h.ok && !h.shuttingDown,
        releaseVersion: h.releaseVersion ?? null,
        buildId: h.buildId ?? null,
      };
    },
  });
  if (!res.ok) {
    const d = describeLockedRollbackFailure(res, opCtx.logDir, ctx.translator);
    return ctx.emitFailure(buildReleaseFailure(d.detailKey, d.params, ctx.translator, d.code));
  }
  const summary = ctx.translator(CLI_DETAIL_I18N_KEYS.ROLLBACK_SUCCESS, {
    targetLabel: res.targetLabel, preRollbackPath: res.preRollbackPath,
  });
  if (json) {
    ctx.emitJsonStdout({
      ok: true, mode: "rollback", target: res.targetLabel,
      preRollbackPath: res.preRollbackPath, warning: warningText, summary,
    });
  } else {
    ctx.writeStdout(`${summary}\n`);
  }
  return CLI_EXIT_CODES.OK;
}

export async function handleManualRollback(params: {
  readonly yes: boolean;
  readonly json: boolean;
  readonly orcaHomeOverride?: string;
  readonly portOverride?: number;
  readonly timeoutMs?: number;
  readonly ctx: ReleaseBuiltinContext;
}): Promise<CliExitCode> {
  const { ctx } = params;
  const optHome = params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {};
  const installPaths = resolveInstallPaths({ env: ctx.env, homeDir: ctx.homeDir, ...optHome });
  const rt = resolveRuntimePaths({ env: ctx.env, homeDir: ctx.homeDir, ...optHome });
  const prePattern = join(rt.backupsDir, "pre-rollback-<timestamp>.sqlite");
  const warningText = ctx.translator(CLI_DETAIL_I18N_KEYS.ROLLBACK_WARNING, { preRollbackPattern: prePattern });
  if (!params.json) ctx.writeStdout(`${warningText}\n`);
  const ctxRes = await buildReleaseServiceOpContext({
    env: ctx.env, homeDir: ctx.homeDir, installRoot: installPaths.installRoot, ...optHome,
    ...(params.portOverride !== undefined ? { portOverride: params.portOverride } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    adapter: ctx.adapter, translator: ctx.translator,
  });
  if (!ctxRes.ok) return ctx.emitFailure(ctxRes.failure);
  const planArgs = {
    installRoot: installPaths.installRoot, stateDir: rt.stateDir, dbFile: rt.dbFile,
    platform: ctxRes.platform, readServiceFileIfExists: (p: string) => ctx.adapter.readFileIfExists(p),
  };
  const preCheck = await validatePreLockManualRollback({
    yes: params.yes, isInteractiveTty: ctx.isInteractiveTty, installRoot: installPaths.installRoot,
    launcherFile: installPaths.launcherFile, execPath: ctx.adapter.execPath, planArgs,
    confirmRollback: (targetLabel) =>
      ctx.confirmPrompt(ctx.translator(CLI_DETAIL_I18N_KEYS.ROLLBACK_CONFIRM_PROMPT, { targetLabel })),
  });
  if (!preCheck.ok) {
    const d = describePreLockRollbackFailure(preCheck, ctx.translator);
    return ctx.emitFailure(buildReleaseFailure(d.detailKey, d.params, ctx.translator, d.code));
  }
  const lock = await acquireUpgradeLock({
    stateDir: rt.stateDir, isProcessAlive: (pid) => checkAdapterProcessAlive(ctx.adapter, pid),
  });
  if (!lock.ok) {
    const key = CLI_DETAIL_I18N_KEYS.UPGRADE_LOCK_HELD;
    const p = { pid: lock.holderPid ?? "unknown" };
    return ctx.emitFailure(buildReleaseFailure(key, p, ctx.translator, "BACKEND_UNAVAILABLE"));
  }
  try {
    return await executeLockedRollbackCore(
      planArgs, installPaths.installRoot, rt, ctxRes.platform, ctxRes.opCtx, warningText, params.json, ctx,
    );
  } finally {
    lock.release();
  }
}
