import { copyFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { extractBoardScriptPaths, type InstallMethod, type InstallReceipt } from "@orca-board/contract";
import {
  LOOPBACK_HOST, ORCA_INSTALL_ROOT_ENV, acquireUpgradeLock, clearUpgradeState, detectExternalPackageManager,
  formatOrchestrationModelDiffDetail, pickPreRollbackBackupName, pruneOldVersionDirectories, readInstallReceipt,
  readUpgradeState, replaceSymlinkAtomic, resolveInstallPaths, resolveRuntimePaths, writeAtomicSqliteBackupFile,
  writeInstallReceiptAtomic, type OrchestrationTableModelDiff, type ResolvedInstallPaths, type ResolvedRuntimePaths,
} from "@orca-board/host-runtime";
import { checkTailscaleSetup, toPublicTailscaleReport } from "../pairing/tailscale.ts";
import { redactSensitiveDetail } from "../pairing/tailscale-schemas.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS, buildCliFailure, type CliFailure, type CliTranslator } from "../shared/messages.ts";
import { DEFAULT_SERVICE_READY_TIMEOUT_MS, stopInstalledService } from "../system-service/service-command.ts";
import { inspectInstalledServiceRuntime, parseSystemdUnitEnvironmentFile } from "../system-service/service-installed.ts";
import { installDarwinService, restartDarwinService } from "../system-service/service-ops-darwin.ts";
import { installLinuxService, restartLinuxService } from "../system-service/service-ops-linux.ts";
import { defaultIsProcessAlive, probeServerHealth, type ServicePlatformAdapter } from "../system-service/service-platform.ts";
import {
  buildServiceEnvironment, normalizeServicePlatform, resolveManagedInstallPaths, resolveServiceFiles, resolveServiceIdentity,
  type ServicePlatform,
} from "../system-service/service-spec.ts";
import type { ServiceMutationOutput, ServiceOpContext, ServiceOpResult } from "../system-service/service-types.ts";
import { readInstalledReleaseMetadata } from "./artifact-verify.ts";
import { deriveVersionDirBuildId, restoreSqliteFromBackup } from "./setup-adopt-checkout.ts";
import type { ReleaseBuiltinContext } from "./setup-command.ts";

export function safeRealpath(p: string | undefined): string | undefined {
  if (p === undefined || p.trim().length === 0) return undefined;
  try { return realpathSync(p); } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR" || err.code === "EACCES")) return undefined;
    throw err;
  }
}

export function checkAdapterProcessAlive(adapter: ServicePlatformAdapter, pid: number): Promise<boolean> {
  return Promise.resolve(adapter.isProcessAlive !== undefined ? adapter.isProcessAlive(pid) : defaultIsProcessAlive(pid));
}

export function buildReleaseFailure(
  detailKey: (typeof CLI_DETAIL_I18N_KEYS)[keyof typeof CLI_DETAIL_I18N_KEYS],
  params: Readonly<Record<string, string | number | boolean>>,
  translator: CliTranslator,
  code: "INVALID_INPUT" | "INTERNAL_ERROR" | "BACKEND_UNAVAILABLE" = "INVALID_INPUT",
): CliFailure {
  return buildCliFailure({
    code, params, retryable: false,
    aiHint: code === "INVALID_INPUT" ? "fix_input" : "request_owner_action",
    detailKey, translator,
  });
}

export function exportReadOnlySqliteVacuum(srcDbFile: string, destFile: string): void {
  const target = existsSync(`${srcDbFile}-wal`) ? srcDbFile : `${pathToFileURL(srcDbFile).href}?immutable=1`;
  const db = new DatabaseSync(target, { readOnly: true });
  try { db.exec(`VACUUM INTO '${destFile.replaceAll("'", "''")}'`); } finally { db.close(); }
}

function savePreRollbackBackup(dbFile: string, backupsDir: string): string {
  return writeAtomicSqliteBackupFile({
    backupsDir, fileName: pickPreRollbackBackupName(backupsDir),
    exportToTempPath: (tmpPath) => {
      try { exportReadOnlySqliteVacuum(dbFile, tmpPath); } catch (err: unknown) {
        if (!(err instanceof Error)) throw err;
        copyFileSync(dbFile, tmpPath);
      }
    },
  });
}

