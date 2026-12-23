import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { RELEASE_METADATA_FILENAME, parseJson, type InstallReceipt, type SetupCommandReport } from "@orca-board/contract";
import {
  ORCA_PORT_ENV,
  assertNotOwnerCopyInIsolatedRun,
  computeHighestOfficialReleaseSeq,
  parseLaunchdPlistEnvironment,
  readInstallReceipt,
  readLatestSqliteSchemaVersion,
  resolveInstallPaths,
  resolveRuntimePaths,
  writeInstallReceiptAtomic,
} from "@orca-board/host-runtime";
import { z } from "zod";
import type { ResolvedCliConfig } from "../config/config.ts";
import { CLI_DETAIL_I18N_KEYS, type CliTranslator } from "../shared/messages.ts";
import { DEFAULT_SERVICE_READY_TIMEOUT_MS, stopInstalledService } from "../system-service/service-command.ts";
import { parseSystemdEnvFile, parseSystemdInlineEnvironment, parseSystemdUnitEnvironmentFile } from "../system-service/service-installed.ts";
import { installDarwinService, restartDarwinService } from "../system-service/service-ops-darwin.ts";
import { installLinuxService, restartLinuxService } from "../system-service/service-ops-linux.ts";
import { probeServerHealth, type ServicePlatformAdapter } from "../system-service/service-platform.ts";
import {
  buildServiceEnvironment, normalizeServicePlatform, resolveManagedInstallPaths, resolveServiceFiles, resolveServiceIdentity,
  type ServiceDefinitionSpec, type ServiceIdentity, type ServicePaths, type ServicePlatform,
} from "../system-service/service-spec.ts";
import type { ServiceMutationOutput, ServiceOpContext, ServiceOpResult } from "../system-service/service-types.ts";
import {
  backupSqliteForAdopt, buildAndActivateFromCheckout,
  findMissingManagedEntries, restoreSqliteFromBackup, validateGitCheckout,
  type CheckoutBuilder, type CheckoutValidationErrorCode,
} from "./setup-adopt-checkout.ts";

const IntRowSchema = z.object({ n: z.number().int().nonnegative() });
const UserVersionSchema = z.object({ user_version: z.number().int().nonnegative() });
const ReleaseMetaBuildIdSchema = z.looseObject({ buildId: z.string().min(1).optional() });

function readMetadataBuildId(installRoot: string): string | null {
  const metaPath = join(installRoot, "current", RELEASE_METADATA_FILENAME);
  if (!existsSync(metaPath)) return null;
  try {
    return parseJson(readFileSync(metaPath, "utf8"), ReleaseMetaBuildIdSchema).buildId ?? null;
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError) return null;
    throw err;
  }
}

export interface AdoptOptions {
  readonly env: Readonly<Record<string, string | undefined>>; readonly homeDir: string;
  readonly config: ResolvedCliConfig; readonly adapter: ServicePlatformAdapter;
  readonly translator: CliTranslator; readonly orcaHomeOverride?: string;
  readonly fromCheckout?: string; readonly checkoutBuilder?: CheckoutBuilder; readonly timeoutMs?: number;
}

interface DbSnapshotMeta { readonly userVersion: number; readonly devices: number; readonly agents: number }
interface ExistingServiceInfo { readonly env: Readonly<Record<string, string>>; readonly oldEnvFilePath: string | null; readonly oldEnvFileText: string | null }

interface PreparedAdoptContext {
  readonly platform: ServicePlatform; readonly installRoot: string; readonly binDir: string;
  readonly identity: ServiceIdentity; readonly paths: ServicePaths; readonly oldServiceText: string;
  readonly parsedOld: ExistingServiceInfo; readonly oldRuntime: ReturnType<typeof resolveRuntimePaths>;
  readonly dbBefore: DbSnapshotMeta | null; readonly builtVersion?: string; readonly builtBuildId?: string;
}

function readDbMeta(dbFile: string): DbSnapshotMeta | null {
  if (!existsSync(dbFile)) return null;
  const target = existsSync(`${dbFile}-wal`) ? dbFile : `${pathToFileURL(dbFile).href}?immutable=1`;
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    const userVersion = UserVersionSchema.parse(db.prepare("PRAGMA user_version").get()).user_version;
    const devices = IntRowSchema.parse(db.prepare("SELECT COUNT(*) AS n FROM devices").get()).n;
    const agents = IntRowSchema.parse(db.prepare("SELECT COUNT(*) AS n FROM agent_records").get()).n;
    return { userVersion, devices, agents };
  } finally {
    db.close();
  }
}

