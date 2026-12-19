import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { RELEASE_PUBLIC_KEY_REPO_PATH, resolveReleaseTarget, type InstallMethod, type InstallReceipt } from "@orca-board/contract";
import {
  DEFAULT_SERVER_PORT, ORCHESTRATION_OVERRIDE_FILE_NAME, SUPPORTED_SQLITE_SCHEMA_VERSION, acquireUpgradeLock,
  detectExternalPackageManager, diffOrchestrationTableModels, installShimsFromSnapshot, loadOrchestrationConfig,
  moveStagedVersionIntoVersionsAtomic, pickUpgradeBeforeBackupName, readInstallReceipt, readUpgradeState,
  replaceSymlinkAtomic, resolveInstallPaths, resolvePrivateGitleaksConfigFile, resolveRuntimePaths,
  rotateUpgradeBeforeBackups, writeAtomicSqliteBackupFile, writeUpgradeStateAtomic, type OrchestrationTableModelDiff,
} from "@orca-board/host-runtime";
import { GIT_AI_ENV_WHITELIST, GIT_FAST_PATH_REV_PARSE_FLAGS, GIT_GLOBAL_BOOLEAN_FLAGS, GIT_GLOBAL_EQUALS_FLAGS, GIT_GLOBAL_EXIT_FLAGS, GIT_GLOBAL_VALUE_FLAGS, GIT_GUARD_DENIED_ENV_KEYS } from "@orca-board/outbound-args";
import { z } from "zod";
import { formatBuiltinCommandHelp, invalidOptionFailure } from "../api-definition/arg-router.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS, defaultCliTranslator, type CliFailure, type CliTranslator } from "../shared/messages.ts";
import { DEFAULT_SERVICE_READY_TIMEOUT_MS, stopInstalledService } from "../system-service/service-command.ts";
import { probeServerHealth } from "../system-service/service-platform.ts";
import { resolveManagedInstallPaths } from "../system-service/service-spec.ts";
import { readInstalledReleaseMetadata } from "./artifact-verify.ts";
import { extractVerifiedReleaseArchive, type ExtractArchiveErrorCode } from "./extract.ts";
import { deriveVersionDirBuildId, stageCheckoutIntoDir, validateGitCheckout, type CheckoutBuilder, type CheckoutValidationErrorCode } from "./setup-adopt-checkout.ts";
import { findExecutableOnPath } from "./setup-checks.ts";
import type { ReleaseBuiltinContext } from "./setup-command.ts";
import {
  buildReleaseFailure, buildReleaseServiceOpContext, checkAdapterProcessAlive, executeAutoRollbackAfterFailure,
  exportReadOnlySqliteVacuum, finalizeVerifiedUpgrade, handleManualRollback, safeRealpath, startOrRestartInstalledService, verifyRunningVersionThreePoint,
} from "./upgrade-rollback.ts";

const UserVersionRowSchema = z.object({ user_version: z.number().int().nonnegative() });
const QuickCheckRowSchema = z.object({ quick_check: z.string() });
const ORCH_REL_PATH = join("app", "packages", "host-runtime", "src", "config", "orchestration-tables.toml");
const GIT_FAST_POLICY = {
  deniedEnvKeys: GIT_GUARD_DENIED_ENV_KEYS, envWhitelist: GIT_AI_ENV_WHITELIST, globalValueFlags: GIT_GLOBAL_VALUE_FLAGS,
  globalExitFlags: GIT_GLOBAL_EXIT_FLAGS, globalBooleanFlags: GIT_GLOBAL_BOOLEAN_FLAGS, globalEqualsFlags: GIT_GLOBAL_EQUALS_FLAGS, revParseFlags: GIT_FAST_PATH_REV_PARSE_FLAGS,
};
interface ParsedUpgradeArgs {
  readonly archive?: string; readonly manifest?: string; readonly signature?: string; readonly fromCheckout?: string;
  readonly rollback: boolean; readonly resume: boolean; readonly yes: boolean; readonly json: boolean;
  readonly orcaHomeOverride?: string; readonly portOverride?: string; readonly timeoutMs?: number;
}