export async function startOrRestartInstalledService(ctx: ServiceOpContext): Promise<ServiceOpResult<ServiceMutationOutput>> {
  const installed = await ctx.adapter.fileExists(ctx.spec.paths.serviceFile);
  if (ctx.spec.platform === "linux") return installed ? restartLinuxService(ctx) : installLinuxService(ctx);
  return installed ? restartDarwinService(ctx) : installDarwinService(ctx);
}

export async function buildReleaseServiceOpContext(params: {
  readonly env: Readonly<Record<string, string | undefined>>; readonly homeDir: string; readonly installRoot: string;
  readonly orcaHomeOverride?: string; readonly portOverride?: number; readonly fallbackPort?: number;
  readonly timeoutMs?: number; readonly adapter: ServicePlatformAdapter; readonly translator: CliTranslator;
}): Promise<{ readonly ok: true; readonly opCtx: ServiceOpContext; readonly platform: ServicePlatform } | { readonly ok: false; readonly failure: CliFailure }> {
  const platform = normalizeServicePlatform(params.adapter.platform);
  if (platform === null) return { ok: false, failure: buildReleaseFailure(CLI_DETAIL_I18N_KEYS.SERVICE_UNSUPPORTED_PLATFORM, { platform: params.adapter.platform }, params.translator) };
  const rt = resolveRuntimePaths({ env: params.env, homeDir: params.homeDir, ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}) });
  const idRes = resolveServiceIdentity({ isolated: rt.isolated, ...(rt.orcaHomeRoot !== null ? { orcaHome: rt.orcaHomeRoot } : {}) });
  if (!idRes.ok) return { ok: false, failure: buildReleaseFailure(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_INVALID_SERVICE_ID, { name: idRes.invalidName }, params.translator) };
  const paths = resolveServiceFiles({ platform, homeDir: params.homeDir, env: params.env, stateDir: rt.stateDir, identity: idRes.identity });
  const managed = resolveManagedInstallPaths(params.installRoot);
  const environment = buildServiceEnvironment({
    platform, env: { ...params.env, [ORCA_INSTALL_ROOT_ENV]: params.installRoot }, homeDir: params.homeDir, nodePath: managed.nodePath,
    ...(rt.orcaHomeRoot !== null ? { orcaHome: rt.orcaHomeRoot } : {}), ...(params.portOverride !== undefined ? { portOverride: params.portOverride } : {}),
  });
  const initPort = params.portOverride ?? params.fallbackPort ?? rt.defaultPort;
  const baseCtx: ServiceOpContext = {
    spec: { platform, identity: idRes.identity, paths, nodePath: managed.nodePath, serverEntryPath: managed.serverEntryPath, environment },
    homeDir: params.homeDir, baseUrl: `http://${LOOPBACK_HOST}:${String(initPort)}`, port: initPort, logDir: rt.logDir,
    explicitPortOverride: params.portOverride !== undefined, timeoutMs: params.timeoutMs ?? DEFAULT_SERVICE_READY_TIMEOUT_MS,
    adapter: params.adapter, translator: params.translator,
  };
  const inspected = await inspectInstalledServiceRuntime(baseCtx);
  const opCtx = inspected.installed && !baseCtx.explicitPortOverride ? { ...baseCtx, port: inspected.port, baseUrl: inspected.baseUrl, logDir: inspected.logDir } : baseCtx;
  return { ok: true, opCtx, platform };
}