async function parseExistingServiceEnv(platform: ServicePlatform, serviceText: string, adapter: ServicePlatformAdapter): Promise<ExistingServiceInfo> {
  if (platform === "darwin") return { env: parseLaunchdPlistEnvironment(serviceText), oldEnvFilePath: null, oldEnvFileText: null };
  const envFilePath = parseSystemdUnitEnvironmentFile(serviceText);
  const envFileText = envFilePath !== null ? await adapter.readFileIfExists(envFilePath) : null;
  const fromFile = envFileText !== null ? parseSystemdEnvFile(envFileText) : {};
  const inlineEnv: Record<string, string> = {};
  for (const line of serviceText.split(/\r?\n/u).filter((l) => l.trim().startsWith("Environment="))) {
    Object.assign(inlineEnv, parseSystemdInlineEnvironment(line.trim().slice("Environment=".length)));
  }
  return { env: { ...inlineEnv, ...fromFile }, oldEnvFilePath: envFilePath, oldEnvFileText: envFileText };
}

function buildAdoptFailure(installRoot: string, id: string, summary: string, detail?: string): SetupCommandReport {
  return { ok: false, mode: "adopt", installRoot, checks: [{ id, status: "fail", summary, ...(detail !== undefined ? { detail } : {}) }] };
}

function installServiceForPlatform(ctx: ServiceOpContext): Promise<ServiceOpResult<ServiceMutationOutput>> {
  return ctx.spec.platform === "linux" ? installLinuxService(ctx) : installDarwinService(ctx);
}

function restartServiceForPlatform(ctx: ServiceOpContext, options?: { readonly preserveExistingPlist?: boolean }): Promise<ServiceOpResult<ServiceMutationOutput>> {
  return ctx.spec.platform === "linux" ? restartLinuxService(ctx) : restartDarwinService(ctx, options);
}

const CHECKOUT_ERR_KEYS: Readonly<Record<CheckoutValidationErrorCode, (typeof CLI_DETAIL_I18N_KEYS)[keyof typeof CLI_DETAIL_I18N_KEYS]>> = {
  not_git: CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_NOT_GIT, dirty: CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_DIRTY,
  not_ancestor: CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_NOT_ANCESTOR, sha_failed: CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_CHECKOUT_SHA_FAILED,
};

async function maybeBuildFromCheckout(
  options: AdoptOptions, installRoot: string, binDir: string,
): Promise<{ readonly ok: true; readonly builtVersion?: string; readonly builtBuildId?: string } | { readonly ok: false; readonly report: SetupCommandReport }> {
  if (options.fromCheckout === undefined) return { ok: true };
  const check = await validateGitCheckout(options.fromCheckout, options.adapter);
  if (!check.ok) {
    const detail = options.translator(CHECKOUT_ERR_KEYS[check.code]);
    return { ok: false, report: buildAdoptFailure(installRoot, "adopt_checkout", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_CHECKOUT_INVALID, { detail }), detail) };
  }
  const built = await buildAndActivateFromCheckout({
    checkoutPath: options.fromCheckout, shortSha: check.shortSha, commitSha: check.commitSha,
    installRoot, binDir, adapter: options.adapter,
    ...(options.checkoutBuilder !== undefined ? { checkoutBuilder: options.checkoutBuilder } : {}),
  });
  if (!built.ok) {
    return { ok: false, report: buildAdoptFailure(installRoot, "adopt_checkout", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_CHECKOUT_BUILD_FAILED, { detail: built.detail }), built.detail) };
  }
  return { ok: true, builtVersion: built.versionId, ...(built.buildId !== undefined ? { builtBuildId: built.buildId } : {}) };
}

