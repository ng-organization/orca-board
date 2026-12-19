import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { InstallReceipt, SetupCommandReport } from "@orca-board/contract";
import {
  ORCA_PORT_ENV,
  SUPPORTED_SQLITE_SCHEMA_VERSION,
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
import { probeServerHealth, type ServicePlatformAdapter } from "../system-service/service-platform.ts";
import {
  buildServiceEnvironment,
  normalizeServicePlatform,
  renderLaunchdPlist,
  renderSystemdEnvFile,
  renderSystemdUnit,
  resolveManagedInstallPaths,
  resolveServiceFiles,
  resolveServiceIdentity,
  type ServiceDefinitionSpec,
  type ServiceIdentity,
  type ServicePaths,
  type ServicePlatform,
} from "../system-service/service-spec.ts";
import type { ServiceOpContext } from "../system-service/service-types.ts";

const IntRowSchema = z.object({ n: z.number().int().nonnegative() });
const UserVersionSchema = z.object({ user_version: z.number().int().nonnegative() });

export interface AdoptOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly config: ResolvedCliConfig;
  readonly adapter: ServicePlatformAdapter;
  readonly translator: CliTranslator;
  readonly orcaHomeOverride?: string;
  readonly fromCheckout?: string;
  readonly timeoutMs?: number;
}

interface DbSnapshotMeta {
  readonly userVersion: number;
  readonly devices: number;
  readonly agents: number;
}

interface ExistingServiceInfo {
  readonly env: Readonly<Record<string, string>>;
  readonly oldEnvFilePath: string | null;
  readonly oldEnvFileText: string | null;
}

function escapeSqlLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

function fsyncPath(filePath: string, isDir: boolean): void {
  const fd = openSync(filePath, isDir ? "r" : "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readDbMeta(dbFile: string): DbSnapshotMeta | null {
  if (!existsSync(dbFile)) return null;
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const userVersion = UserVersionSchema.parse(db.prepare("PRAGMA user_version").get()).user_version;
    const devices = IntRowSchema.parse(db.prepare("SELECT COUNT(*) AS n FROM devices").get()).n;
    const agents = IntRowSchema.parse(db.prepare("SELECT COUNT(*) AS n FROM agent_records").get()).n;
    return { userVersion, devices, agents };
  } finally {
    db.close();
  }
}

function backupSqliteForAdopt(dbFile: string, backupsDir: string, stamp: string): string {
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const finalPath = join(backupsDir, `upgrade-before-adopt-${stamp}.sqlite`);
  const tmpPath = join(backupsDir, `.upgrade-before-adopt-${stamp}-${randomBytes(4).toString("hex")}.sqlite.tmp`);
  rmSync(tmpPath, { force: true });
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${escapeSqlLiteral(tmpPath)}'`);
    fsyncPath(tmpPath, false);
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, finalPath);
    fsyncPath(backupsDir, true);
    return finalPath;
  } catch (err: unknown) {
    rmSync(tmpPath, { force: true });
    throw err;
  } finally {
    db.close();
  }
}

function restoreSqliteFromBackup(backupPath: string, dbFile: string): void {
  const tmpPath = `${dbFile}.restore-${randomBytes(4).toString("hex")}.tmp`;
  copyFileSync(backupPath, tmpPath);
  fsyncPath(tmpPath, false);
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, dbFile);
  rmSync(`${dbFile}-wal`, { force: true });
  rmSync(`${dbFile}-shm`, { force: true });
}

async function parseExistingServiceEnv(
  platform: ServicePlatform,
  serviceText: string,
  adapter: ServicePlatformAdapter,
): Promise<ExistingServiceInfo> {
  if (platform === "darwin") {
    return { env: parseLaunchdPlistEnvironment(serviceText), oldEnvFilePath: null, oldEnvFileText: null };
  }
  const envFilePath = parseSystemdUnitEnvironmentFile(serviceText);
  const envFileText = envFilePath !== null ? await adapter.readFileIfExists(envFilePath) : null;
  const fromFile = envFileText !== null ? parseSystemdEnvFile(envFileText) : {};
  const inlineEnv: Record<string, string> = {};
  for (const line of serviceText.split(/\r?\n/u).filter((l) => l.trim().startsWith("Environment="))) {
    Object.assign(inlineEnv, parseSystemdInlineEnvironment(line.trim().slice("Environment=".length)));
  }
  return { env: { ...inlineEnv, ...fromFile }, oldEnvFilePath: envFilePath, oldEnvFileText: envFileText };
}

async function validateGitCheckout(
  checkoutPath: string,
  adapter: ServicePlatformAdapter,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  const top = await adapter.runCommand("git", ["-C", checkoutPath, "rev-parse", "--is-inside-work-tree"], 5_000);
  if (top.exitCode !== 0 || top.stdout.trim() !== "true") return { ok: false, detail: "not a git checkout" };
  const status = await adapter.runCommand("git", ["-C", checkoutPath, "status", "--porcelain"], 5_000);
  if (status.exitCode !== 0 || status.stdout.trim().length > 0) return { ok: false, detail: "working tree is not clean" };
  const anc = await adapter.runCommand("git", ["-C", checkoutPath, "merge-base", "--is-ancestor", "HEAD", "origin/main"], 5_000);
  if (anc.exitCode !== 0) return { ok: false, detail: "HEAD is not an ancestor of origin/main" };
  return { ok: true };
}