async function verifyLiveBoardEntry(baseUrl: string, versionDir: string, adapter: ServicePlatformAdapter, translator: CliTranslator): Promise<string | null> {
  const boardDistDir = join(versionDir, "app", "apps", "board", "dist");
  const diskIndex = join(boardDistDir, "index.html");
  const expectedScripts = existsSync(diskIndex) ? extractBoardScriptPaths(readFileSync(diskIndex, "utf8")) : [];
  try {
    const res = await adapter.fetchImpl(new Request(`${baseUrl}/`, { method: "GET", signal: AbortSignal.timeout(3_000) }));
    const liveScripts = res.status === 200 ? extractBoardScriptPaths(await res.text()) : [];
    const scriptsExist = liveScripts.every((rel) => existsSync(join(boardDistDir, rel.slice(1))));
    if (res.status !== 200 || (expectedScripts.length > 0 && (liveScripts.join("\0") !== expectedScripts.join("\0") || !scriptsExist))) {
      const liveText = liveScripts.length > 0 ? liveScripts.join(",") : `HTTP ${String(res.status)}`;
      const expText = expectedScripts.length > 0 ? expectedScripts.join(",") : "none";
      return translator(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_REASON_BOARD_ENTRY_MISMATCH, { detail: `${liveText} !== ${expText}` });
    }
    return null;
  } catch (err: unknown) {
    return translator(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_REASON_BOARD_ENTRY_MISMATCH, { detail: err instanceof Error ? err.message : String(err) });
  }
}

export async function verifyRunningVersionThreePoint(params: {
  readonly baseUrl: string; readonly adapter: ServicePlatformAdapter; readonly versionDir: string;
  readonly expectedVersion: string; readonly expectedBuildId: string; readonly expectedReleaseSeq: number | null;
  readonly previousPid: number | null; readonly checkPidChanged: boolean; readonly translator: CliTranslator;
}): Promise<{ readonly ok: true; readonly pid: number | null } | { readonly ok: false; readonly reason: string }> {
  const health = await probeServerHealth(params.baseUrl, params.adapter.fetchImpl);
  if (!health.ok || health.shuttingDown) return { ok: false, reason: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_SERVICE_NOT_READY) };
  if (params.checkPidChanged && params.previousPid !== null && health.pid !== null && health.pid === params.previousPid) {
    return { ok: false, reason: params.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_REASON_PID_UNCHANGED, { pid: health.pid }) };
  }
  const [actualBuild, actualVer] = [health.buildId ?? "", health.releaseVersion ?? ""];
  const seqOk = params.expectedReleaseSeq === null ? (health.releaseSeq === null || health.releaseSeq === undefined) : health.releaseSeq === params.expectedReleaseSeq;
  if (actualBuild.length === 0 || actualBuild !== params.expectedBuildId || actualVer !== params.expectedVersion || !seqOk) {
    return {
      ok: false,
      reason: params.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_REASON_HEALTH_MISMATCH, {
        expectedVersion: params.expectedVersion, expectedBuildId: params.expectedBuildId,
        actualVersion: actualVer.length > 0 ? actualVer : "none", actualBuildId: actualBuild.length > 0 ? actualBuild : "none",
      }),
    };
  }
  const entryErr = await verifyLiveBoardEntry(params.baseUrl, params.versionDir, params.adapter, params.translator);
  return entryErr !== null ? { ok: false, reason: entryErr } : { ok: true, pid: health.pid };
}

export async function executeAutoRollbackAfterFailure(params: {
  readonly opCtx: ServiceOpContext; readonly installRoot: string; readonly stateDir: string;
  readonly dbFile: string; readonly fromVersion: string; readonly backupPath: string | null;
  readonly previousReceipt: InstallReceipt | null; readonly reason: string; readonly translator: CliTranslator;
}): Promise<CliFailure> {
  const stopRes = await stopInstalledService(params.opCtx);
  if (!stopRes.ok) return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_AUTO_ROLLBACK_STOP_FAILED, { reason: params.reason, stopDetail: stopRes.detail, logDir: params.opCtx.logDir }, params.translator, "INTERNAL_ERROR");
  if (params.backupPath !== null && existsSync(params.backupPath)) restoreSqliteFromBackup(params.backupPath, params.dbFile);
  await replaceSymlinkAtomic(join(params.installRoot, "current"), join("versions", params.fromVersion));
  if (params.previousReceipt !== null) await writeInstallReceiptAtomic(params.installRoot, params.previousReceipt);
  const restarted = await startOrRestartInstalledService(params.opCtx);
  const recovered = restarted.ok && (await probeServerHealth(params.opCtx.baseUrl, params.opCtx.adapter.fetchImpl)).ok;
  if (!recovered) return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_AUTO_ROLLBACK_RESTART_FAILED, { reason: params.reason, fromVersion: params.fromVersion, restartDetail: restarted.ok ? "health_failed" : restarted.detail, logDir: params.opCtx.logDir }, params.translator, "BACKEND_UNAVAILABLE");
  clearUpgradeState(params.stateDir);
  return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_AUTO_ROLLBACK_REVERTED, { reason: params.reason, fromVersion: params.fromVersion, logDir: params.opCtx.logDir }, params.translator, "BACKEND_UNAVAILABLE");
}