async function prepareAdoptContext(options: AdoptOptions, installRoot: string, binDir: string): Promise<{ readonly ok: true; readonly ctx: PreparedAdoptContext } | { readonly ok: false; readonly report: SetupCommandReport }> {
  const platform = normalizeServicePlatform(options.adapter.platform);
  if (platform === null) return { ok: false, report: buildAdoptFailure(installRoot, "adopt", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_UNSUPPORTED_PLATFORM, { platform: options.adapter.platform })) };
  const idRes = resolveServiceIdentity({ isolated: options.config.paths.isolated, ...(options.config.paths.orcaHomeRoot !== null ? { orcaHome: options.config.paths.orcaHomeRoot } : {}) });
  if (!idRes.ok) return { ok: false, report: buildAdoptFailure(installRoot, "adopt", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_INVALID_SERVICE_ID, { name: idRes.invalidName })) };
  const paths = resolveServiceFiles({ platform, homeDir: options.homeDir, env: options.env, stateDir: options.config.paths.stateDir, identity: idRes.identity });
  const oldServiceText = await options.adapter.readFileIfExists(paths.serviceFile);
  if (oldServiceText === null) return { ok: false, report: buildAdoptFailure(installRoot, "adopt", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_SERVICE_MISSING, { path: paths.serviceFile })) };
  const parsedOld = await parseExistingServiceEnv(platform, oldServiceText, options.adapter);
  const oldRuntime = resolveRuntimePaths({ env: parsedOld.env, homeDir: options.homeDir });
  const dbBefore = readDbMeta(oldRuntime.dbFile);
  const latestSchema = readLatestSqliteSchemaVersion();
  if (options.fromCheckout === undefined && dbBefore !== null && dbBefore.userVersion > latestSchema) {
    return { ok: false, report: buildAdoptFailure(installRoot, "adopt_schema", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_SCHEMA_TOO_NEW, { dbVersion: dbBefore.userVersion, supportedVersion: latestSchema })) };
  }
  const built = await maybeBuildFromCheckout(options, installRoot, binDir);
  if (!built.ok) return built;
  const missing = findMissingManagedEntries(installRoot);
  if (missing.length > 0) return { ok: false, report: buildAdoptFailure(installRoot, "adopt_preflight", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_CURRENT_INCOMPLETE, { missing: missing.join(", ") })) };
  return { ok: true, ctx: { platform, installRoot, binDir, identity: idRes.identity, paths, oldServiceText, parsedOld, oldRuntime, dbBefore, ...(built.builtVersion !== undefined ? { builtVersion: built.builtVersion } : {}), ...(built.builtBuildId !== undefined ? { builtBuildId: built.builtBuildId } : {}) } };
}

function buildAdoptedServiceContext(options: AdoptOptions, prep: PreparedAdoptContext): ServiceOpContext {
  const mergedEnv: Record<string, string | undefined> = { ...prep.parsedOld.env, ORCA_INSTALL_ROOT: prep.installRoot };
  delete mergedEnv["ORCA_BOARD_DIST_DIR"];
  const managed = resolveManagedInstallPaths(prep.installRoot);
  const env = buildServiceEnvironment({ platform: prep.platform, env: mergedEnv, homeDir: options.homeDir, nodePath: managed.nodePath });
  const spec: ServiceDefinitionSpec = { platform: prep.platform, identity: prep.identity, paths: prep.paths, nodePath: managed.nodePath, serverEntryPath: managed.serverEntryPath, environment: env };
  const port = Number.parseInt(env[ORCA_PORT_ENV] ?? String(options.config.port), 10);
  return { spec, homeDir: options.homeDir, baseUrl: `http://127.0.0.1:${String(port)}`, port, logDir: prep.oldRuntime.logDir, explicitPortOverride: true, timeoutMs: options.timeoutMs ?? DEFAULT_SERVICE_READY_TIMEOUT_MS, adapter: options.adapter, translator: options.translator };
}

async function restoreOldFilesAndRestart(params: {
  readonly newCtx: ServiceOpContext;
  readonly prep: PreparedAdoptContext;
  readonly dbBackupPath: string | null;
  readonly restoreFiles: boolean;
  readonly reason: string;
  readonly checkId: string;
  readonly translate: CliTranslator;
}): Promise<SetupCommandReport> {
  try {
    if (params.restoreFiles) {
      const mode = params.prep.platform === "darwin" ? 0o600 : 0o644;
      await params.newCtx.adapter.writeFileAtomic(params.prep.paths.serviceFile, params.prep.oldServiceText, mode);
      if (params.prep.parsedOld.oldEnvFilePath !== null && params.prep.parsedOld.oldEnvFileText !== null) {
        await params.newCtx.adapter.writeFileAtomic(params.prep.parsedOld.oldEnvFilePath, params.prep.parsedOld.oldEnvFileText, 0o600);
      }
    }
    if (params.dbBackupPath !== null && existsSync(params.dbBackupPath)) {
      restoreSqliteFromBackup(params.dbBackupPath, params.prep.oldRuntime.dbFile);
    }
    const restarted = await restartServiceForPlatform({ ...params.newCtx, explicitPortOverride: false }, { preserveExistingPlist: true });
    if (restarted.ok) {
      return buildAdoptFailure(params.prep.installRoot, params.checkId, params.translate(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_VERIFY_FAILED_REVERTED, { reason: params.reason, logDir: params.prep.oldRuntime.logDir }));
    }
    return buildAdoptFailure(params.prep.installRoot, params.checkId, params.translate(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_VERIFY_FAILED_RESTART_FAILED, { reason: `${params.reason}; ${restarted.detail}`, logDir: params.prep.oldRuntime.logDir }));
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return buildAdoptFailure(params.prep.installRoot, params.checkId, params.translate(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_VERIFY_FAILED_RESTART_FAILED, { reason: `${params.reason}; ${detail}`, logDir: params.prep.oldRuntime.logDir }));
  }
}

