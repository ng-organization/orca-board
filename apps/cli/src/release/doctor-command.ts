import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AI_PROGRAM_BIN_KEYS, RELEASE_METADATA_FILENAME, UPGRADE_STATE_FILENAME, type AiProgramsSectionConfig, type DiagnosticCheckItem, type DoctorCommandReport, type InstallReceipt } from "@orca-board/contract";
import {
  DEFAULT_SERVER_PORT, LOOPBACK_HOST, MIN_HC_VERSION_TEXT, ORCHESTRATION_OVERRIDE_FILE_NAME,
  PINNED_GITLEAKS_VERSION, SHIM_BINS, checkGitleaksVersionOutput, computeSnapshotDigest,
  detectExternalPackageManager, evaluateHcVersionOutput, isExecutableRegularFile, loadOrchestrationConfig,
  readInstallReceipt, resolveExecutablePath, resolveHcExecutablePath, resolveInstallPaths, resolveRuntimePaths, safeRealpath,
  validateShimLauncherContent, verifyShimManifestJson,
} from "@orca-board/host-runtime";
import { z } from "zod";
import { formatBuiltinCommandHelp, invalidOptionFailure } from "../api-definition/arg-router.ts";
import { buildClaudeStatuslineDoctorChecks } from "../claude-statusline/claude-statusline-checks.ts";
import type { ResolvedCliConfig } from "../config/config.ts";
import { buildQuotaToolDoctorChecks } from "../config/quota-tool-checks.ts";
import { checkTimeMachineWorktreeExclusions } from "../config/time-machine-checks.ts";
import { checkTailscaleSetup, toPublicTailscaleReport } from "../pairing/tailscale.ts";
import { redactSensitiveDetail } from "../pairing/tailscale-schemas.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS, defaultCliTranslator, type CliFailure, type CliTranslator } from "../shared/messages.ts";
import { executeServiceCommand } from "../system-service/service-command.ts";
import { inspectDarwinServiceSchedulingCheck } from "../system-service/service-parsers.ts";
import { probeServerHealth, type ServicePlatformAdapter } from "../system-service/service-platform.ts";
import { buildReleaseServiceOpContext } from "./extract.ts";
import type { ReleaseBuiltinContext } from "./setup-command.ts";

const UserVersionSchema = z.object({ user_version: z.number().int().nonnegative() });

type DoctorCommandArgsResult =
  | { readonly ok: true; readonly help: true }
  | { readonly ok: true; readonly help: false; readonly json: boolean; readonly orcaHomeOverride?: string; readonly portOverride?: string }
  | { readonly ok: false; readonly failure: CliFailure };

function parseDoctorCommandArgs(args: readonly string[], translator?: CliTranslator): DoctorCommandArgsResult {
  try {
    const parsed = parseArgs({
      args: [...args],
      options: { help: { type: "boolean", short: "h" }, json: { type: "boolean" }, "orca-home": { type: "string" }, port: { type: "string" } },
      strict: true, allowPositionals: false,
    });
    if (parsed.values.help === true) return { ok: true, help: true };
    const { "orca-home": orcaHomeOverride, port: portOverride } = parsed.values;
    return {
      ok: true, help: false, json: parsed.values.json === true,
      ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
      ...(portOverride !== undefined ? { portOverride } : {}),
    };
  } catch (err: unknown) {
    return { ok: false, failure: invalidOptionFailure("args", err instanceof Error ? err.message : "parse_error", translator) };
  }
}