export async function finalizeVerifiedUpgrade(params: {
  readonly installPaths: ResolvedInstallPaths; readonly rt: ResolvedRuntimePaths;
  readonly fromVersion: string; readonly toVersion: string; readonly toSeq: number | null; readonly toBuildId: string;
  readonly method: InstallMethod; readonly backupPath: string | null; readonly previousReceipt: InstallReceipt | null;
  readonly port: number; readonly modelDiff: OrchestrationTableModelDiff | null; readonly json: boolean; readonly ctx: ReleaseBuiltinContext;
}): Promise<CliExitCode> {
  const receipt: InstallReceipt = {
    installMethod: params.method, version: params.toVersion, releaseSeq: params.toSeq, buildId: params.toBuildId, installedAt: new Date().toISOString(),
    ...(params.fromVersion.length > 0 && params.fromVersion !== params.toVersion ? { previousVersion: params.fromVersion } : {}),
    ...(params.backupPath !== null ? { previousBackupPath: params.backupPath } : {}),
    ...(params.previousReceipt?.sourceRepo !== undefined ? { sourceRepo: params.previousReceipt.sourceRepo } : {}),
    ...(params.previousReceipt?.launcherPath !== undefined ? { launcherPath: params.previousReceipt.launcherPath } : {}),
  };
  await writeInstallReceiptAtomic(params.installPaths.installRoot, receipt);
  clearUpgradeState(params.rt.stateDir);
  const notices: string[] = [];
  if (params.modelDiff?.hasChanges === true) notices.push(params.ctx.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_MODEL_DIFF_SUMMARY, { changes: formatOrchestrationModelDiffDetail(params.modelDiff) }));
  const pruned = pruneOldVersionDirectories({ installRoot: params.installPaths.installRoot, binDir: params.installPaths.binDir, keepVersionIds: [params.toVersion, params.fromVersion] });
  if (pruned.skippedReferencedIds.length > 0) notices.push(params.ctx.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_OLD_VERSION_REFERENCED_WARN, { versions: pruned.skippedReferencedIds.join(", ") }));
  const extraHomes = params.rt.orcaHomeRoot !== null ? [params.ctx.homeDir, params.ctx.realHomeDir, params.rt.orcaHomeRoot] : [params.ctx.homeDir, params.ctx.realHomeDir];
  const tsReport = toPublicTailscaleReport(await checkTailscaleSetup({ backendPort: params.port, runCommand: params.ctx.runTailscaleCommand, extraHomeDirs: extraHomes, translator: params.ctx.translator }));
  if (!tsReport.ready && tsReport.issues.length > 0) {
    notices.push(params.ctx.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_TAILSCALE_RECHECK_WARN, { detail: tsReport.issues.map((i) => redactSensitiveDetail(i.message, { extraHomeDirs: extraHomes })).join("; ") }));
  }
  const summary = params.ctx.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_SUCCESS_SUMMARY, { fromVersion: params.fromVersion.length > 0 ? params.fromVersion : "none", toVersion: params.toVersion, buildId: params.toBuildId });
  if (params.json) params.ctx.emitJsonStdout({ ok: true, fromVersion: params.fromVersion, toVersion: params.toVersion, buildId: params.toBuildId, releaseSeq: params.toSeq, receipt, notices });
  else params.ctx.writeStdout(`${[summary, ...notices].join("\n")}\n`);
  return CLI_EXIT_CODES.OK;
}

