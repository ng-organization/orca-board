import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { RELEASE_METADATA_FILENAME, parseJson, type InstallReceipt, type SetupCommandReport } from "@orca-board/contract";
import {
  ORCA_PORT_ENV,
  SUPPORTED_SQLITE_SCHEMA_VERSION,
  assertNotOwnerCopyInIsolatedRun,
  parseLaunchdPlistEnvironment,
  readInstallReceipt,
  resolveInstallPaths,
  resolveRuntimePaths,
  writeInstallReceiptAtomic,
} from "@orca-board/host-runtime";
import { z } from "zod";
import type { ResolvedCliConfig } from "../config/config.ts";
import { CLI_DETAIL_I18N_KEYS, type CliTranslator } from "../shared/messages.ts";
import { DEFAULT_SERVICE_READY_TIMEOUT_MS, stopInstalledService } from "../system-service/service-command.ts";
import { parseSystemdEnvFile, parseSystemdInlineEnvironment, parseSystemdUnitEnvironmentFile } from "../system-service/service-installed.ts";
import { parseLaunchctlPrintOutput, parseSystemctlShowOutput } from "../system-service/service-parsers.ts";
import { waitForServiceReady, type ManagerRuntimeSnapshot, type ServicePlatformAdapter } from "../system-service/service-platform.ts";
import {
  buildServiceEnvironment, normalizeServicePlatform, renderLaunchdPlist, renderSystemdEnvFile, renderSystemdUnit,
  resolveManagedInstallPaths, resolveServiceFiles, resolveServiceIdentity,
  type ServiceDefinitionSpec, type ServiceIdentity, type ServicePaths, type ServicePlatform,
} from "../system-service/service-spec.ts";
import type { ServiceOpContext } from "../system-service/service-types.ts";
import {
  backupSqliteForAdopt, buildAndActivateFromCheckout, findMissingManagedEntries,
  restoreSqliteFromBackup, validateGitCheckout, type CheckoutBuilder,
} from "./setup-adopt-checkout.ts";

const IntRowSchema = z.object({ n: z.number().int().nonnegative() });
const UserVersionSchema = z.object({ user_version: z.number().int().nonnegative() });
const ReleaseMetaBuildIdSchema = z.looseObject({ buildId: z.string().min(1).optional() });

export interface AdoptOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly config: ResolvedCliConfig;
  readonly adapter: ServicePlatformAdapter;
  readonly translator: CliTranslator;
  readonly orcaHomeOverride?: string;
  readonly fromCheckout?: string;
  readonly checkoutBuilder?: CheckoutBuilder;
  readonly timeoutMs?: number;
}

interface DbSnapshotMeta { readonly userVersion: number; readonly devices: number; readonly agents: number }
interface ExistingServiceInfo { readonly env: Readonly<Record<string, string>>; readonly oldEnvFilePath: string | null; readonly oldEnvFileText: string | null }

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

async function readManagerState(ctx: ServiceOpContext): Promise<ManagerRuntimeSnapshot> {
  if (ctx.spec.platform === "linux") {
    const res = await ctx.adapter.runCommand("systemctl", ["--user", "show", ctx.spec.identity.systemdUnit, "--property=LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecMainStatus"], 10_000);
    if (res.exitCode !== 0 || res.timedOut || res.spawnErrorCode !== null) return { running: false, pid: null, state: "unknown", queryFailed: true };
    const p = parseSystemctlShowOutput(res.stdout);
    const running = p.activeState === "active";
    return { running, pid: running ? p.mainPid : null, state: `${p.activeState}/${p.subState}`, activeState: p.activeState, subState: p.subState, execMainStatus: p.execMainStatus };
  }
  const domain = "gui/uid".replace("uid", String(ctx.adapter.getUid() ?? 0));
  const res = await ctx.adapter.runCommand("launchctl", ["print", `${domain}/${ctx.spec.identity.darwinLabel}`], 10_000);
  if (res.exitCode !== 0 || res.timedOut || res.spawnErrorCode !== null) return { running: false, pid: null, state: "not-loaded" };
  const p = parseLaunchctlPrintOutput(res.stdout);
  const running = p.state === "running" || p.pid !== null;
  return { running, pid: running ? p.pid : null, state: p.state, lastExitCode: p.lastExitCode };
}