function buildAdoptFailure(installRoot: string, id: string, summary: string, detail?: string): SetupCommandReport {
  return { ok: false, mode: "adopt", installRoot, checks: [{ id, status: "fail", summary, ...(detail !== undefined ? { detail } : {}) }] };
}

async function startServiceUnit(ctx: ServiceOpContext): Promise<boolean> {
  if (ctx.spec.platform === "linux") {
    await ctx.adapter.runCommand("systemctl", ["--user", "daemon-reload"], 10_000);
    return (await ctx.adapter.runCommand("systemctl", ["--user", "start", ctx.spec.identity.systemdUnit], 10_000)).exitCode === 0;
  }
  const domain = "gui/uid".replace("uid", String(ctx.adapter.getUid() ?? 0));
  return (await ctx.adapter.runCommand("launchctl", ["bootstrap", domain, ctx.spec.paths.serviceFile], 10_000)).exitCode === 0;
}

async function rollbackAdopt(params: {
  readonly newCtx: ServiceOpContext;
  readonly oldServiceText: string;
  readonly parsedOld: ExistingServiceInfo;
  readonly dbBackupPath: string | null;
  readonly dbFile: string;
}): Promise<void> {
  await stopInstalledService(params.newCtx);
  const mode = params.newCtx.spec.platform === "darwin" ? 0o600 : 0o644;
  await params.newCtx.adapter.writeFileAtomic(params.newCtx.spec.paths.serviceFile, params.oldServiceText, mode);
  if (params.parsedOld.oldEnvFilePath !== null && params.parsedOld.oldEnvFileText !== null) {
    await params.newCtx.adapter.writeFileAtomic(params.parsedOld.oldEnvFilePath, params.parsedOld.oldEnvFileText, 0o600);
  }
  if (params.dbBackupPath !== null && existsSync(params.dbBackupPath)) {
    restoreSqliteFromBackup(params.dbBackupPath, params.dbFile);
  }
  await startServiceUnit(params.newCtx);
}

interface PreparedAdoptContext {
  readonly platform: ServicePlatform;
  readonly installRoot: string;
  readonly identity: ServiceIdentity;
  readonly paths: ServicePaths;
  readonly oldServiceText: string;
  readonly parsedOld: ExistingServiceInfo;
  readonly oldRuntime: ReturnType<typeof resolveRuntimePaths>;
  readonly dbBefore: DbSnapshotMeta | null;
}

async function prepareAdoptContext(
  options: AdoptOptions,
  installRoot: string,
): Promise<{ readonly ok: true; readonly ctx: PreparedAdoptContext } | { readonly ok: false; readonly report: SetupCommandReport }> {
  const platform = normalizeServicePlatform(options.adapter.platform);
  if (platform === null) return { ok: false, report: buildAdoptFailure(installRoot, "adopt", `Unsupported platform: ${options.adapter.platform}`) };
  if (options.fromCheckout !== undefined) {
    const check = await validateGitCheckout(options.fromCheckout, options.adapter);
    if (!check.ok) {
      return { ok: false, report: buildAdoptFailure(installRoot, "adopt_checkout", options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_CHECKOUT_INVALID, { detail: check.detail }), check.detail) };
    }
  }
  const idRes = resolveServiceIdentity({
    isolated: options.config.paths.isolated,
    ...(options.config.paths.orcaHomeRoot !== null ? { orcaHome: options.config.paths.orcaHomeRoot } : {}),
  });
  if (!idRes.ok) return { ok: false, report: buildAdoptFailure(installRoot, "adopt", `Invalid service identity: ${idRes.invalidName}`) };
  const paths = resolveServiceFiles({ platform, homeDir: options.homeDir, env: options.env, stateDir: options.config.paths.stateDir, identity: idRes.identity });
  const oldServiceText = await options.adapter.readFileIfExists(paths.serviceFile);
  if (oldServiceText === null) return { ok: false, report: buildAdoptFailure(installRoot, "adopt", `Existing service file not found: ${paths.serviceFile}`) };
  const parsedOld = await parseExistingServiceEnv(platform, oldServiceText, options.adapter);
  const oldRuntime = resolveRuntimePaths({ env: parsedOld.env, homeDir: options.homeDir });
  const dbBefore = readDbMeta(oldRuntime.dbFile);
  if (options.fromCheckout === undefined && dbBefore !== null && dbBefore.userVersion > SUPPORTED_SQLITE_SCHEMA_VERSION) {
    const msg = options.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_SCHEMA_TOO_NEW, { dbVersion: dbBefore.userVersion, supportedVersion: SUPPORTED_SQLITE_SCHEMA_VERSION });
    return { ok: false, report: buildAdoptFailure(installRoot, "adopt_schema", msg) };
  }
  return { ok: true, ctx: { platform, installRoot, identity: idRes.identity, paths, oldServiceText, parsedOld, oldRuntime, dbBefore } };
}