async function restoreAdoptServiceBackup(
  receipt: InstallReceipt, backupDir: string, installRoot: string, platform: ServicePlatform, opCtx: ServiceOpContext,
): Promise<{ readonly ok: true; readonly targetLabel: string } | { readonly ok: false; readonly detail: string }> {
  const unitBackup = join(backupDir, platform === "darwin" ? "service.plist" : "service.unit");
  const oldUnitText = await opCtx.adapter.readFileIfExists(unitBackup);
  if (oldUnitText === null) return { ok: false, detail: `missing ${unitBackup}` };
  await opCtx.adapter.writeFileAtomic(opCtx.spec.paths.serviceFile, oldUnitText, platform === "darwin" ? 0o600 : 0o644);
  if (platform === "linux") {
    const oldEnvPath = parseSystemdUnitEnvironmentFile(oldUnitText);
    const oldEnvText = await opCtx.adapter.readFileIfExists(join(backupDir, "service.env"));
    if (oldEnvPath !== null && oldEnvText !== null) await opCtx.adapter.writeFileAtomic(oldEnvPath, oldEnvText, 0o600);
  }
  if (receipt.previousVersion !== undefined && existsSync(join(installRoot, "versions", receipt.previousVersion))) {
    await replaceSymlinkAtomic(join(installRoot, "current"), join("versions", receipt.previousVersion));
  }
  await writeInstallReceiptAtomic(installRoot, {
    installMethod: receipt.installMethod, version: receipt.version, releaseSeq: receipt.releaseSeq, buildId: receipt.buildId, installedAt: receipt.installedAt,
    ...(receipt.previousVersion !== undefined ? { previousVersion: receipt.previousVersion } : {}),
    ...(receipt.sourceRepo !== undefined ? { sourceRepo: receipt.sourceRepo } : {}),
    ...(receipt.launcherPath !== undefined ? { launcherPath: receipt.launcherPath } : {}),
  });
  return { ok: true, targetLabel: backupDir };
}

async function applyRollbackSwitch(
  receipt: InstallReceipt, installRoot: string, platform: ServicePlatform, opCtx: ServiceOpContext,
): Promise<{ readonly ok: true; readonly targetLabel: string } | { readonly ok: false; readonly detail: string }> {
  if (receipt.previousServiceBackup !== undefined) return restoreAdoptServiceBackup(receipt, receipt.previousServiceBackup, installRoot, platform, opCtx);
  const prevVer = receipt.previousVersion ?? "";
  const prevDir = join(installRoot, "versions", prevVer);
  if (prevVer.length === 0 || !existsSync(prevDir)) return { ok: false, detail: "previousVersion missing" };
  await replaceSymlinkAtomic(join(installRoot, "current"), join("versions", prevVer));
  const metaRes = await readInstalledReleaseMetadata(prevDir);
  const seq = metaRes.ok ? metaRes.metadata.releaseSeq : null;
  const buildId = (metaRes.ok ? metaRes.metadata.buildId : undefined) ?? deriveVersionDirBuildId(prevDir) ?? receipt.buildId;
  const method = seq === null ? "checkout" : (receipt.installMethod === "checkout" ? "official-script" : receipt.installMethod);
  await writeInstallReceiptAtomic(installRoot, {
    installMethod: method, version: prevVer, releaseSeq: seq, buildId, installedAt: new Date().toISOString(),
    ...(receipt.sourceRepo !== undefined ? { sourceRepo: receipt.sourceRepo } : {}),
    ...(receipt.launcherPath !== undefined ? { launcherPath: receipt.launcherPath } : {}),
  });
  return { ok: true, targetLabel: prevVer };
}

export interface ManualRollbackParams {
  readonly yes: boolean; readonly json: boolean; readonly orcaHomeOverride?: string;
  readonly portOverride?: number; readonly timeoutMs?: number;
  readonly env: Readonly<Record<string, string | undefined>>; readonly homeDir: string;
  readonly adapter: ServicePlatformAdapter; readonly translator: CliTranslator;
  readonly writeStdout: (text: string) => void; readonly emitJsonStdout: (val: unknown) => void;
  readonly emitFailure: (failure: CliFailure) => CliExitCode;
}

