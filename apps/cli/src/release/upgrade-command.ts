import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { InstallReceipt } from "@orca-board/contract";
import {
  acquireUpgradeLock, evaluateUpgradePreconditions, executeStagedUpgradeCoordinator,
  executeUpgradeResumeCoordinator, readInstallReceipt, resolveInstallPaths,
  resolveRuntimePaths, resolveUpgradeInvocation, type ParsedUpgradeCliFlags,
  type ResolvedInstallPaths, type ResolvedRuntimePaths,
  type SharedUpgradeRuntimeHooks, type StagedCandidateDescriptor,
} from "@orca-board/host-runtime";
import { invalidOptionFailure } from "../api-definition/arg-router.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";
import {
  CHECKOUT_VALIDATION_REASON_KEYS, CLI_DETAIL_I18N_KEYS, describePreflightFailure,
  describeUpgradePreconditionFailure, type CliFailure,
} from "../shared/messages.ts";
import { stopInstalledService } from "../system-service/service-command.ts";
import { probeServerHealth } from "../system-service/service-platform.ts";
import { resolveManagedInstallPaths } from "../system-service/service-spec.ts";
import type { ServiceOpContext } from "../system-service/service-types.ts";
import {
  buildReleaseFailure, checkSqliteCopyInProcess, deriveVersionDirBuildId,
  exportReadOnlySqliteVacuum, readInstalledReleaseMetadata, verifyRunningVersionThreePoint,
} from "./artifact-verify.ts";
import {
  buildReleaseServiceOpContext, checkAdapterProcessAlive,
  stageOfficialArchiveCandidate, startOrRestartInstalledService,
} from "./extract.ts";
import { stageCheckoutIntoDir, validateGitCheckout, type CheckoutBuilder } from "./setup-adopt-checkout.ts";
import { refreshShimsFromVersionDir } from "../config/setup-checks.ts";
import { formatUpgradeHelp, type ReleaseBuiltinContext } from "./setup-command.ts";
import {
  executeAutoRollbackAfterFailure, finalizeVerifiedUpgrade,
  handleManualRollback, recoverFromPostStopException,
} from "./upgrade-rollback.ts";

function buildCliLifecycleHooks(
  installPaths: ResolvedInstallPaths,
  rt: ResolvedRuntimePaths,
  receipt: InstallReceipt | null,
  ctx: ReleaseBuiltinContext,
): Pick<SharedUpgradeRuntimeHooks<CliFailure, ServiceOpContext>, "confirmPrompt" | "autoRollback" | "recoverPostStopException"> {
  return {
    confirmPrompt: (fromVersion, toVersion) =>
      ctx.confirmPrompt(ctx.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_CONFIRM_PROMPT, { fromVersion, toVersion })),
    autoRollback: (rb) => {
      const missingKey = CLI_DETAIL_I18N_KEYS.UPGRADE_REASON_TARGET_VERSION_MISSING;
      const reason = rb.missingTarget ? ctx.translator(missingKey, { version: rb.reason }) : rb.reason;
      return executeAutoRollbackAfterFailure({
        opCtx: rb.service, installPaths, stateDir: rt.stateDir, dbFile: rt.dbFile,
        fromVersion: rb.fromVersion, backupPath: rb.backupPath,
        previousReceipt: rb.previousReceipt, restoreOldShims: rb.restoreOldShims, reason, ctx,
      });
    },
    recoverPostStopException: ({ err, service, fromVersion, progress }) =>
      recoverFromPostStopException({ err, progress, opCtx: service, installPaths, rt, fromVersion, receipt, ctx }),
  };
}