function parseUpgradeArgs(args: readonly string[], translator?: CliTranslator): { readonly ok: true; readonly help: true } | { readonly ok: true; readonly help: false; readonly data: ParsedUpgradeArgs } | { readonly ok: false; readonly failure: CliFailure } {
  try {
    const p = parseArgs({
      args: [...args], strict: true, allowPositionals: false,
      options: {
        help: { type: "boolean", short: "h" }, archive: { type: "string" }, manifest: { type: "string" }, signature: { type: "string" },
        "from-checkout": { type: "string" }, rollback: { type: "boolean" }, resume: { type: "boolean" }, yes: { type: "boolean", short: "y" },
        json: { type: "boolean" }, "orca-home": { type: "string" }, port: { type: "string" }, "timeout-ms": { type: "string" },
      },
    });
    if (p.values.help === true) return { ok: true, help: true };
    const rawTimeout = p.values["timeout-ms"];
    const timeoutMs = rawTimeout !== undefined ? Number.parseInt(rawTimeout.trim(), 10) : undefined;
    if (rawTimeout !== undefined && (!/^\d+$/u.test(rawTimeout.trim()) || (timeoutMs ?? 0) < 500 || (timeoutMs ?? 0) > 120_000)) {
      return { ok: false, failure: invalidOptionFailure("timeout-ms", "invalid_timeout", translator) };
    }
    return {
      ok: true, help: false,
      data: {
        rollback: p.values.rollback === true, resume: p.values.resume === true, yes: p.values.yes === true, json: p.values.json === true,
        ...(p.values.archive !== undefined ? { archive: p.values.archive } : {}), ...(p.values.manifest !== undefined ? { manifest: p.values.manifest } : {}),
        ...(p.values.signature !== undefined ? { signature: p.values.signature } : {}), ...(p.values["from-checkout"] !== undefined ? { fromCheckout: p.values["from-checkout"] } : {}),
        ...(p.values["orca-home"] !== undefined ? { orcaHomeOverride: p.values["orca-home"] } : {}), ...(p.values.port !== undefined ? { portOverride: p.values.port } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
    };
  } catch (err: unknown) {
    return { ok: false, failure: invalidOptionFailure("args", err instanceof Error ? err.message : "parse_error", translator) };
  }
}

function formatUpgradeHelp(contractVersion: string, translator: CliTranslator = defaultCliTranslator): string {
  return formatBuiltinCommandHelp("upgrade [options]", CLI_DETAIL_I18N_KEYS.COMMAND_UPGRADE_SUMMARY, [
    `  --archive <file>        ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ARCHIVE)}`,
    `  --manifest <file>       ${translator(CLI_DETAIL_I18N_KEYS.OPTION_MANIFEST)}`,
    `  --signature <file>      ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SIGNATURE)}`,
    `  --from-checkout <path>  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_FROM_CHECKOUT)}`,
    `  --rollback              ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ROLLBACK)}`,
    `  --resume                ${translator(CLI_DETAIL_I18N_KEYS.OPTION_RESUME)}`,
    `  -y, --yes               ${translator(CLI_DETAIL_I18N_KEYS.OPTION_YES)}`,
    `  --json                  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_JSON)}`,
    `  --orca-home <dir>       ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
    `  --port <port>           ${translator(CLI_DETAIL_I18N_KEYS.OPTION_PORT, { port: DEFAULT_SERVER_PORT })}`,
    `  --timeout-ms <ms>       ${translator(CLI_DETAIL_I18N_KEYS.OPTION_TIMEOUT_MS, { timeoutMs: DEFAULT_SERVICE_READY_TIMEOUT_MS })}`,
  ], contractVersion, translator);
}

function mapVerifyFailure(res: { readonly code: ExtractArchiveErrorCode; readonly message: string; readonly installedSeq?: number; readonly candidateSeq?: number }, translator: CliTranslator): CliFailure {
  if (res.code === "SEQUENCE_ROLLBACK") return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_DOWNGRADE_REFUSED, { installedSeq: res.installedSeq ?? 0, candidateSeq: res.candidateSeq ?? 0 }, translator);
  if (res.code === "ARTIFACT_SHA256_MISMATCH" || res.code === "ARTIFACT_SIZE_MISMATCH" || res.code === "MANIFEST_HASH_MISMATCH") {
    return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_CHECKSUM_FAILED, { code: res.code, detail: res.message }, translator);
  }
  const key = res.code.includes("SIGNATURE") || res.code.includes("KEY") ? CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_SIGNATURE_FAILED : CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_GENERIC_FAILED;
  return buildReleaseFailure(key, { code: res.code, detail: res.message }, translator);
}

function dryRunSqliteMigrationOnTempCopy(dbFile: string, stagingDir: string, translator: CliTranslator): CliFailure | null {
  if (!existsSync(dbFile)) return null;
  const copyPath = join(stagingDir, `.preflight-db-${randomBytes(4).toString("hex")}.sqlite`);
  try {
    exportReadOnlySqliteVacuum(dbFile, copyPath);
    const copyDb = new DatabaseSync(copyPath);
    try {
      const qc = QuickCheckRowSchema.parse(copyDb.prepare("PRAGMA quick_check").get()).quick_check;
      if (qc !== "ok") return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_PREFLIGHT_DB_FAILED, { detail: `quick_check=${qc}` }, translator);
      const uv = UserVersionRowSchema.parse(copyDb.prepare("PRAGMA user_version").get()).user_version;
      if (uv > SUPPORTED_SQLITE_SCHEMA_VERSION) return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_PREFLIGHT_DB_FAILED, { detail: `user_version ${String(uv)} > ${String(SUPPORTED_SQLITE_SCHEMA_VERSION)}` }, translator);
      copyDb.exec(`BEGIN IMMEDIATE; PRAGMA user_version = ${String(SUPPORTED_SQLITE_SCHEMA_VERSION)}; ROLLBACK;`);
      return null;
    } finally { copyDb.close(); }
  } catch (err: unknown) {
    return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_PREFLIGHT_DB_FAILED, { detail: err instanceof Error ? err.message : String(err) }, translator);
  } finally { rmSync(copyPath, { force: true }); }
}

async function runFourPreflightChecks(params: {
  readonly stagingDir: string; readonly installRoot: string; readonly configDir: string; readonly dbFile: string;
  readonly orcaHomeOverride?: string; readonly portOverride?: string; readonly ctx: ReleaseBuiltinContext;
}): Promise<{ readonly ok: true; readonly port: number; readonly modelDiff: OrchestrationTableModelDiff } | { readonly ok: false; readonly failure: CliFailure }> {
  const nodeRes = await params.ctx.adapter.runCommand(join(params.stagingDir, "bin", "node"), ["--version"], 5_000);
  if (nodeRes.spawnErrorCode !== null || nodeRes.timedOut || nodeRes.exitCode !== 0 || nodeRes.stdout.trim().length === 0) {
    const errText = nodeRes.stderr.trim();
    return { ok: false, failure: buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_PREFLIGHT_NODE_FAILED, { detail: errText.length > 0 ? errText : (nodeRes.spawnErrorCode ?? `exit=${String(nodeRes.exitCode)}`) }, params.ctx.translator) };
  }
  const cfgRes = await params.ctx.resolveConfig({ ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}), ...(params.portOverride !== undefined ? { portOverride: params.portOverride } : {}) });
  if (!cfgRes.ok) return cfgRes;
  try { await loadOrchestrationConfig({ localOverridePath: join(params.configDir, ORCHESTRATION_OVERRIDE_FILE_NAME), env: params.ctx.env }); } catch (err: unknown) {
    return { ok: false, failure: buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_PREFLIGHT_ORCH_FAILED, { detail: err instanceof Error ? err.message : String(err) }, params.ctx.translator) };
  }
  const dbErr = dryRunSqliteMigrationOnTempCopy(params.dbFile, params.stagingDir, params.ctx.translator);
  if (dbErr !== null) return { ok: false, failure: dbErr };
  const [oldOrch, newOrch] = [join(params.installRoot, "current", ORCH_REL_PATH), join(params.stagingDir, ORCH_REL_PATH)];
  return { ok: true, port: cfgRes.config.port, modelDiff: diffOrchestrationTableModels(existsSync(oldOrch) ? readFileSync(oldOrch, "utf8") : null, existsSync(newOrch) ? readFileSync(newOrch, "utf8") : null) };
}

async function tryRefreshShimsBestEffort(newVersionDir: string, installPaths: ReturnType<typeof resolveInstallPaths>, env: Readonly<Record<string, string | undefined>>, homeDir: string): Promise<void> {
  const snapDir = join(newVersionDir, "app", "shims");
  if (!existsSync(join(snapDir, "manifest.json"))) return;
  const bundledGl = join(newVersionDir, "bin", "gitleaks");
  try {
    await installShimsFromSnapshot({
      snapshotSourceDir: snapDir, gitleaksSourcePath: existsSync(bundledGl) ? bundledGl : findExecutableOnPath("gitleaks", env["PATH"]),
      installRoot: installPaths.installRoot, binDir: installPaths.binDir, shimsDir: installPaths.shimsDir,
      privateConfigPath: resolvePrivateGitleaksConfigFile({ env, homeDir }), fastPathPolicy: GIT_FAST_POLICY,
      ...(env["PATH"] !== undefined ? { envPath: env["PATH"] } : {}),
    });
  } catch (err: unknown) { if (!(err instanceof Error)) throw err; }
}

const CHECKOUT_REASON_KEYS: Readonly<Record<CheckoutValidationErrorCode, (typeof CLI_DETAIL_I18N_KEYS)[keyof typeof CLI_DETAIL_I18N_KEYS]>> = {
  not_git: CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_NOT_GIT, dirty: CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_DIRTY,
  not_ancestor: CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_NOT_ANCESTOR, sha_failed: CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_SHA_FAILED,
};

async function stageUpgradeCandidate(
  args: ParsedUpgradeArgs, stagingDir: string, installRoot: string, currentSeq: number, ctx: ReleaseBuiltinContext, checkoutBuilder?: CheckoutBuilder,
): Promise<{ readonly ok: true; readonly versionId: string; readonly releaseSeq: number | null; readonly buildId: string; readonly method: InstallMethod } | { readonly ok: false; readonly failure: CliFailure }> {
  if (args.fromCheckout !== undefined) {
    const gitRes = await validateGitCheckout(args.fromCheckout, ctx.adapter);
    if (!gitRes.ok) return { ok: false, failure: buildReleaseFailure(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_CHECKOUT_INVALID, { detail: ctx.translator(CHECKOUT_REASON_KEYS[gitRes.code]) }, ctx.translator) };
    const staged = await stageCheckoutIntoDir({ checkoutPath: args.fromCheckout, shortSha: gitRes.shortSha, installRoot, stagingDir, adapter: ctx.adapter, ...(checkoutBuilder !== undefined ? { checkoutBuilder } : {}) });
    return staged.ok ? { ok: true, versionId: staged.versionId, releaseSeq: null, buildId: staged.buildId, method: "checkout" } : { ok: false, failure: buildReleaseFailure(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_CHECKOUT_BUILD_FAILED, { detail: staged.detail }, ctx.translator, "INTERNAL_ERROR") };
  }
  const target = resolveReleaseTarget(ctx.adapter.platform, process.arch);
  if (target === null) return { ok: false, failure: buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_TARGET_UNSUPPORTED, { platform: ctx.adapter.platform, arch: process.arch }, ctx.translator) };
  let manifestBytes: Buffer;
  let signatureBytes: Buffer;
  try { [manifestBytes, signatureBytes] = [readFileSync(args.manifest ?? ""), readFileSync(args.signature ?? "")]; } catch (err: unknown) {
    return { ok: false, failure: buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_GENERIC_FAILED, { code: "READ_FAILED", detail: err instanceof Error ? err.message : String(err) }, ctx.translator) };
  }
  const extracted = await extractVerifiedReleaseArchive({ archivePath: args.archive ?? "", manifestBytes, signatureBytes, currentReleaseSeq: currentSeq, target, destDir: stagingDir, publicKeyPath: join(installRoot, "current", "app", RELEASE_PUBLIC_KEY_REPO_PATH) });
  if (!extracted.ok) return { ok: false, failure: mapVerifyFailure(extracted, ctx.translator) };
  const buildId = extracted.metadata.buildId ?? deriveVersionDirBuildId(stagingDir) ?? `v${extracted.manifest.version}`;
  return { ok: true, versionId: extracted.manifest.version, releaseSeq: extracted.manifest.releaseSeq, buildId, method: "official-script" };
}

async function handleUpgradeResume(
  args: ParsedUpgradeArgs, installPaths: ReturnType<typeof resolveInstallPaths>, rt: ReturnType<typeof resolveRuntimePaths>, previousReceipt: InstallReceipt | null, ctx: ReleaseBuiltinContext,
): Promise<CliExitCode> {
  const stateRes = await readUpgradeState(rt.stateDir);
  if (!stateRes.ok) return ctx.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_RESUME_MISSING_STATE, {}, ctx.translator));
  const st = stateRes.state;
  const ctxRes = await buildReleaseServiceOpContext({ env: ctx.env, homeDir: ctx.homeDir, installRoot: installPaths.installRoot, ...(args.orcaHomeOverride !== undefined ? { orcaHomeOverride: args.orcaHomeOverride } : {}), ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}), adapter: ctx.adapter, translator: ctx.translator });
  if (!ctxRes.ok) return ctx.emitFailure(ctxRes.failure);
  const targetDir = join(installPaths.installRoot, "versions", st.toVersion);
  if (!existsSync(targetDir)) return ctx.emitFailure(await executeAutoRollbackAfterFailure({ opCtx: ctxRes.opCtx, installRoot: installPaths.installRoot, stateDir: rt.stateDir, dbFile: rt.dbFile, fromVersion: st.fromVersion, backupPath: st.backupPath ?? null, previousReceipt: st.previousReceipt ?? previousReceipt, reason: "target version missing", translator: ctx.translator }));
  await replaceSymlinkAtomic(join(installPaths.installRoot, "current"), join("versions", st.toVersion));
  const metaRes = await readInstalledReleaseMetadata(targetDir);
  const toSeq = st.toReleaseSeq !== undefined ? st.toReleaseSeq : (metaRes.ok ? metaRes.metadata.releaseSeq : null);
  const toBuildId = st.toBuildId ?? (metaRes.ok ? metaRes.metadata.buildId : undefined) ?? deriveVersionDirBuildId(targetDir) ?? "";
  const verifyArgs = { baseUrl: ctxRes.opCtx.baseUrl, adapter: ctx.adapter, versionDir: targetDir, expectedVersion: st.toVersion, expectedBuildId: toBuildId, expectedReleaseSeq: toSeq, previousPid: st.previousPid ?? null, checkPidChanged: st.previousPid !== undefined && st.previousPid !== null, translator: ctx.translator };
  let check = await verifyRunningVersionThreePoint(verifyArgs);
  if (!check.ok) {
    const started = await startOrRestartInstalledService(ctxRes.opCtx);
    check = started.ok ? await verifyRunningVersionThreePoint(verifyArgs) : { ok: false, reason: started.detail };
  }
  if (!check.ok) return ctx.emitFailure(await executeAutoRollbackAfterFailure({ opCtx: ctxRes.opCtx, installRoot: installPaths.installRoot, stateDir: rt.stateDir, dbFile: rt.dbFile, fromVersion: st.fromVersion, backupPath: st.backupPath ?? null, previousReceipt: st.previousReceipt ?? previousReceipt, reason: check.reason, translator: ctx.translator }));
  return finalizeVerifiedUpgrade({ installPaths, rt, fromVersion: st.fromVersion, toVersion: st.toVersion, toSeq, toBuildId, method: st.installMethod ?? (toSeq === null ? "checkout" : "official-script"), backupPath: st.backupPath ?? null, previousReceipt: st.previousReceipt ?? previousReceipt, port: ctxRes.opCtx.port, modelDiff: null, json: args.json, ctx });
}

async function inspectCurrentVersion(curLink: string, receipt: InstallReceipt | null): Promise<{ readonly fromVersion: string; readonly currentSeq: number }> {
  const fromVersion = existsSync(curLink) ? basename(readlinkSync(curLink)) : (receipt?.version ?? "");
  const curMeta = existsSync(curLink) ? await readInstalledReleaseMetadata(curLink) : null;
  const metaSeq = curMeta?.ok === true && curMeta.metadata.releaseSeq !== null ? curMeta.metadata.releaseSeq : 0;
  return { fromVersion, currentSeq: Math.max(0, metaSeq, receipt?.releaseSeq ?? 0) };
}

function createUpgradeBeforeBackupIfDbExists(rt: ReturnType<typeof resolveRuntimePaths>, fromVersion: string): string | null {
  if (!existsSync(rt.dbFile)) return null;
  const label = fromVersion.length > 0 ? fromVersion : "current";
  return writeAtomicSqliteBackupFile({ backupsDir: rt.backupsDir, fileName: pickUpgradeBeforeBackupName(rt.backupsDir, label), exportToTempPath: (tmp) => { exportReadOnlySqliteVacuum(rt.dbFile, tmp); } });
}

async function performStagedUpgrade(params: {
  readonly args: ParsedUpgradeArgs; readonly portNum: number | undefined; readonly stagingDir: string;
  readonly installPaths: ReturnType<typeof resolveInstallPaths>; readonly rt: ReturnType<typeof resolveRuntimePaths>;
  readonly receipt: InstallReceipt | null; readonly ctx: ReleaseBuiltinContext; readonly checkoutBuilder?: CheckoutBuilder;
}): Promise<CliExitCode> {
  const { args, stagingDir, installPaths, rt, receipt, ctx } = params;
  const optHome = args.orcaHomeOverride !== undefined ? { orcaHomeOverride: args.orcaHomeOverride } : {};
  const curLink = join(installPaths.installRoot, "current");
  const { fromVersion, currentSeq } = await inspectCurrentVersion(curLink, receipt);
  const candidate = await stageUpgradeCandidate(args, stagingDir, installPaths.installRoot, currentSeq, ctx, params.checkoutBuilder);
  if (!candidate.ok) return ctx.emitFailure(candidate.failure);
  const preflight = await runFourPreflightChecks({ stagingDir, installRoot: installPaths.installRoot, configDir: rt.configDir, dbFile: rt.dbFile, ...optHome, ...(args.portOverride !== undefined ? { portOverride: args.portOverride } : {}), ctx });
  if (!preflight.ok) return ctx.emitFailure(preflight.failure);
  const ctxRes = await buildReleaseServiceOpContext({ env: ctx.env, homeDir: ctx.homeDir, installRoot: installPaths.installRoot, ...optHome, ...(params.portNum !== undefined ? { portOverride: params.portNum } : {}), fallbackPort: preflight.port, ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}), adapter: ctx.adapter, translator: ctx.translator });
  if (!ctxRes.ok) return ctx.emitFailure(ctxRes.failure);
  const preHealth = await probeServerHealth(ctxRes.opCtx.baseUrl, ctx.adapter.fetchImpl);
  const stopRes = await stopInstalledService(ctxRes.opCtx);
  if (!stopRes.ok) return ctx.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_STOP_OLD_FAILED, { detail: stopRes.detail }, ctx.translator, "INTERNAL_ERROR"));
  const previousPid = stopRes.data.previousPid ?? (preHealth.ok ? preHealth.pid : null);
  const backupPath = createUpgradeBeforeBackupIfDbExists(rt, fromVersion);
  const baseState = { fromVersion, toVersion: candidate.versionId, toReleaseSeq: candidate.releaseSeq, toBuildId: candidate.buildId, installMethod: candidate.method, backupPath, previousPid, previousReceipt: receipt, startedAt: new Date().toISOString() };
  writeUpgradeStateAtomic(rt.stateDir, { ...baseState, phase: "backed_up" });
  if (backupPath !== null) await rotateUpgradeBeforeBackups({ backupsDir: rt.backupsDir, stateDir: rt.stateDir, extraProtectedPaths: [backupPath] });
  const newVersionDir = moveStagedVersionIntoVersionsAtomic(stagingDir, installPaths.installRoot, candidate.versionId);
  await tryRefreshShimsBestEffort(newVersionDir, installPaths, ctx.env, ctx.homeDir);
  writeUpgradeStateAtomic(rt.stateDir, { ...baseState, phase: "starting" });
  await replaceSymlinkAtomic(curLink, join("versions", candidate.versionId));
  const started = await startOrRestartInstalledService(ctxRes.opCtx);
  const verified = started.ok
    ? await verifyRunningVersionThreePoint({ baseUrl: ctxRes.opCtx.baseUrl, adapter: ctx.adapter, versionDir: newVersionDir, expectedVersion: candidate.versionId, expectedBuildId: candidate.buildId, expectedReleaseSeq: candidate.releaseSeq, previousPid, checkPidChanged: previousPid !== null, translator: ctx.translator })
    : { ok: false as const, reason: started.detail };
  if (!verified.ok) return ctx.emitFailure(await executeAutoRollbackAfterFailure({ opCtx: ctxRes.opCtx, installRoot: installPaths.installRoot, stateDir: rt.stateDir, dbFile: rt.dbFile, fromVersion, backupPath, previousReceipt: receipt, reason: verified.reason, translator: ctx.translator }));
  return finalizeVerifiedUpgrade({ installPaths, rt, fromVersion, toVersion: candidate.versionId, toSeq: candidate.releaseSeq, toBuildId: candidate.buildId, method: candidate.method, backupPath, previousReceipt: receipt, port: ctxRes.opCtx.port, modelDiff: preflight.modelDiff, json: args.json, ctx });
}

function validateUpgradeModeFlags(args: ParsedUpgradeArgs, translator: CliTranslator): CliFailure | null {
  const hasRelease = args.archive !== undefined || args.manifest !== undefined || args.signature !== undefined;
  const modeCount = [args.rollback, args.resume, args.fromCheckout !== undefined, hasRelease].filter(Boolean).length;
  if (modeCount > 1 || (hasRelease && (args.archive === undefined || args.manifest === undefined || args.signature === undefined))) {
    return invalidOptionFailure("args", "conflicting_or_incomplete_upgrade_source", translator);
  }
  return modeCount === 0 ? buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_SOURCE_REQUIRED, {}, translator) : null;
}

async function verifyUpgradePreconditions(args: ParsedUpgradeArgs, installPaths: ReturnType<typeof resolveInstallPaths>, receipt: InstallReceipt | null, ctx: ReleaseBuiltinContext): Promise<CliFailure | null> {
  const [entryPath, entryRealPath] = [process.argv[1], safeRealpath(process.argv[1])];
  const ext = detectExternalPackageManager({ receipt, installRoot: installPaths.installRoot, launcherPath: installPaths.launcherFile, execPath: ctx.adapter.execPath, ...(entryPath !== undefined ? { entryPath } : {}), ...(entryRealPath !== undefined ? { entryRealPath } : {}) });
  if (ext.external) return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_EXTERNAL_PM_REFUSED, { command: "upgrade", reason: ext.reason ?? "external" }, ctx.translator);
  if (!args.yes && !process.stdin.isTTY) return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_CONFIRM_REQUIRED, {}, ctx.translator);
  if (args.fromCheckout === undefined) return null;
  const svcCtx = await buildReleaseServiceOpContext({ env: ctx.env, homeDir: ctx.homeDir, installRoot: installPaths.installRoot, ...(args.orcaHomeOverride !== undefined ? { orcaHomeOverride: args.orcaHomeOverride } : {}), adapter: ctx.adapter, translator: ctx.translator });
  if (!svcCtx.ok) return svcCtx.failure;
  const svcText = await ctx.adapter.readFileIfExists(svcCtx.opCtx.spec.paths.serviceFile);
  return svcText === null || !svcText.includes(resolveManagedInstallPaths(installPaths.installRoot).nodePath)
    ? buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_CHECKOUT_UNMANAGED_SERVICE, { path: args.fromCheckout }, ctx.translator) : null;
}

async function runLockedUpgradeOrResume(args: ParsedUpgradeArgs, portNum: number | undefined, params: ReleaseBuiltinContext, checkoutBuilder?: CheckoutBuilder): Promise<CliExitCode> {
  const optHome = args.orcaHomeOverride !== undefined ? { orcaHomeOverride: args.orcaHomeOverride } : {};
  const [installPaths, rt] = [resolveInstallPaths({ env: params.env, homeDir: params.homeDir, ...optHome }), resolveRuntimePaths({ env: params.env, homeDir: params.homeDir, ...optHome })];
  const receiptRes = await readInstallReceipt(installPaths.installRoot);
  const receipt = receiptRes.ok ? receiptRes.receipt : null;
  const preErr = await verifyUpgradePreconditions(args, installPaths, receipt, params);
  if (preErr !== null) return params.emitFailure(preErr);
  const lock = await acquireUpgradeLock({ stateDir: rt.stateDir, isProcessAlive: (pid) => checkAdapterProcessAlive(params.adapter, pid) });
  if (!lock.ok) return params.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_LOCK_HELD, { pid: lock.holderPid ?? "unknown" }, params.translator, "BACKEND_UNAVAILABLE"));
  const stagingDir = join(installPaths.installRoot, "staging", `up-${randomBytes(5).toString("hex")}`);
  try { return args.resume ? await handleUpgradeResume(args, installPaths, rt, receipt, params) : await performStagedUpgrade({ args, portNum, stagingDir, installPaths, rt, receipt, ctx: params, ...(checkoutBuilder !== undefined ? { checkoutBuilder } : {}) }); }
  finally { rmSync(stagingDir, { recursive: true, force: true }); lock.release(); }
}

export async function executeUpgradeBuiltinWithOptions(params: ReleaseBuiltinContext, checkoutBuilder?: CheckoutBuilder): Promise<CliExitCode> {
  const parsed = parseUpgradeArgs(params.args, params.translator);
  if (!parsed.ok) return params.emitFailure(parsed.failure);
  if (parsed.help || params.globals.help) { params.writeStdout(formatUpgradeHelp(params.contractVersion, params.translator)); return CLI_EXIT_CODES.OK; }
  const args: ParsedUpgradeArgs = { ...parsed.data, ...(parsed.data.orcaHomeOverride === undefined && params.globals.orcaHome !== undefined ? { orcaHomeOverride: params.globals.orcaHome } : {}) };
  const flagErr = validateUpgradeModeFlags(args, params.translator);
  if (flagErr !== null) return params.emitFailure(flagErr);
  const portNum = args.portOverride !== undefined && /^\d+$/u.test(args.portOverride) ? Number.parseInt(args.portOverride, 10) : undefined;
  if (!args.rollback) return runLockedUpgradeOrResume(args, portNum, params, checkoutBuilder);
  return handleManualRollback({ yes: args.yes, json: args.json, ...(args.orcaHomeOverride !== undefined ? { orcaHomeOverride: args.orcaHomeOverride } : {}), ...(portNum !== undefined ? { portOverride: portNum } : {}), ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}), env: params.env, homeDir: params.homeDir, adapter: params.adapter, translator: params.translator, writeStdout: params.writeStdout, emitJsonStdout: params.emitJsonStdout, emitFailure: params.emitFailure });
}
export function handleUpgradeBuiltin(params: ReleaseBuiltinContext): Promise<CliExitCode> { return executeUpgradeBuiltinWithOptions(params); }