function formatDoctorHelp(contractVersion: string, translator: CliTranslator = defaultCliTranslator): string {
  return formatBuiltinCommandHelp(
    "doctor [options]", CLI_DETAIL_I18N_KEYS.COMMAND_DOCTOR_SUMMARY,
    [
      `  --json              ${translator(CLI_DETAIL_I18N_KEYS.OPTION_JSON)}`,
      `  --orca-home <dir>   ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
      `  --port <port>       ${translator(CLI_DETAIL_I18N_KEYS.OPTION_PORT, { port: DEFAULT_SERVER_PORT })}`,
    ],
    contractVersion, translator,
  );
}

function checkInstallLayout(installRoot: string, translator: CliTranslator): DiagnosticCheckItem {
  const currentDir = join(installRoot, "current");
  const missing: string[] = [];
  if (!existsSync(currentDir)) missing.push("current");
  if (!existsSync(join(currentDir, RELEASE_METADATA_FILENAME))) missing.push(RELEASE_METADATA_FILENAME);
  if (!existsSync(join(currentDir, "bin", "node"))) missing.push("bin/node");
  return missing.length === 0
    ? { id: "install_layout", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_LAYOUT_OK) }
    : { id: "install_layout", status: "warn", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_LAYOUT_INCOMPLETE, { missing: missing.join(", ") }), data: { missing } };
}



const RECEIPT_KIND_KEYS = {
  missing: CLI_DETAIL_I18N_KEYS.DOCTOR_RECEIPT_KIND_MISSING,
  invalid: CLI_DETAIL_I18N_KEYS.DOCTOR_RECEIPT_KIND_INVALID,
  unreadable: CLI_DETAIL_I18N_KEYS.DOCTOR_RECEIPT_KIND_UNREADABLE,
} as const;

async function checkReceiptAndExternalPm(params: {
  readonly installRoot: string; readonly launcherPath: string; readonly entryPath?: string;
  readonly execPath: string; readonly stateDir: string; readonly translator: CliTranslator;
}): Promise<{ readonly receipt: InstallReceipt | null; readonly external: ReturnType<typeof detectExternalPackageManager>; readonly checks: readonly DiagnosticCheckItem[] }> {
  const { translator } = params;
  const receiptRes = await readInstallReceipt(params.installRoot);
  const receipt = receiptRes.ok ? receiptRes.receipt : null;
  const entryRealPath = safeRealpath(params.entryPath);
  const external = detectExternalPackageManager({
    receipt, installRoot: params.installRoot, launcherPath: params.launcherPath, execPath: params.execPath,
    ...(params.entryPath !== undefined ? { entryPath: params.entryPath } : {}), ...(entryRealPath !== undefined ? { entryRealPath } : {}),
  });
  const checks: DiagnosticCheckItem[] = [
    receiptRes.ok
      ? { id: "install_receipt", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_RECEIPT_VALID, { method: receiptRes.receipt.installMethod, version: receiptRes.receipt.version }), data: { ...receiptRes.receipt } }
      : { id: "install_receipt", status: receiptRes.kind === "missing" ? "warn" : "fail", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_RECEIPT_MISSING_OR_INVALID, { kind: translator(RECEIPT_KIND_KEYS[receiptRes.kind]) }), detail: receiptRes.detail },
    checkInstallLayout(params.installRoot, translator),
    {
      id: "external_package_manager", status: external.external ? "warn" : "pass",
      summary: external.external
        ? translator(CLI_DETAIL_I18N_KEYS.DOCTOR_EXTERNAL_PM_WARNING, { reason: external.reason ?? external.kind ?? "external" })
        : translator(CLI_DETAIL_I18N_KEYS.DOCTOR_EXTERNAL_PM_OK),
      data: { externalPackageManager: external.external, kind: external.kind },
    },
  ];
  if (existsSync(join(params.stateDir, UPGRADE_STATE_FILENAME))) {
    checks.push({ id: "upgrade_state", status: "warn", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_UPGRADE_STATE_WARNING), hint: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_UPGRADE_STATE_HINT), data: { upgradeStateFile: UPGRADE_STATE_FILENAME } });
  }
  return { receipt, external, checks };
}

async function inspectSingleShim(
  bin: string, binDir: string, installRoot: string, translator: CliTranslator,
): Promise<{ readonly problems: readonly string[]; readonly gitleaksBin: string | null; readonly privateCfg: string | null }> {
  const shimPath = join(binDir, bin);
  if (!existsSync(shimPath)) return { problems: [translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SHIM_MISSING, { bin })], gitleaksBin: null, privateCfg: null };
  const parsed = validateShimLauncherContent({ bin, shimPath, raw: readFileSync(shimPath), installRoot });
  if (!parsed.ok) return { problems: [parsed.reason], gitleaksBin: null, privateCfg: null };
  const problems: string[] = [];
  if (parsed.info.referencesVersionsDir) {
    problems.push(translator(CLI_DETAIL_I18N_KEYS.DOCTOR_VERSIONS_SHIM_WARNING));
  }
  if (!isExecutableRegularFile(parsed.info.nodeBin)) {
    problems.push(translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SHIM_NODE_MISSING, { bin, nodeBin: parsed.info.nodeBin }));
  }
  const manifestPath = join(parsed.info.snapshotDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    problems.push(translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SHIM_MANIFEST_MISSING, { bin }));
  } else {
    const man = await verifyShimManifestJson(readFileSync(manifestPath, "utf8"));
    if (!man.ok) problems.push(translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SHIM_MANIFEST_INVALID, { bin, reason: man.reason }));
    const digestRes = await computeSnapshotDigest(parsed.info.snapshotDir);
    if (!digestRes.ok) problems.push(translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SHIM_DIGEST_INVALID, { bin, reason: digestRes.reason }));
    else if (digestRes.digest.toLowerCase() !== parsed.info.digest.toLowerCase()) problems.push(translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SHIM_DIGEST_MISMATCH, { bin }));
  }
  return { problems, gitleaksBin: parsed.info.gitleaksBin, privateCfg: parsed.info.privateConfigPath };
}

async function checkShimsAndDeps(params: {
  readonly adapter: ServicePlatformAdapter;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly configuredHcBin?: string;
  readonly binDir: string;
  readonly installRoot: string;
  readonly translator: CliTranslator;
}): Promise<readonly DiagnosticCheckItem[]> {
  const { translator } = params;
  const hcBin = resolveHcExecutablePath({
    configuredPath: params.configuredHcBin,
    pathText: params.env["PATH"],
  });
  const hcRes = hcBin === null ? null : await params.adapter.runCommand(hcBin, ["--version"], 3_000);
  const hcEval = hcRes !== null && hcRes.exitCode === 0 ? evaluateHcVersionOutput(hcRes.stdout) : null;
  const hcCheck: DiagnosticCheckItem = hcEval?.ok === true
    ? { id: "hc_version", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_HC_OK, { version: hcEval.version, minVersion: MIN_HC_VERSION_TEXT }) }
    : { id: "hc_version", status: "fail", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_HC_BAD, { minVersion: MIN_HC_VERSION_TEXT }) };
  const shimProblems: string[] = [];
  let gitleaksBin: string | null = null;
  let privateCfg: string | null = null;
  for (const bin of SHIM_BINS) {
    const item = await inspectSingleShim(bin, params.binDir, params.installRoot, translator);
    shimProblems.push(...item.problems);
    gitleaksBin ??= item.gitleaksBin;
    privateCfg ??= item.privateCfg;
  }
  const shimCheck: DiagnosticCheckItem = shimProblems.length === 0
    ? { id: "leak_guard_shims", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SHIMS_OK) }
    : { id: "leak_guard_shims", status: "warn", summary: shimProblems.join("; "), detail: shimProblems.join("; ") };
  const glRes = await params.adapter.runCommand(gitleaksBin ?? resolveExecutablePath("gitleaks", { pathText: params.env["PATH"] }) ?? "gitleaks", ["version"], 3_000);
  const glCheck = glRes.exitCode === 0 ? checkGitleaksVersionOutput(glRes.stdout, PINNED_GITLEAKS_VERSION) : null;
  return [
    hcCheck, shimCheck,
    glCheck?.ok === true
      ? { id: "gitleaks", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_GITLEAKS_OK, { version: glCheck.version, expected: PINNED_GITLEAKS_VERSION }) }
      : { id: "gitleaks", status: "warn", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_GITLEAKS_BAD, { expected: PINNED_GITLEAKS_VERSION }) },
    privateCfg !== null && existsSync(privateCfg)
      ? { id: "private_words", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_PRIVATE_WORDS_OK) }
      : { id: "private_words", status: "warn", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_PRIVATE_WORDS_MISSING) },
  ];
}

function checkAiPrograms(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly aiPrograms: AiProgramsSectionConfig;
  readonly translator: CliTranslator;
}): DiagnosticCheckItem {
  const candidates = [...AI_PROGRAM_BIN_KEYS].sort();
  const found: string[] = [];
  const paths: Record<string, string> = {};
  for (const bin of candidates) {
    const resolved = resolveExecutablePath(bin, {
      configuredPath: params.aiPrograms[bin],
      pathText: params.env["PATH"],
    });
    if (resolved !== null) {
      found.push(bin);
      paths[bin] = resolved;
    }
  }
  if (found.length === 0) {
    return {
      id: "ai_programs", status: "fail",
      summary: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_AI_NONE),
      hint: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_AI_NONE_HINT, { candidates: candidates.join(", ") }),
      data: { found, paths },
    };
  }
  if (found.length === 1) {
    const name = found[0] ?? "";
    return {
      id: "ai_programs", status: "warn",
      summary: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_AI_SINGLE, { name }),
      hint: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_AI_SINGLE_HINT, { name }),
      data: { found, paths },
    };
  }
  return {
    id: "ai_programs", status: "pass",
    summary: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_AI_OK, { count: found.length, names: found.join(", ") }),
    data: { found, paths },
  };
}

function readSqliteUserVersionNoWrite(dbFile: string): number {
  const target = existsSync(`${dbFile}-wal`) ? dbFile : `${pathToFileURL(dbFile).href}?immutable=1`;
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    return UserVersionSchema.parse(db.prepare("PRAGMA user_version").get()).user_version;
  } finally {
    db.close();
  }
}

function checkDatabaseAndBackups(dbFile: string, backupsDir: string, translator: CliTranslator): readonly DiagnosticCheckItem[] {
  const checks: DiagnosticCheckItem[] = [];
  if (!existsSync(dbFile)) {
    checks.push({ id: "sqlite_database", status: "warn", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_DB_MISSING) });
  } else {
    try {
      const userVersion = readSqliteUserVersionNoWrite(dbFile);
      checks.push({ id: "sqlite_database", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_DB_OK, { userVersion }), data: { userVersion } });
    } catch (err: unknown) {
      checks.push({ id: "sqlite_database", status: "fail", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_DB_UNREADABLE), detail: err instanceof Error ? err.message : String(err) });
    }
  }
  const names = existsSync(backupsDir) ? readdirSync(backupsDir) : [];
  const migrationCount = names.filter((n) => n.startsWith("migration-v") && n.endsWith(".sqlite")).length;
  const upgradeCount = names.filter((n) => n.startsWith("upgrade-before-") && n.endsWith(".sqlite")).length;
  checks.push({ id: "backups", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_BACKUPS_SUMMARY, { migrationCount, upgradeCount }), data: { migrationBackups: migrationCount, upgradeBeforeBackups: upgradeCount } });
  return checks;
}

interface ExecuteDoctorCommandOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly realHomeDir: string;
  readonly entryPath?: string;
  readonly orcaHomeOverride?: string;
  readonly portOverride?: string;
  readonly config: ResolvedCliConfig | null;
  readonly configFailure: CliFailure | null;
  readonly adapter: ServicePlatformAdapter;
  readonly runTailscaleCommand: ReleaseBuiltinContext["runTailscaleCommand"];
  readonly translator: CliTranslator;
}

async function checkConfigAndOrchestration(options: ExecuteDoctorCommandOptions, configDir: string): Promise<readonly DiagnosticCheckItem[]> {
  const { translator } = options;
  const cfgCheck: DiagnosticCheckItem = options.configFailure !== null
    ? { id: "config", status: "fail", summary: options.configFailure.envelope.error.detail ?? options.configFailure.envelope.error.message, detail: options.configFailure.envelope.error.detail ?? options.configFailure.envelope.error.message }
    : { id: "config", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_CONFIG_OK) };
  try {
    const orch = await loadOrchestrationConfig({ localOverridePath: join(configDir, ORCHESTRATION_OVERRIDE_FILE_NAME), env: options.env });
    const tmChecks = await checkTimeMachineWorktreeExclusions({ adapter: options.adapter, parentDirs: orch.worktree.parentDirs, translator });
    return [cfgCheck, { id: "orchestration_tables", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_ORCH_OK, { count: orch.roles.length }) }, ...tmChecks];
  } catch (err: unknown) {
    return [cfgCheck, { id: "orchestration_tables", status: "fail", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_ORCH_INVALID), detail: err instanceof Error ? err.message : String(err) }];
  }
}

async function checkServiceHealthAndTailscale(
  options: ExecuteDoctorCommandOptions, config: ResolvedCliConfig, receiptBuild: string | null,
): Promise<readonly DiagnosticCheckItem[]> {
  const { translator } = options;
  const svc = await executeServiceCommand({
    action: "status", env: options.env, homeDir: options.homeDir, config,
    ...(options.orcaHomeOverride !== undefined ? { orcaHomeOverride: options.orcaHomeOverride } : {}),
    ...(options.portOverride !== undefined ? { portOverride: options.portOverride } : {}),
    timeoutMs: 3_000, adapter: options.adapter, translator,
  });
  const loopbackUrl = `http://${LOOPBACK_HOST}:${String(config.port)}`;
  const health = await probeServerHealth(loopbackUrl, options.adapter.fetchImpl);
  const svcCheck: DiagnosticCheckItem = svc.ok && "running" in svc.data && svc.data.running
    ? { id: "service", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SERVICE_RUNNING, { manager: svc.data.manager }) }
    : { id: "service", status: "warn", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_SERVICE_STOPPED) };
  const runningBuild = health.buildId ?? null;
  const mismatch = health.ok && receiptBuild !== null && runningBuild !== null && runningBuild !== receiptBuild;
  const healthCheck: DiagnosticCheckItem = mismatch
    ? { id: "health", status: "warn", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_BUILD_ID_MISMATCH, { running: runningBuild, receipt: receiptBuild }), data: { ok: health.ok, buildId: runningBuild, receiptBuildId: receiptBuild } }
    : health.ok
      ? { id: "health", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_HEALTH_OK, { buildId: runningBuild ?? "none" }), data: { ok: true, buildId: runningBuild } }
      : { id: "health", status: "warn", summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_HEALTH_UNREACHABLE) };
  const extraHomeDirs = config.paths.orcaHomeRoot !== null ? [options.homeDir, options.realHomeDir, config.paths.orcaHomeRoot] : [options.homeDir, options.realHomeDir];
  const tsReport = toPublicTailscaleReport(await checkTailscaleSetup({ backendPort: config.port, runCommand: options.runTailscaleCommand, extraHomeDirs, translator }));
  const safeIssues = tsReport.issues.map((i) => ({ code: i.code, message: redactSensitiveDetail(i.message, { extraHomeDirs }) }));
  const tsCheck: DiagnosticCheckItem = { id: "tailscale", status: tsReport.ready ? "pass" : "warn", summary: translator(tsReport.ready ? CLI_DETAIL_I18N_KEYS.DOCTOR_TAILSCALE_OK : CLI_DETAIL_I18N_KEYS.DOCTOR_TAILSCALE_NOT_READY), data: { checks: tsReport.checks, issues: safeIssues } };
  return [svcCheck, healthCheck, tsCheck];
}