async function executeLockedRollback(
  params: ManualRollbackParams, installPaths: ResolvedInstallPaths, rt: ResolvedRuntimePaths, receipt: InstallReceipt, warningText: string,
): Promise<CliExitCode> {
  const ctxRes = await buildReleaseServiceOpContext({ ...params, installRoot: installPaths.installRoot });
  if (!ctxRes.ok) return params.emitFailure(ctxRes.failure);
  const stopRes = await stopInstalledService(ctxRes.opCtx);
  if (!stopRes.ok) return params.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.ROLLBACK_STOP_FAILED, { detail: stopRes.detail }, params.translator, "INTERNAL_ERROR"));
  const preRollbackPath = existsSync(rt.dbFile) ? savePreRollbackBackup(rt.dbFile, rt.backupsDir) : "none";
  if (receipt.previousBackupPath !== undefined && existsSync(receipt.previousBackupPath)) restoreSqliteFromBackup(receipt.previousBackupPath, rt.dbFile);
  const switched = await applyRollbackSwitch(receipt, installPaths.installRoot, ctxRes.platform, ctxRes.opCtx);
  if (!switched.ok) return params.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.ROLLBACK_TARGET_MISSING, { detail: switched.detail }, params.translator));
  clearUpgradeState(rt.stateDir);
  const restarted = await startOrRestartInstalledService({ ...ctxRes.opCtx, explicitPortOverride: false });
  if (!restarted.ok) return params.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.ROLLBACK_RESTART_FAILED, { detail: restarted.detail, logDir: ctxRes.opCtx.logDir }, params.translator, "BACKEND_UNAVAILABLE"));
  const summary = params.translator(CLI_DETAIL_I18N_KEYS.ROLLBACK_SUCCESS, { targetLabel: switched.targetLabel, preRollbackPath });
  if (params.json) params.emitJsonStdout({ ok: true, mode: "rollback", target: switched.targetLabel, preRollbackPath, warning: warningText, summary });
  else params.writeStdout(`${summary}\n`);
  return CLI_EXIT_CODES.OK;
}

export async function handleManualRollback(params: ManualRollbackParams): Promise<CliExitCode> {
  const optHome = params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {};
  const [installPaths, rt] = [resolveInstallPaths({ env: params.env, homeDir: params.homeDir, ...optHome }), resolveRuntimePaths({ env: params.env, homeDir: params.homeDir, ...optHome })];
  const warningText = params.translator(CLI_DETAIL_I18N_KEYS.ROLLBACK_WARNING, { preRollbackPattern: join(rt.backupsDir, "pre-rollback-<timestamp>.sqlite") });
  if (!params.json) params.writeStdout(`${warningText}\n`);
  if (!params.yes && !process.stdin.isTTY) return params.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.ROLLBACK_CONFIRM_REQUIRED, {}, params.translator));
  const [receiptRes, stateRes] = [await readInstallReceipt(installPaths.installRoot), await readUpgradeState(rt.stateDir)];
  const receipt = receiptRes.ok ? receiptRes.receipt : (stateRes.ok ? (stateRes.state.previousReceipt ?? null) : null);
  const ext = detectExternalPackageManager({ receipt, installRoot: installPaths.installRoot, launcherPath: installPaths.launcherFile, execPath: params.adapter.execPath });
  if (ext.external) return params.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_EXTERNAL_PM_REFUSED, { command: "upgrade --rollback", reason: ext.reason ?? "external" }, params.translator));
  if (receipt === null || (receipt.previousVersion === undefined && receipt.previousServiceBackup === undefined)) {
    return params.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.ROLLBACK_TARGET_MISSING, { detail: receiptRes.ok ? "no previousVersion recorded" : receiptRes.detail }, params.translator));
  }
  const lock = await acquireUpgradeLock({ stateDir: rt.stateDir, isProcessAlive: (pid) => checkAdapterProcessAlive(params.adapter, pid) });
  if (!lock.ok) return params.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_LOCK_HELD, { pid: lock.holderPid ?? "unknown" }, params.translator, "BACKEND_UNAVAILABLE"));
  try { return await executeLockedRollback(params, installPaths, rt, receipt, warningText); } finally { lock.release(); }
}