async function startServiceUnit(ctx: ServiceOpContext): Promise<boolean> {
  if (ctx.spec.platform === "linux") {
    await ctx.adapter.runCommand("systemctl", ["--user", "daemon-reload"], 10_000);
    return (await ctx.adapter.runCommand("systemctl", ["--user", "start", ctx.spec.identity.systemdUnit], 10_000)).exitCode === 0;
  }
  const domain = "gui/uid".replace("uid", String(ctx.adapter.getUid() ?? 0));
  return (await ctx.adapter.runCommand("launchctl", ["bootstrap", domain, ctx.spec.paths.serviceFile], 10_000)).exitCode === 0;
}

interface PreparedAdoptContext {
  readonly platform: ServicePlatform;
  readonly installRoot: string;
  readonly binDir: string;
  readonly identity: ServiceIdentity;
  readonly paths: ServicePaths;
  readonly oldServiceText: string;
  readonly parsedOld: ExistingServiceInfo;
  readonly oldRuntime: ReturnType<typeof resolveRuntimePaths>;
  readonly dbBefore: DbSnapshotMeta | null;
  readonly builtVersion?: string;
  readonly builtBuildId?: string;
}

async function maybeBuildFromCheckout(
  options: AdoptOptions,
  installRoot: string,
  binDir: string,
): Promise<{ readonly ok: true; readonly builtVersion?: string; readonly builtBuildId?: string } | { readonly ok: false; readonly report: SetupCommandReport }> {
  if (options.fromCheckout === undefined) return { ok: true };
  const check = await validateGitCheckout(options.fromCheckout, options.adapter);
  if (!check.ok) {
    return { ok: false, report: buildAdoptFailure(installRoot, "adopt_checkout", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_CHECKOUT_INVALID, { detail: check.detail }), check.detail) };
  }
  const built = await buildAndActivateFromCheckout({
    checkoutPath: options.fromCheckout, shortSha: check.shortSha, installRoot, binDir, adapter: options.adapter,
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
  if (options.fromCheckout === undefined && dbBefore !== null && dbBefore.userVersion > SUPPORTED_SQLITE_SCHEMA_VERSION) {
    return { ok: false, report: buildAdoptFailure(installRoot, "adopt_schema", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_SCHEMA_TOO_NEW, { dbVersion: dbBefore.userVersion, supportedVersion: SUPPORTED_SQLITE_SCHEMA_VERSION })) };
  }
  const built = await maybeBuildFromCheckout(options, installRoot, binDir);
  if (!built.ok) return built;
  const missing = findMissingManagedEntries(installRoot);
  if (missing.length > 0) return { ok: false, report: buildAdoptFailure(installRoot, "adopt_preflight", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_CURRENT_INCOMPLETE, { missing: missing.join(", ") })) };
  return { ok: true, ctx: { platform, installRoot, binDir, identity: idRes.identity, paths, oldServiceText, parsedOld, oldRuntime, dbBefore, ...(built.builtVersion !== undefined ? { builtVersion: built.builtVersion } : {}), ...(built.builtBuildId !== undefined ? { builtBuildId: built.builtBuildId } : {}) } };
}