async function rollbackAdopt(params: {
  readonly newCtx: ServiceOpContext;
  readonly prep: PreparedAdoptContext;
  readonly backupDir: string;
  readonly dbBackupPath: string | null;
  readonly stopNew: boolean;
  readonly restoreFiles: boolean;
  readonly reason: string;
  readonly checkId?: string;
  readonly translate: CliTranslator;
}): Promise<SetupCommandReport> {
  const checkId = params.checkId ?? "adopt_verify";
  if (params.stopNew) {
    const stopRes = await stopInstalledService(params.newCtx);
    if (!stopRes.ok) {
      return buildAdoptFailure(params.prep.installRoot, "adopt_rollback", params.translate(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_VERIFY_FAILED_STOP_FAILED, { reason: params.reason, detail: stopRes.detail, backupDir: params.backupDir }));
    }
  }
  return restoreOldFilesAndRestart({
    newCtx: params.newCtx, prep: params.prep, dbBackupPath: params.dbBackupPath,
    restoreFiles: params.restoreFiles, reason: params.reason, checkId, translate: params.translate,
  });
}

async function verifyAdoptedService(params: {
  readonly opCtx: ServiceOpContext;
  readonly prep: PreparedAdoptContext;
  readonly expectedBuildId: string | null;
  readonly translate: CliTranslator;
}): Promise<{ readonly ok: true; readonly buildId: string; readonly releaseVersion: string | null; readonly releaseSeq: number | null; readonly rows: DbSnapshotMeta | null } | { readonly ok: false; readonly reason: string }> {
  const health = await probeServerHealth(params.opCtx.baseUrl, params.opCtx.adapter.fetchImpl);
  if (!health.ok || health.shuttingDown) return { ok: false, reason: params.translate(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_SERVICE_NOT_READY) };
  const buildId = health.buildId ?? "";
  if (buildId.trim().length === 0) return { ok: false, reason: params.translate(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_EMPTY_BUILD_ID) };
  if (params.expectedBuildId !== null && buildId !== params.expectedBuildId) {
    return { ok: false, reason: params.translate(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_BUILD_ID_MISMATCH, { expected: params.expectedBuildId, actual: buildId }) };
  }
  const dbAfter = readDbMeta(params.prep.oldRuntime.dbFile);
  if (params.prep.dbBefore !== null && (dbAfter === null || dbAfter.devices !== params.prep.dbBefore.devices || dbAfter.agents !== params.prep.dbBefore.agents)) {
    return { ok: false, reason: params.translate(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_DB_ROW_COUNT_CHANGED) };
  }
  return { ok: true, buildId, releaseVersion: health.releaseVersion ?? null, releaseSeq: health.releaseSeq ?? null, rows: dbAfter };
}

async function writeAdoptBackups(prep: PreparedAdoptContext, adapter: ServicePlatformAdapter): Promise<{ readonly backupDir: string; readonly dbBackupPath: string | null }> {
  const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const backupDir = join(prep.oldRuntime.stateDir, "adopt-backup", stamp);
  assertNotOwnerCopyInIsolatedRun({ dirs: [backupDir, prep.installRoot] });
  await adapter.writeFileAtomic(join(backupDir, prep.platform === "darwin" ? "service.plist" : "service.unit"), prep.oldServiceText, 0o600);
  if (prep.parsedOld.oldEnvFileText !== null) await adapter.writeFileAtomic(join(backupDir, "service.env"), prep.parsedOld.oldEnvFileText, 0o600);
  await adapter.writeFileAtomic(join(backupDir, "env.json"), `${JSON.stringify(prep.parsedOld.env, null, 2)}\n`, 0o600);
  const dbBackupPath = prep.dbBefore !== null ? backupSqliteForAdopt(prep.oldRuntime.dbFile, prep.oldRuntime.backupsDir, stamp) : null;
  return { backupDir, dbBackupPath };
}