function createCliUpgradeHooks(
  args: ParsedUpgradeCliFlags,
  portNum: number | undefined,
  installPaths: ResolvedInstallPaths,
  rt: ResolvedRuntimePaths,
  receipt: InstallReceipt | null,
  ctx: ReleaseBuiltinContext,
): SharedUpgradeRuntimeHooks<CliFailure, ServiceOpContext> {
  return {
    openService: async (fallbackPort) => {
      const r = await buildReleaseServiceOpContext({
        env: ctx.env, homeDir: ctx.homeDir, installRoot: installPaths.installRoot,
        adapter: ctx.adapter, translator: ctx.translator,
        ...(args.orcaHomeOverride !== undefined ? { orcaHomeOverride: args.orcaHomeOverride } : {}),
        ...(portNum !== undefined ? { portOverride: portNum } : {}),
        ...(fallbackPort !== undefined ? { fallbackPort } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
      });
      return r.ok ? { ok: true, service: r.opCtx, port: r.opCtx.port } : r;
    },
    stopOldService: async (service) => {
      const preHealth = await probeServerHealth(service.baseUrl, ctx.adapter.fetchImpl);
      const stopRes = await stopInstalledService(service);
      if (!stopRes.ok) {
        const key = CLI_DETAIL_I18N_KEYS.UPGRADE_STOP_OLD_FAILED;
        const failure = buildReleaseFailure(key, { detail: stopRes.detail }, ctx.translator, "INTERNAL_ERROR");
        return { ok: false, failure };
      }
      return { ok: true, previousPid: stopRes.data.previousPid ?? (preHealth.ok ? preHealth.pid : null) };
    },
    startService: (service) => startOrRestartInstalledService(service),
    readMeta: async (dir) => {
      const m = await readInstalledReleaseMetadata(dir);
      return m.ok ? m.metadata : null;
    },
    deriveBuildId: deriveVersionDirBuildId,
    verifyThreePoint: (service, v) =>
      verifyRunningVersionThreePoint({
        baseUrl: service.baseUrl, adapter: ctx.adapter, versionDir: v.versionDir,
        expectedVersion: v.expectedVersion, expectedBuildId: v.expectedBuildId,
        expectedReleaseSeq: v.expectedReleaseSeq, previousPid: v.previousPid,
        checkPidChanged: v.previousPid !== null, translator: ctx.translator,
      }),
    refreshShims: (versionDir) =>
      refreshShimsFromVersionDir({
        versionDir, installPaths, env: ctx.env, homeDir: ctx.homeDir,
        adapter: ctx.adapter, translator: ctx.translator, writeStderr: ctx.writeStderr,
      }),
    ...buildCliLifecycleHooks(installPaths, rt, receipt, ctx),
  };
}

async function handleUpgradeResume(
  args: ParsedUpgradeCliFlags,
  hooks: SharedUpgradeRuntimeHooks<CliFailure, ServiceOpContext>,
  installPaths: ResolvedInstallPaths,
  rt: ResolvedRuntimePaths,
  previousReceipt: InstallReceipt | null,
  ctx: ReleaseBuiltinContext,
): Promise<CliExitCode> {
  const res = await executeUpgradeResumeCoordinator({
    stateDir: rt.stateDir, installRoot: installPaths.installRoot,
    yes: args.yes, fallbackReceipt: previousReceipt, hooks,
  });
  if (!res.ok) {
    if (res.kind === "failure") return ctx.emitFailure(res.failure);
    const key = res.kind === "missing_state"
      ? CLI_DETAIL_I18N_KEYS.UPGRADE_RESUME_MISSING_STATE
      : CLI_DETAIL_I18N_KEYS.UPGRADE_CONFIRM_DECLINED;
    return ctx.emitFailure(buildReleaseFailure(key, {}, ctx.translator));
  }
  return finalizeVerifiedUpgrade({
    installPaths, rt, fromVersion: res.fromVersion, toVersion: res.toVersion, toSeq: res.toSeq,
    toBuildId: res.toBuildId, method: res.method, backupPath: res.backupPath,
    previousReceipt: res.previousReceipt, port: res.port,
    modelDiff: null, extraNotices: res.warnings, json: args.json, ctx,
  });
}

async function stageCandidateForUpgrade(
  args: ParsedUpgradeCliFlags,
  stagingDir: string,
  installRoot: string,
  currentSeq: number,
  ctx: ReleaseBuiltinContext,
  checkoutBuilder?: CheckoutBuilder,
): Promise<
  | { readonly ok: true; readonly candidate: StagedCandidateDescriptor }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  if (args.fromCheckout === undefined) {
    const r = await stageOfficialArchiveCandidate({
      args, stagingDir, installRoot, currentSeq, platform: ctx.adapter.platform, translator: ctx.translator,
    });
    return r.ok ? { ok: true, candidate: r } : r;
  }
  const gitRes = await validateGitCheckout(args.fromCheckout, ctx.adapter);
  if (!gitRes.ok) {
    const detail = ctx.translator(CHECKOUT_VALIDATION_REASON_KEYS[gitRes.code]);
    const key = CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_CHECKOUT_INVALID;
    return { ok: false, failure: buildReleaseFailure(key, { detail }, ctx.translator) };
  }
  const built = await stageCheckoutIntoDir({
    checkoutPath: args.fromCheckout, shortSha: gitRes.shortSha, commitSha: gitRes.commitSha,
    installRoot, stagingDir, adapter: ctx.adapter,
    ...(checkoutBuilder !== undefined ? { checkoutBuilder } : {}),
  });
  if (!built.ok) {
    const key = CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_CHECKOUT_BUILD_FAILED;
    return { ok: false, failure: buildReleaseFailure(key, { detail: built.detail }, ctx.translator, "INTERNAL_ERROR") };
  }
  const candidate: StagedCandidateDescriptor = {
    versionId: built.versionId, releaseSeq: null, buildId: built.buildId, method: "checkout",
  };
  return { ok: true, candidate };
}