export async function executeDoctorCommand(options: ExecuteDoctorCommandOptions): Promise<DoctorCommandReport> {
  const optHome = options.orcaHomeOverride !== undefined ? { orcaHomeOverride: options.orcaHomeOverride } : {};
  const installPaths = resolveInstallPaths({ env: options.env, homeDir: options.homeDir, ...optHome });
  const runtimePaths = resolveRuntimePaths({ env: options.env, homeDir: options.homeDir, ...optHome });
  const entryPath = options.entryPath ?? process.argv[1];
  const installInfo = await checkReceiptAndExternalPm({
    installRoot: installPaths.installRoot, launcherPath: installPaths.launcherFile, execPath: options.adapter.execPath,
    ...(entryPath !== undefined ? { entryPath } : {}),
    stateDir: options.config?.paths.stateDir ?? runtimePaths.stateDir, translator: options.translator,
  });
  const configChecks = await checkConfigAndOrchestration(options, options.config?.paths.configDir ?? runtimePaths.configDir);
  const depChecks = await checkShimsAndDeps({
    adapter: options.adapter,
    env: options.env,
    ...(options.config !== null ? { configuredHcBin: options.config.herdrBin } : {}),
    binDir: installPaths.binDir,
    installRoot: installPaths.installRoot,
    translator: options.translator,
  });
  const aiCheck = checkAiPrograms({
    env: options.env,
    aiPrograms: options.config?.aiPrograms ?? {},
    translator: options.translator,
  });
  const svcCtxRes = await buildReleaseServiceOpContext({
    env: options.env, homeDir: options.homeDir, installRoot: installPaths.installRoot, ...optHome,
    fallbackPort: options.config?.port ?? runtimePaths.defaultPort,
    adapter: options.adapter, translator: options.translator,
  });
  const statuslineChecks = await buildClaudeStatuslineDoctorChecks({ installPaths, runtimePaths, serviceStateDir: svcCtxRes.ok ? svcCtxRes.serviceStateDir : null, translator: options.translator });
  const quotaChecks = options.config !== null ? buildQuotaToolDoctorChecks({ config: options.config, env: options.env, translator: options.translator }) : [];
  const schedulingChecks = svcCtxRes.ok ? await inspectDarwinServiceSchedulingCheck(svcCtxRes.opCtx, options.translator) : [];
  const dbChecks = checkDatabaseAndBackups(runtimePaths.dbFile, runtimePaths.backupsDir, options.translator);
  const liveChecks = options.config !== null ? await checkServiceHealthAndTailscale(options, options.config, installInfo.receipt?.buildId ?? null) : [];
  const checks: readonly DiagnosticCheckItem[] = [...installInfo.checks, ...configChecks, ...depChecks, aiCheck, ...quotaChecks, ...statuslineChecks, ...liveChecks, ...schedulingChecks, ...dbChecks];
  return { ok: checks.every((c) => c.status !== "fail"), readOnly: true, installRoot: installPaths.installRoot, externalPackageManager: installInfo.external.external, externalPackageManagerKind: installInfo.external.kind, receipt: installInfo.receipt, checks };
}