function buildAdoptedReceipt(params: {
  readonly existing: Awaited<ReturnType<typeof readInstallReceipt>>;
  readonly prep: PreparedAdoptContext;
  readonly verified: { readonly buildId: string; readonly releaseVersion: string | null; readonly releaseSeq: number | null };
  readonly backupDir: string;
  readonly dbBackupPath: string | null;
}): InstallReceipt {
  const existingReceipt = params.existing.ok ? params.existing.receipt : null;
  const fallback: InstallReceipt = {
    installMethod: params.prep.builtVersion !== undefined ? "checkout" : "adopt",
    version: params.prep.builtVersion ?? params.verified.releaseVersion ?? "adopted",
    releaseSeq: params.prep.builtVersion !== undefined ? null : params.verified.releaseSeq,
    buildId: params.verified.buildId, installedAt: new Date().toISOString(),
  };
  const b = existingReceipt !== null && params.prep.builtVersion === undefined ? existingReceipt : fallback;
  const highestOfficial = computeHighestOfficialReleaseSeq({ candidateSeq: b.releaseSeq, receipt: existingReceipt });
  return {
    installMethod: b.installMethod, version: b.version, releaseSeq: b.releaseSeq, buildId: b.buildId, installedAt: b.installedAt,
    ...(highestOfficial > 0 ? { lastOfficialReleaseSeq: highestOfficial } : {}),
    ...(b.previousVersion !== undefined ? { previousVersion: b.previousVersion } : {}),
    ...(b.sourceRepo !== undefined ? { sourceRepo: b.sourceRepo } : {}),
    ...(b.launcherPath !== undefined ? { launcherPath: b.launcherPath } : {}),
    previousServiceBackup: params.backupDir,
    ...(params.dbBackupPath !== null ? { previousBackupPath: params.dbBackupPath } : {}),
  };
}

export async function executeSetupAdopt(options: AdoptOptions): Promise<SetupCommandReport> {
  const installPaths = resolveInstallPaths({ env: options.env, homeDir: options.homeDir, ...(options.orcaHomeOverride !== undefined ? { orcaHomeOverride: options.orcaHomeOverride } : {}) });
  const prepared = await prepareAdoptContext(options, installPaths.installRoot, installPaths.binDir);
  if (!prepared.ok) return prepared.report;
  const prep = prepared.ctx;
  const opCtx = buildAdoptedServiceContext(options, prep);

  const stopOld = await stopInstalledService(opCtx);
  if (!stopOld.ok) return buildAdoptFailure(prep.installRoot, "adopt_stop", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_STOP_FAILED, { detail: stopOld.detail }));

  const recovery: { backupDir: string; dbBackupPath: string | null; newServiceAttempted: boolean } = {
    backupDir: "", dbBackupPath: null, newServiceAttempted: false,
  };
  try {
    const backup = await writeAdoptBackups(prep, options.adapter);
    recovery.backupDir = backup.backupDir;
    recovery.dbBackupPath = backup.dbBackupPath;
    recovery.newServiceAttempted = true;
    const installRes = await installServiceForPlatform(opCtx);
    if (!installRes.ok) {
      const reason = options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_START_FAILED, { detail: installRes.detail });
      return await rollbackAdopt({ newCtx: opCtx, prep, backupDir: recovery.backupDir, dbBackupPath: recovery.dbBackupPath, stopNew: true, restoreFiles: true, reason, translate: options.translator });
    }
    const expectedBuildId = prep.builtBuildId ?? readMetadataBuildId(prep.installRoot);
    const verified = await verifyAdoptedService({ opCtx, prep, expectedBuildId, translate: options.translator });
    if (!verified.ok) {
      return await rollbackAdopt({ newCtx: opCtx, prep, backupDir: recovery.backupDir, dbBackupPath: recovery.dbBackupPath, stopNew: true, restoreFiles: true, reason: verified.reason, translate: options.translator });
    }
    const receipt = buildAdoptedReceipt({ existing: await readInstallReceipt(prep.installRoot), prep, verified, backupDir: recovery.backupDir, dbBackupPath: recovery.dbBackupPath });
    await writeInstallReceiptAtomic(prep.installRoot, receipt);
    return {
      ok: true, mode: "adopt", installRoot: prep.installRoot, receipt,
      checks: [
        { id: "adopt_backup", status: "pass", summary: options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_BACKUP_OK), data: { backupDir: recovery.backupDir, dbBackupPath: recovery.dbBackupPath } },
        { id: "adopt_switch", status: "pass", summary: options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_SWITCH_OK) },
        { id: "adopt_verify", status: "pass", summary: options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_VERIFY_OK), data: { buildId: verified.buildId, rows: verified.rows } },
      ],
    };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    const reason = options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_BACKUP_FAILED, { detail });
    return rollbackAdopt({ newCtx: opCtx, prep, backupDir: recovery.backupDir, dbBackupPath: recovery.dbBackupPath, stopNew: recovery.newServiceAttempted, restoreFiles: recovery.newServiceAttempted, reason, checkId: "adopt_backup", translate: options.translator });
  }
}