async function performStagedUpgrade(
  args: ParsedUpgradeCliFlags,
  hooks: SharedUpgradeRuntimeHooks<CliFailure, ServiceOpContext>,
  stagingDir: string,
  installPaths: ResolvedInstallPaths,
  rt: ResolvedRuntimePaths,
  receipt: InstallReceipt | null,
  ctx: ReleaseBuiltinContext,
  checkoutBuilder?: CheckoutBuilder,
): Promise<CliExitCode> {
  const optCfg = {
    ...(args.orcaHomeOverride !== undefined ? { orcaHomeOverride: args.orcaHomeOverride } : {}),
    ...(args.portOverride !== undefined ? { portOverride: args.portOverride } : {}),
  };
  const out = await executeStagedUpgradeCoordinator({
    stagingDir, installRoot: installPaths.installRoot, configDir: rt.configDir,
    stateDir: rt.stateDir, backupsDir: rt.backupsDir, dbFile: rt.dbFile,
    homeDir: ctx.homeDir, env: ctx.env, ...optCfg, yes: args.yes, json: args.json, receipt, hooks,
    stageCandidate: (seq) =>
      stageCandidateForUpgrade(args, stagingDir, installPaths.installRoot, seq, ctx, checkoutBuilder),
    runCommand: (b, a, t, o) => ctx.adapter.runCommand(b, a, t, o),
    resolveInProcessConfig: async () => {
      const r = await ctx.resolveConfig(optCfg);
      return r.ok ? { ok: true, port: r.config.port } : r;
    },
    exportVacuumCopy: exportReadOnlySqliteVacuum,
    fallbackCheckCopy: checkSqliteCopyInProcess,
    mapPreflightFailure: (pre) => {
      if (pre.kind === "in_proc_config") return pre.failure;
      const d = describePreflightFailure(pre);
      return buildReleaseFailure(d.detailKey, d.params, ctx.translator, d.code);
    },
    printModelDiffPreview: (changes) => {
      ctx.writeStdout(`${ctx.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_MODEL_DIFF_SUMMARY, { changes })}\n`);
    },
    buildDeclinedFailure: () => buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_CONFIRM_DECLINED, {}, ctx.translator),
  });
  if (!out.ok) return ctx.emitFailure(out.failure);
  return finalizeVerifiedUpgrade({
    installPaths, rt, fromVersion: out.fromVersion, toVersion: out.candidate.versionId,
    toSeq: out.candidate.releaseSeq, toBuildId: out.candidate.buildId, method: out.candidate.method,
    backupPath: out.backupPath, previousReceipt: receipt, port: out.port,
    modelDiff: out.modelDiff, extraNotices: out.warnings, json: args.json, ctx,
  });
}