function buildAdoptedServiceContext(options: AdoptOptions, prep: PreparedAdoptContext): { readonly spec: ServiceDefinitionSpec; readonly opCtx: ServiceOpContext; readonly env: Readonly<Record<string, string>> } {
  const mergedEnv: Record<string, string | undefined> = { ...prep.parsedOld.env, ORCA_INSTALL_ROOT: prep.installRoot };
  delete mergedEnv["ORCA_BOARD_DIST_DIR"];
  const managed = resolveManagedInstallPaths(prep.installRoot);
  const env = buildServiceEnvironment({ platform: prep.platform, env: mergedEnv, homeDir: options.homeDir, nodePath: managed.nodePath });
  const spec: ServiceDefinitionSpec = { platform: prep.platform, identity: prep.identity, paths: prep.paths, nodePath: managed.nodePath, serverEntryPath: managed.serverEntryPath, environment: env };
  const port = Number.parseInt(env[ORCA_PORT_ENV] ?? String(options.config.port), 10);
  const opCtx: ServiceOpContext = { spec, homeDir: options.homeDir, baseUrl: `http://127.0.0.1:${String(port)}`, port, logDir: prep.oldRuntime.logDir, explicitPortOverride: true, timeoutMs: options.timeoutMs ?? DEFAULT_SERVICE_READY_TIMEOUT_MS, adapter: options.adapter, translator: options.translator };
  return { spec, opCtx, env };
}

async function rollbackAdopt(params: {
  readonly newCtx: ServiceOpContext;
  readonly prep: PreparedAdoptContext;
  readonly backupDir: string;
  readonly dbBackupPath: string | null;
  readonly reason: string;
  readonly translate: CliTranslator;
}): Promise<SetupCommandReport> {
  const stopRes = await stopInstalledService(params.newCtx);
  if (!stopRes.ok) {
    return buildAdoptFailure(params.prep.installRoot, "adopt_rollback", params.translate(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_VERIFY_FAILED_STOP_FAILED, { reason: params.reason, detail: stopRes.detail, backupDir: params.backupDir }));
  }
  const mode = params.prep.platform === "darwin" ? 0o600 : 0o644;
  await params.newCtx.adapter.writeFileAtomic(params.prep.paths.serviceFile, params.prep.oldServiceText, mode);
  if (params.prep.parsedOld.oldEnvFilePath !== null && params.prep.parsedOld.oldEnvFileText !== null) {
    await params.newCtx.adapter.writeFileAtomic(params.prep.parsedOld.oldEnvFilePath, params.prep.parsedOld.oldEnvFileText, 0o600);
  }
  if (params.dbBackupPath !== null && existsSync(params.dbBackupPath)) restoreSqliteFromBackup(params.dbBackupPath, params.prep.oldRuntime.dbFile);
  const restarted = await startServiceUnit(params.newCtx);
  const msgKey = restarted ? CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_VERIFY_FAILED_REVERTED : CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_VERIFY_FAILED_RESTART_FAILED;
  return buildAdoptFailure(params.prep.installRoot, "adopt_verify", params.translate(msgKey, { reason: params.reason, logDir: params.prep.oldRuntime.logDir }));
}