function formatDoctorReportText(report: DoctorCommandReport): string {
  return `${report.checks.map((c) => `[${c.status.toUpperCase()}] ${c.id}: ${c.summary}`).join("\n")}\n`;
}

export async function handleDoctorBuiltin(params: ReleaseBuiltinContext): Promise<CliExitCode> {
  const parsed = parseDoctorCommandArgs(params.args, params.translator);
  if (!parsed.ok) return params.emitFailure(parsed.failure);
  if (parsed.help || params.globals.help) {
    params.writeStdout(formatDoctorHelp(params.contractVersion, params.translator));
    return CLI_EXIT_CODES.OK;
  }
  const orcaHomeOverride = parsed.orcaHomeOverride ?? params.globals.orcaHome;
  const resolved = await params.resolveConfig({ ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}), ...(parsed.portOverride !== undefined ? { portOverride: parsed.portOverride } : {}) });
  const report = await executeDoctorCommand({
    env: params.env, homeDir: params.homeDir, realHomeDir: params.realHomeDir,
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    ...(parsed.portOverride !== undefined ? { portOverride: parsed.portOverride } : {}),
    config: resolved.ok ? resolved.config : null, configFailure: resolved.ok ? null : resolved.failure,
    adapter: params.adapter, runTailscaleCommand: params.runTailscaleCommand, translator: params.translator,
  });
  if (parsed.json) params.emitJsonStdout(report);
  else params.writeStdout(formatDoctorReportText(report));
  return report.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
}