async function checkUpgradePreconditions(
  args: ParsedUpgradeCliFlags,
  hooks: SharedUpgradeRuntimeHooks<CliFailure, ServiceOpContext>,
  installPaths: ResolvedInstallPaths,
  receipt: InstallReceipt | null,
  ctx: ReleaseBuiltinContext,
): Promise<CliFailure | null> {
  const svcCtx = args.fromCheckout !== undefined ? await hooks.openService() : null;
  if (svcCtx !== null && !svcCtx.ok) return svcCtx.failure;
  const check = await evaluateUpgradePreconditions({
    yes: args.yes, isInteractiveTty: ctx.isInteractiveTty, fromCheckout: args.fromCheckout, receipt,
    installRoot: installPaths.installRoot, launcherFile: installPaths.launcherFile,
    execPath: ctx.adapter.execPath, entryPath: process.argv[1],
    managedNodePath: resolveManagedInstallPaths(installPaths.installRoot).nodePath,
    ...(svcCtx !== null
      ? { readInstalledServiceText: () => ctx.adapter.readFileIfExists(svcCtx.service.spec.paths.serviceFile) }
      : {}),
  });
  if (check.ok) return null;
  const d = describeUpgradePreconditionFailure(check);
  return buildReleaseFailure(d.detailKey, d.params, ctx.translator, d.code);
}

export async function executeUpgradeBuiltinWithOptions(
  params: ReleaseBuiltinContext,
  checkoutBuilder?: CheckoutBuilder,
): Promise<CliExitCode> {
  const inv = resolveUpgradeInvocation(params.args, params.globals.help, params.globals.orcaHome);
  if (inv.kind === "help") {
    params.writeStdout(formatUpgradeHelp(params.contractVersion, params.translator));
    return CLI_EXIT_CODES.OK;
  }
  if (inv.kind === "invalid_option") {
    return params.emitFailure(invalidOptionFailure(inv.field, inv.detail, params.translator));
  }
  if (inv.kind === "missing_source") {
    return params.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_SOURCE_REQUIRED, {}, params.translator));
  }
  const { args, portNum, optHome } = inv;
  if (args.rollback) {
    return handleManualRollback({
      yes: args.yes, json: args.json, ...optHome,
      ...(portNum !== undefined ? { portOverride: portNum } : {}),
      ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}), ctx: params,
    });
  }
  const installPaths = resolveInstallPaths({ env: params.env, homeDir: params.homeDir, ...optHome });
  const rt = resolveRuntimePaths({ env: params.env, homeDir: params.homeDir, ...optHome });
  const receiptRes = await readInstallReceipt(installPaths.installRoot);
  const receipt = receiptRes.ok ? receiptRes.receipt : null;
  const hooks = createCliUpgradeHooks(args, portNum, installPaths, rt, receipt, params);
  const preErr = await checkUpgradePreconditions(args, hooks, installPaths, receipt, params);
  if (preErr !== null) return params.emitFailure(preErr);
  const lock = await acquireUpgradeLock({
    stateDir: rt.stateDir, isProcessAlive: (pid) => checkAdapterProcessAlive(params.adapter, pid),
  });
  if (!lock.ok) {
    const key = CLI_DETAIL_I18N_KEYS.UPGRADE_LOCK_HELD;
    const p = { pid: lock.holderPid ?? "unknown" };
    return params.emitFailure(buildReleaseFailure(key, p, params.translator, "BACKEND_UNAVAILABLE"));
  }
  const stagingDir = join(installPaths.installRoot, "staging", `up-${randomBytes(5).toString("hex")}`);
  try {
    return args.resume
      ? await handleUpgradeResume(args, hooks, installPaths, rt, receipt, params)
      : await performStagedUpgrade(args, hooks, stagingDir, installPaths, rt, receipt, params, checkoutBuilder);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
    lock.release();
  }
}

export function handleUpgradeBuiltin(params: ReleaseBuiltinContext): Promise<CliExitCode> {
  return executeUpgradeBuiltinWithOptions(params);
}