async function verifyAdoptedService(params: {
  readonly opCtx: ServiceOpContext;
  readonly prep: PreparedAdoptContext;
  readonly expectedBuildId: string | null;
}): Promise<{ readonly ok: true; readonly buildId: string; readonly releaseVersion: string | null; readonly releaseSeq: number | null; readonly rows: DbSnapshotMeta | null } | { readonly ok: false; readonly reason: string }> {
  const ready = await waitForServiceReady({ baseUrl: params.opCtx.baseUrl, adapter: params.opCtx.adapter, timeoutMs: params.opCtx.timeoutMs, previousPid: null, readManagerState: () => readManagerState(params.opCtx) });
  if (!ready.ready) return { ok: false, reason: ready.reason ?? "service not ready" };
  const buildId = ready.health.buildId ?? "";
  if (buildId.trim().length === 0) return { ok: false, reason: "empty /health.buildId" };
  if (params.expectedBuildId !== null && buildId !== params.expectedBuildId) return { ok: false, reason: `buildId mismatch (expected ${params.expectedBuildId}, got ${buildId})` };
  const dbAfter = readDbMeta(params.prep.oldRuntime.dbFile);
  if (params.prep.dbBefore !== null && (dbAfter === null || dbAfter.devices !== params.prep.dbBefore.devices || dbAfter.agents !== params.prep.dbBefore.agents)) {
    return { ok: false, reason: "database row count changed after switch" };
  }
  return { ok: true, buildId, releaseVersion: ready.health.releaseVersion ?? null, releaseSeq: ready.health.releaseSeq ?? null, rows: dbAfter };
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

async function writeNewServiceFiles(prep: PreparedAdoptContext, spec: ServiceDefinitionSpec, env: Readonly<Record<string, string>>, adapter: ServicePlatformAdapter): Promise<void> {
  if (prep.platform === "linux" && prep.paths.envFile !== null) {
    await adapter.writeFileAtomic(prep.paths.envFile, renderSystemdEnvFile(env), 0o600);
    await adapter.writeFileAtomic(prep.paths.serviceFile, renderSystemdUnit(spec), 0o644);
  } else {
    await adapter.writeFileAtomic(prep.paths.serviceFile, renderLaunchdPlist(spec), 0o600);
  }
}

export async function executeSetupAdopt(options: AdoptOptions): Promise<SetupCommandReport> {
  const installPaths = resolveInstallPaths({ env: options.env, homeDir: options.homeDir, ...(options.orcaHomeOverride !== undefined ? { orcaHomeOverride: options.orcaHomeOverride } : {}) });
  const prepared = await prepareAdoptContext(options, installPaths.installRoot, installPaths.binDir);
  if (!prepared.ok) return prepared.report;
  const prep = prepared.ctx;
  const { spec, opCtx, env } = buildAdoptedServiceContext(options, prep);

  const stopOld = await stopInstalledService(opCtx);
  if (!stopOld.ok) return buildAdoptFailure(prep.installRoot, "adopt_stop", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_STOP_FAILED, { detail: stopOld.detail }));

  const { backupDir, dbBackupPath } = await writeAdoptBackups(prep, options.adapter);
  await writeNewServiceFiles(prep, spec, env, options.adapter);

  const started = await startServiceUnit(opCtx);
  const verified = started
    ? await verifyAdoptedService({ opCtx, prep, expectedBuildId: prep.builtBuildId ?? readMetadataBuildId(prep.installRoot) })
    : { ok: false as const, reason: "failed to start new service" };
  if (!verified.ok) return rollbackAdopt({ newCtx: opCtx, prep, backupDir, dbBackupPath, reason: verified.reason, translate: options.translator });

  const existing = await readInstallReceipt(prep.installRoot);
  const fallback: InstallReceipt = {
    installMethod: prep.builtVersion !== undefined ? "checkout" : "adopt",
    version: prep.builtVersion ?? verified.releaseVersion ?? "adopted",
    releaseSeq: prep.builtVersion !== undefined ? null : verified.releaseSeq,
    buildId: verified.buildId,
    installedAt: new Date().toISOString(),
  };
  const receipt: InstallReceipt = {
    ...(existing.ok && prep.builtVersion === undefined ? existing.receipt : fallback),
    previousServiceBackup: backupDir, ...(dbBackupPath !== null ? { previousBackupPath: dbBackupPath } : {}),
  };
  await writeInstallReceiptAtomic(prep.installRoot, receipt);
  return {
    ok: true, mode: "adopt", installRoot: prep.installRoot, receipt,
    checks: [
      { id: "adopt_backup", status: "pass", summary: options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_BACKUP_OK), data: { backupDir, dbBackupPath } },
      { id: "adopt_switch", status: "pass", summary: options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_SWITCH_OK) },
      { id: "adopt_verify", status: "pass", summary: options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_VERIFY_OK), data: { buildId: verified.buildId, rows: verified.rows } },
    ],
  };
}
