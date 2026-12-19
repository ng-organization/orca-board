import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { INSTALL_RECEIPT_FILENAME } from "@orca-board/contract";
import {
  DEFAULT_SERVER_PORT, DEFAULT_TAILSCALE_BIN, ORCA_TAILSCALE_BIN_ENV,
  OWNER_QUOTE_EXCLUDE_FILE_NAME, PRIVATE_GITLEAKS_CONFIG_FILE_NAME, UPGRADE_LOCK_FILE_NAME,
  acquireUpgradeLock, assertNotOwnerCopyInIsolatedRun, canonicalizePath, detectExternalPackageManager,
  parseTailscaleServeTargetsForPort, readInstallReceipt, readNonEmptyEnv, resolveInstallPaths,
  resolvePrivateGitleaksConfigFile, resolveRuntimePaths, resolveTailscaleCommand,
} from "@orca-board/host-runtime";
import { formatBuiltinCommandHelp, invalidOptionFailure } from "../api-definition/arg-router.ts";
import type { TailscaleCommandRunner } from "../pairing/tailscale.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS, defaultCliTranslator, type CliFailure, type CliTranslator } from "../shared/messages.ts";
import { stopInstalledService } from "../system-service/service-command.ts";
import { uninstallDarwinService } from "../system-service/service-ops-darwin.ts";
import { uninstallLinuxService } from "../system-service/service-ops-linux.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";
import type { ReleaseBuiltinContext } from "./setup-command.ts";
import { buildReleaseFailure, buildReleaseServiceOpContext, checkAdapterProcessAlive, safeRealpath } from "./upgrade-rollback.ts";

interface ParsedUninstallArgs {
  readonly purge: boolean; readonly yes: boolean; readonly json: boolean;
  readonly orcaHomeOverride?: string; readonly portOverride?: string;
}

function parseUninstallArgs(
  args: readonly string[], translator?: CliTranslator,
): { readonly ok: true; readonly help: true } | { readonly ok: true; readonly help: false; readonly data: ParsedUninstallArgs } | { readonly ok: false; readonly failure: CliFailure } {
  try {
    const p = parseArgs({
      args: [...args], strict: true, allowPositionals: false,
      options: {
        help: { type: "boolean", short: "h" }, purge: { type: "boolean" }, yes: { type: "boolean", short: "y" },
        json: { type: "boolean" }, "orca-home": { type: "string" }, port: { type: "string" },
      },
    });
    if (p.values.help === true) return { ok: true, help: true };
    return {
      ok: true, help: false,
      data: {
        purge: p.values.purge === true, yes: p.values.yes === true, json: p.values.json === true,
        ...(p.values["orca-home"] !== undefined ? { orcaHomeOverride: p.values["orca-home"] } : {}),
        ...(p.values.port !== undefined ? { portOverride: p.values.port } : {}),
      },
    };
  } catch (err: unknown) {
    return { ok: false, failure: invalidOptionFailure("args", err instanceof Error ? err.message : "parse_error", translator) };
  }
}