function buildAdoptedServiceContext(options: AdoptOptions, prep: PreparedAdoptContext): { readonly spec: ServiceDefinitionSpec; readonly opCtx: ServiceOpContext; readonly env: Readonly<Record<string, string>> } {
  const mergedEnv: Record<string, string | undefined> = { ...prep.parsedOld.env, ORCA_INSTALL_ROOT: prep.installRoot };
  delete mergedEnv["ORCA_BOARD_DIST_DIR"];
  const managed = resolveManagedInstallPaths(prep.installRoot);
  const env = buildServiceEnvironment({ platform: prep.platform, env: mergedEnv, homeDir: options.homeDir, nodePath: managed.nodePath });
  const spec: ServiceDefinitionSpec = { platform: prep.platform, identity: prep.identity, paths: prep.paths, nodePath: managed.nodePath, serverEntryPath: managed.serverEntryPath, environment: env };
  const port = Number.parseInt(env[ORCA_PORT_ENV] ?? String(options.config.port), 10);
  const opCtx: ServiceOpContext = {
    spec, homeDir: options.homeDir, baseUrl: `http://127.0.0.1:${String(port)}`, port, logDir: prep.oldRuntime.logDir,
    explicitPortOverride: true, timeoutMs: options.timeoutMs ?? DEFAULT_SERVICE_READY_TIMEOUT_MS, adapter: options.adapter, translator: options.translator,
  };
  return { spec, opCtx, env };
}

export async function executeSetupAdopt(options: AdoptOptions): Promise<SetupCommandReport> {
  const installRoot = resolveInstallPaths({
    env: options.env, homeDir: options.homeDir,
    ...(options.orcaHomeOverride !== undefined ? { orcaHomeOverride: options.orcaHomeOverride } : {}),
  }).installRoot;
  const prepared = await prepareAdoptContext(options, installRoot);
  if (!prepared.ok) return prepared.report;
  const prep = prepared.ctx;

  const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const backupDir = join(prep.oldRuntime.stateDir, "adopt-backup", stamp);
  await options.adapter.writeFileAtomic(join(backupDir, prep.platform === "darwin" ? "service.plist" : "service.unit"), prep.oldServiceText, 0o600);
  await options.adapter.writeFileAtomic(join(backupDir, "env.json"), `${JSON.stringify(prep.parsedOld.env, null, 2)}\n`, 0o600);
  const dbBackupPath = prep.dbBefore !== null ? backupSqliteForAdopt(prep.oldRuntime.dbFile, prep.oldRuntime.backupsDir, stamp) : null;

  const { spec, opCtx, env } = buildAdoptedServiceContext(options, prep);
  await stopInstalledService(opCtx);
  if (prep.platform === "linux" && prep.paths.envFile !== null) {
    await options.adapter.writeFileAtomic(prep.paths.envFile, renderSystemdEnvFile(env), 0o600);
    await options.adapter.writeFileAtomic(prep.paths.serviceFile, renderSystemdUnit(spec), 0o644);
  } else {
    await options.adapter.writeFileAtomic(prep.paths.serviceFile, renderLaunchdPlist(spec), 0o600);
  }

  const started = await startServiceUnit(opCtx);
  const health = started ? await probeServerHealth(opCtx.baseUrl, options.adapter.fetchImpl) : null;
  const dbAfter = readDbMeta(prep.oldRuntime.dbFile);
  const buildIdOk = health !== null && health.ok && typeof health.buildId === "string" && health.buildId.trim().length > 0;
  const rowsMatch = prep.dbBefore === null || (dbAfter !== null && dbAfter.devices === prep.dbBefore.devices && dbAfter.agents === prep.dbBefore.agents);
  if (!started || !buildIdOk || !rowsMatch) {
    await rollbackAdopt({ newCtx: opCtx, oldServiceText: prep.oldServiceText, parsedOld: prep.parsedOld, dbBackupPath, dbFile: prep.oldRuntime.dbFile });
    return buildAdoptFailure(installRoot, "adopt_verify", "Adopt verification failed; reverted to previous service and database");
  }

  const existing = await readInstallReceipt(installRoot);
  const receipt: InstallReceipt = {
    ...(existing.ok ? existing.receipt : { installMethod: "adopt" as const, version: health.releaseVersion ?? "adopted", releaseSeq: health.releaseSeq ?? null, buildId: health.buildId ?? "unknown", installedAt: new Date().toISOString() }),
    previousServiceBackup: backupDir, ...(dbBackupPath !== null ? { previousBackupPath: dbBackupPath } : {}),
  };
  await writeInstallReceiptAtomic(installRoot, receipt);
  return {
    ok: true, mode: "adopt", installRoot, receipt,
    checks: [
      { id: "adopt_backup", status: "pass", summary: "Backed up previous service file and database", data: { backupDir, dbBackupPath } },
      { id: "adopt_switch", status: "pass", summary: "Switched service to managed current/bin/node layout" },
      { id: "adopt_verify", status: "pass", summary: "Verified /health.buildId and database row counts", data: { buildId: health.buildId, rows: dbAfter } },
    ],
  };
}