function formatUninstallHelp(contractVersion: string, translator: CliTranslator = defaultCliTranslator): string {
  return formatBuiltinCommandHelp("uninstall [options]", CLI_DETAIL_I18N_KEYS.COMMAND_UNINSTALL_SUMMARY, [
    `  --purge             ${translator(CLI_DETAIL_I18N_KEYS.OPTION_PURGE)}`,
    `  -y, --yes           ${translator(CLI_DETAIL_I18N_KEYS.OPTION_YES)}`,
    `  --json              ${translator(CLI_DETAIL_I18N_KEYS.OPTION_JSON)}`,
    `  --orca-home <dir>   ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
    `  --port <port>       ${translator(CLI_DETAIL_I18N_KEYS.OPTION_PORT, { port: DEFAULT_SERVER_PORT })}`,
  ], contractVersion, translator);
}

function isSameOrParentOfProtected(targetPath: string, protectedCanonicals: ReadonlySet<string>): boolean {
  const can = canonicalizePath(targetPath);
  for (const prot of protectedCanonicals) {
    if (can === prot || prot.startsWith(`${can}${sep}`) || can.startsWith(`${prot}${sep}`)) return true;
  }
  return false;
}

function removeTreePreservingProtected(dirPath: string, protectedCanonicals: ReadonlySet<string>): void {
  if (!existsSync(dirPath) || protectedCanonicals.has(canonicalizePath(dirPath))) return;
  assertNotOwnerCopyInIsolatedRun({ dirs: [dirPath] });
  const info = lstatSync(dirPath);
  if (!info.isDirectory() || info.isSymbolicLink()) { rmSync(dirPath, { force: true }); return; }
  for (const child of readdirSync(dirPath)) {
    const childPath = join(dirPath, child);
    if (protectedCanonicals.has(canonicalizePath(childPath))) continue;
    if (isSameOrParentOfProtected(childPath, protectedCanonicals)) removeTreePreservingProtected(childPath, protectedCanonicals);
    else { assertNotOwnerCopyInIsolatedRun({ files: [childPath] }); rmSync(childPath, { recursive: true, force: true }); }
  }
  if (readdirSync(dirPath).length === 0) rmSync(dirPath, { recursive: true, force: true });
}

function removeManagedInstallEntries(installRoot: string, protectedCanonicals: ReadonlySet<string>): void {
  if (!existsSync(installRoot)) return;
  assertNotOwnerCopyInIsolatedRun({ dirs: [installRoot] });
  for (const entry of ["current", "versions", "staging", INSTALL_RECEIPT_FILENAME, UPGRADE_LOCK_FILE_NAME]) {
    const full = join(installRoot, entry);
    if (!existsSync(full) || isSameOrParentOfProtected(full, protectedCanonicals)) continue;
    rmSync(full, { recursive: true, force: true });
  }
  if (existsSync(installRoot) && readdirSync(installRoot).length === 0) rmSync(installRoot, { recursive: true, force: true });
}

async function teardownPortTailscaleServe(params: {
  readonly orcaPort: number; readonly tailscaleBin: string; readonly env: Readonly<Record<string, string | undefined>>;
  readonly runTailscaleCommand: TailscaleCommandRunner; readonly adapter: ServicePlatformAdapter; readonly translator: CliTranslator;
}): Promise<readonly string[]> {
  const warnings: string[] = [];
  const serveOut = await params.runTailscaleCommand(["serve", "status", "--json"]);
  if (!serveOut.ok) return warnings;
  const parsed = await parseTailscaleServeTargetsForPort(serveOut.stdout, params.orcaPort);
  if (!parsed.ok || parsed.targets.length === 0) return warnings;
  const resolvedTs = resolveTailscaleCommand({ bin: params.tailscaleBin, env: params.env });
  for (const target of parsed.targets) {
    const res = await params.adapter.runCommand(resolvedTs.bin, target.offArgs, 10_000, { env: resolvedTs.env });
    if (res.spawnErrorCode !== null || res.timedOut || res.exitCode !== 0) {
      warnings.push(params.translator(CLI_DETAIL_I18N_KEYS.UNINSTALL_TAILSCALE_OFF_WARN, { command: `tailscale ${target.offArgs.join(" ")}` }));
    }
  }
  return warnings;
}

function collectProtectedLeakGuardPaths(
  installPaths: ReturnType<typeof resolveInstallPaths>, rt: ReturnType<typeof resolveRuntimePaths>,
  env: Readonly<Record<string, string | undefined>>, homeDir: string,
): { readonly displayList: readonly string[]; readonly canonicalSet: ReadonlySet<string> } {
  const displayList = [
    join(installPaths.binDir, "git"), join(installPaths.binDir, "gh"), installPaths.shimsDir,
    join(rt.configDir, PRIVATE_GITLEAKS_CONFIG_FILE_NAME), join(rt.configDir, OWNER_QUOTE_EXCLUDE_FILE_NAME),
  ];
  const extraPrivate = resolvePrivateGitleaksConfigFile({ env, homeDir });
  const canonicalSet = new Set<string>([...displayList, extraPrivate].flatMap((p) => [resolve(p), canonicalizePath(p)]));
  return { displayList, canonicalSet };
}

function purgeNonProtectedData(rt: ReturnType<typeof resolveRuntimePaths>, protectedSet: ReadonlySet<string>): void {
  for (const file of [rt.dbFile, `${rt.dbFile}-wal`, `${rt.dbFile}-shm`]) {
    if (existsSync(file) && !protectedSet.has(canonicalizePath(file))) {
      assertNotOwnerCopyInIsolatedRun({ files: [file] });
      rmSync(file, { force: true });
    }
  }
  for (const dir of [rt.backupsDir, rt.logDir, rt.stateDir, rt.dataDir, rt.configDir]) removeTreePreservingProtected(dir, protectedSet);
}

async function stopAndRemoveManagedService(params: {
  readonly installRoot: string; readonly orcaHomeOverride?: string;
  readonly portOverrideNum?: number; readonly fallbackPort: number; readonly ctx: ReleaseBuiltinContext;
}): Promise<{ readonly ok: true; readonly orcaPort: number } | { readonly ok: false; readonly failure: CliFailure }> {
  const ctxRes = await buildReleaseServiceOpContext({
    env: params.ctx.env, homeDir: params.ctx.homeDir, installRoot: params.installRoot,
    ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}),
    ...(params.portOverrideNum !== undefined ? { portOverride: params.portOverrideNum } : {}),
    fallbackPort: params.fallbackPort, adapter: params.ctx.adapter, translator: params.ctx.translator,
  });
  if (!ctxRes.ok) return { ok: true, orcaPort: params.portOverrideNum ?? params.fallbackPort };
  const stopRes = await stopInstalledService(ctxRes.opCtx);
  if (!stopRes.ok) return { ok: false, failure: buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UNINSTALL_STOP_FAILED, { detail: stopRes.detail }, params.ctx.translator, "INTERNAL_ERROR") };
  if (ctxRes.platform === "linux") await uninstallLinuxService(ctxRes.opCtx);
  else await uninstallDarwinService(ctxRes.opCtx);
  return { ok: true, orcaPort: ctxRes.opCtx.port };
}

function emitUninstallSuccess(purge: boolean, json: boolean, displayList: readonly string[], tsWarnings: readonly string[], ctx: ReleaseBuiltinContext): CliExitCode {
  const summary = ctx.translator(purge ? CLI_DETAIL_I18N_KEYS.UNINSTALL_SUMMARY_PURGE : CLI_DETAIL_I18N_KEYS.UNINSTALL_SUMMARY_DEFAULT);
  const header = ctx.translator(CLI_DETAIL_I18N_KEYS.UNINSTALL_PRESERVED_HEADER);
  if (json) ctx.emitJsonStdout({ ok: true, purge, summary, preserved: displayList, warnings: tsWarnings });
  else ctx.writeStdout(`${[summary, ...tsWarnings, header, ...displayList.map((p) => `  - ${p}`)].join("\n")}\n`);
  return CLI_EXIT_CODES.OK;
}

async function resolveUninstallPortAndTailscale(
  args: ParsedUninstallArgs, rt: ReturnType<typeof resolveRuntimePaths>, orcaHomeOverride: string | undefined, ctx: ReleaseBuiltinContext,
): Promise<{ readonly portOverrideNum: number | undefined; readonly fallbackPort: number; readonly tailscaleBin: string }> {
  const cfgRes = await ctx.resolveConfig({
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    ...(args.portOverride !== undefined ? { portOverride: args.portOverride } : {}),
  });
  const portOverrideNum = args.portOverride !== undefined && /^\d+$/u.test(args.portOverride) ? Number.parseInt(args.portOverride, 10) : undefined;
  const fallbackPort = cfgRes.ok ? cfgRes.config.port : rt.defaultPort;
  const tailscaleBin = cfgRes.ok ? cfgRes.config.tailscaleBin : (readNonEmptyEnv(ctx.env, ORCA_TAILSCALE_BIN_ENV) ?? DEFAULT_TAILSCALE_BIN);
  return { portOverrideNum, fallbackPort, tailscaleBin };
}

async function checkUninstallExternalPm(installPaths: ReturnType<typeof resolveInstallPaths>, ctx: ReleaseBuiltinContext): Promise<CliFailure | null> {
  const receiptRes = await readInstallReceipt(installPaths.installRoot);
  const [entryPath, entryRealPath] = [process.argv[1], safeRealpath(process.argv[1])];
  const ext = detectExternalPackageManager({
    receipt: receiptRes.ok ? receiptRes.receipt : null, installRoot: installPaths.installRoot, launcherPath: installPaths.launcherFile,
    execPath: ctx.adapter.execPath, ...(entryPath !== undefined ? { entryPath } : {}), ...(entryRealPath !== undefined ? { entryRealPath } : {}),
  });
  return ext.external ? buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_EXTERNAL_PM_REFUSED, { command: "uninstall", reason: ext.reason ?? "external" }, ctx.translator) : null;
}

export async function handleUninstallBuiltin(params: ReleaseBuiltinContext): Promise<CliExitCode> {
  const parsed = parseUninstallArgs(params.args, params.translator);
  if (!parsed.ok) return params.emitFailure(parsed.failure);
  if (parsed.help || params.globals.help) { params.writeStdout(formatUninstallHelp(params.contractVersion, params.translator)); return CLI_EXIT_CODES.OK; }
  const args = parsed.data;
  if (!args.yes && !process.stdin.isTTY) return params.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UNINSTALL_CONFIRM_REQUIRED, { mode: args.purge ? "--purge" : "" }, params.translator));
  const orcaHomeOverride = args.orcaHomeOverride ?? params.globals.orcaHome;
  const optHome = orcaHomeOverride !== undefined ? { orcaHomeOverride } : {};
  const [installPaths, rt] = [resolveInstallPaths({ env: params.env, homeDir: params.homeDir, ...optHome }), resolveRuntimePaths({ env: params.env, homeDir: params.homeDir, ...optHome })];
  const extFailure = await checkUninstallExternalPm(installPaths, params);
  if (extFailure !== null) return params.emitFailure(extFailure);
  const { portOverrideNum, fallbackPort, tailscaleBin } = await resolveUninstallPortAndTailscale(args, rt, orcaHomeOverride, params);
  const lock = await acquireUpgradeLock({ stateDir: rt.stateDir, isProcessAlive: (pid) => checkAdapterProcessAlive(params.adapter, pid) });
  if (!lock.ok) return params.emitFailure(buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_LOCK_HELD, { pid: lock.holderPid ?? "unknown" }, params.translator, "BACKEND_UNAVAILABLE"));
  try {
    const svcRes = await stopAndRemoveManagedService({ installRoot: installPaths.installRoot, ...optHome, ...(portOverrideNum !== undefined ? { portOverrideNum } : {}), fallbackPort, ctx: params });
    if (!svcRes.ok) return params.emitFailure(svcRes.failure);
    const tsWarnings = await teardownPortTailscaleServe({ orcaPort: svcRes.orcaPort, tailscaleBin, env: params.env, runTailscaleCommand: params.runTailscaleCommand, adapter: params.adapter, translator: params.translator });
    const guarded = collectProtectedLeakGuardPaths(installPaths, rt, params.env, params.homeDir);
    if (existsSync(installPaths.launcherFile) && !guarded.canonicalSet.has(canonicalizePath(installPaths.launcherFile))) {
      assertNotOwnerCopyInIsolatedRun({ files: [installPaths.launcherFile] });
      rmSync(installPaths.launcherFile, { force: true });
    }
    removeManagedInstallEntries(installPaths.installRoot, guarded.canonicalSet);
    lock.release();
    if (args.purge) purgeNonProtectedData(rt, guarded.canonicalSet);
    return emitUninstallSuccess(args.purge, args.json, guarded.displayList, tsWarnings, params);
  } finally {
    lock.release();
  }
}
