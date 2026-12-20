import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { INSTALL_RECEIPT_FILENAME } from "@orca-board/contract";
import {
  DEFAULT_TAILSCALE_BIN, ORCA_TAILSCALE_BIN_ENV, STATE_LOCK_BASENAME_SET, UPGRADE_LOCK_FILE_NAME,
  acquireUpgradeLock, assertNotOwnerCopyInIsolatedRun, collectProtectedLeakGuardPaths,
  collectUninstallTargetPreviewPaths, detectExternalPackageManager, isExactProtectedPath,
  isManagedOrcaLauncherFile, isSameOrParentOfProtectedPath, parseUninstallCliFlags,
  purgeNonProtectedDataHoldingLock, readInstallReceipt, readNonEmptyEnv, removeManagedInstallEntries,
  resolveInstallPaths, resolveRuntimePaths, safeRealpath, teardownMatchingTailscaleServeTargets,
  type ParsedUninstallCliFlags, type ResolvedInstallPaths, type ResolvedRuntimePaths,
} from "@orca-board/host-runtime";
import { invalidOptionFailure } from "../api-definition/arg-router.ts";
import { runClaudeStatuslineUninstallStep } from "../claude-statusline/claude-statusline-checks.ts";
import type { TailscaleCommandRunner } from "../pairing/tailscale.ts";
import { redactSensitiveDetail } from "../pairing/tailscale-schemas.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS, type CliFailure, type CliTranslator } from "../shared/messages.ts";
import { stopInstalledService } from "../system-service/service-command.ts";
import { uninstallDarwinService } from "../system-service/service-ops-darwin.ts";
import { uninstallLinuxService } from "../system-service/service-ops-linux.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";
import { buildReleaseFailure } from "./artifact-verify.ts";
import { buildReleaseServiceOpContext, checkAdapterProcessAlive } from "./extract.ts";
import { formatUninstallHelp, type ReleaseBuiltinContext } from "./setup-command.ts";

const MANAGED_INSTALL_ENTRIES: readonly string[] = [
  "current", "versions", "staging", INSTALL_RECEIPT_FILENAME, UPGRADE_LOCK_FILE_NAME,
];

async function teardownPortTailscaleServe(params: {
  readonly orcaPort: number;
  readonly tailscaleBin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly extraHomeDirs: readonly string[];
  readonly runTailscaleCommand: TailscaleCommandRunner;
  readonly adapter: ServicePlatformAdapter;
  readonly translator: CliTranslator;
}): Promise<readonly string[]> {
  const serveOut = await params.runTailscaleCommand(["serve", "status", "--json"]);
  if (!serveOut.ok) {
    if (serveOut.kind === "not_installed") return [];
    const detail = redactSensitiveDetail(serveOut.detail, { extraHomeDirs: params.extraHomeDirs });
    return [params.translator(CLI_DETAIL_I18N_KEYS.UNINSTALL_TAILSCALE_STATUS_WARN, { detail })];
  }
  const torn = await teardownMatchingTailscaleServeTargets({
    serveStatusJson: serveOut.stdout, orcaPort: params.orcaPort,
    tailscaleBin: params.tailscaleBin, env: params.env,
    runOffCommand: async (bin, offArgs, env) => {
      const res = await params.adapter.runCommand(bin, offArgs, 10_000, { env });
      return res.spawnErrorCode === null && !res.timedOut && res.exitCode === 0;
    },
  });
  if (!torn.ok) {
    const detail = redactSensitiveDetail(torn.reason, { extraHomeDirs: params.extraHomeDirs });
    return [params.translator(CLI_DETAIL_I18N_KEYS.UNINSTALL_TAILSCALE_STATUS_WARN, { detail })];
  }
  return torn.failedCommands.map((command) =>
    params.translator(CLI_DETAIL_I18N_KEYS.UNINSTALL_TAILSCALE_OFF_WARN, { command }),
  );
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
  if (!stopRes.ok) {
    const failure = buildReleaseFailure(
      CLI_DETAIL_I18N_KEYS.UNINSTALL_STOP_FAILED, { detail: stopRes.detail },
      params.ctx.translator, "INTERNAL_ERROR",
    );
    return { ok: false, failure };
  }
  if (ctxRes.platform === "linux") await uninstallLinuxService(ctxRes.opCtx);
  else await uninstallDarwinService(ctxRes.opCtx);
  return { ok: true, orcaPort: ctxRes.opCtx.port };
}

function emitUninstallSuccess(params: {
  readonly purge: boolean; readonly json: boolean; readonly installPaths: ResolvedInstallPaths;
  readonly displayList: readonly string[]; readonly warnings: readonly string[];
  readonly ctx: ReleaseBuiltinContext;
}): CliExitCode {
  const { ctx, installPaths } = params;
  const sumKey = params.purge
    ? CLI_DETAIL_I18N_KEYS.UNINSTALL_SUMMARY_PURGE
    : CLI_DETAIL_I18N_KEYS.UNINSTALL_SUMMARY_DEFAULT;
  const summary = ctx.translator(sumKey);
  const header = ctx.translator(CLI_DETAIL_I18N_KEYS.UNINSTALL_PRESERVED_HEADER, {
    gitShim: join(installPaths.binDir, "git"), ghShim: join(installPaths.binDir, "gh"),
    shimsDir: installPaths.shimsDir,
  });
  if (params.json) {
    const out = { ok: true, purge: params.purge, summary, preserved: params.displayList, warnings: params.warnings };
    ctx.emitJsonStdout(out);
  } else {
    const lines = [summary, ...params.warnings, header, ...params.displayList.map((p) => `  - ${p}`)];
    ctx.writeStdout(`${lines.join("\n")}\n`);
  }
  return CLI_EXIT_CODES.OK;
}

async function checkUninstallExternalPm(
  installPaths: ResolvedInstallPaths, ctx: ReleaseBuiltinContext,
): Promise<CliFailure | null> {
  const receiptRes = await readInstallReceipt(installPaths.installRoot);
  const [entryPath, entryRealPath] = [process.argv[1], safeRealpath(process.argv[1])];
  const ext = detectExternalPackageManager({
    receipt: receiptRes.ok ? receiptRes.receipt : null, installRoot: installPaths.installRoot,
    launcherPath: installPaths.launcherFile, execPath: ctx.adapter.execPath,
    ...(entryPath !== undefined ? { entryPath } : {}), ...(entryRealPath !== undefined ? { entryRealPath } : {}),
  });
  if (!ext.external) return null;
  const p = { command: "uninstall", reason: ext.reason ?? "external" };
  return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_EXTERNAL_PM_REFUSED, p, ctx.translator);
}

async function confirmInteractiveUninstallIfNeeded(
  args: ParsedUninstallCliFlags, commandLabel: string, installPaths: ResolvedInstallPaths,
  rt: ResolvedRuntimePaths, ctx: ReleaseBuiltinContext,
): Promise<CliFailure | null> {
  if (args.yes) return null;
  if (args.purge) {
    const targets = collectUninstallTargetPreviewPaths(installPaths, rt, true);
    const header = ctx.translator(CLI_DETAIL_I18N_KEYS.UNINSTALL_PURGE_TARGETS_HEADER);
    const preview = `${[header, ...targets.map((p) => `  - ${p}`)].join("\n")}\n`;
    if (args.json) ctx.writeStderr(preview);
    else ctx.writeStdout(preview);
  }
  const promptMsg = ctx.translator(CLI_DETAIL_I18N_KEYS.UNINSTALL_CONFIRM_PROMPT, { command: commandLabel });
  if (await ctx.confirmPrompt(promptMsg)) return null;
  return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UNINSTALL_CONFIRM_DECLINED, {}, ctx.translator);
}

function cleanLauncherAndInstallRoot(
  installPaths: ResolvedInstallPaths, protectedSet: ReadonlySet<string>, tr: CliTranslator,
): readonly string[] {
  const warnings: string[] = [];
  const hasLauncher =
    existsSync(installPaths.launcherFile) && !isExactProtectedPath(installPaths.launcherFile, protectedSet);
  if (hasLauncher) {
    if (isManagedOrcaLauncherFile(installPaths.launcherFile, installPaths.installRoot)) {
      assertNotOwnerCopyInIsolatedRun({ files: [installPaths.launcherFile] });
      rmSync(installPaths.launcherFile, { force: true });
    } else {
      const p = { launcher: installPaths.launcherFile, installRoot: installPaths.installRoot };
      warnings.push(tr(CLI_DETAIL_I18N_KEYS.UNINSTALL_FOREIGN_LAUNCHER_SKIPPED, p));
    }
  }
  removeManagedInstallEntries(installPaths.installRoot, protectedSet, MANAGED_INSTALL_ENTRIES);
  return warnings;
}

async function executeLockedUninstallCore(params: {
  readonly args: ParsedUninstallCliFlags; readonly orcaHomeOverride: string | undefined;
  readonly installPaths: ResolvedInstallPaths; readonly rt: ResolvedRuntimePaths;
  readonly ctx: ReleaseBuiltinContext;
}): Promise<{ readonly code: CliExitCode; readonly purgeCompleted: boolean }> {
  const { args, orcaHomeOverride, installPaths, rt, ctx } = params;
  const optHome = orcaHomeOverride !== undefined ? { orcaHomeOverride } : {};
  const cfgRes = await ctx.resolveConfig({
    ...optHome, ...(args.portOverride !== undefined ? { portOverride: args.portOverride } : {}),
  });
  const portOverrideNum =
    args.portOverride !== undefined && /^\d+$/u.test(args.portOverride)
      ? Number.parseInt(args.portOverride, 10)
      : undefined;
  const fallbackPort = cfgRes.ok ? cfgRes.config.port : rt.defaultPort;
  const tailscaleBin = cfgRes.ok
    ? cfgRes.config.tailscaleBin
    : (readNonEmptyEnv(ctx.env, ORCA_TAILSCALE_BIN_ENV) ?? DEFAULT_TAILSCALE_BIN);
  const svcCtxRes = await buildReleaseServiceOpContext({
    env: ctx.env, homeDir: ctx.homeDir, installRoot: installPaths.installRoot, ...optHome,
    ...(portOverrideNum !== undefined ? { portOverride: portOverrideNum } : {}),
    fallbackPort, adapter: ctx.adapter, translator: ctx.translator,
  });
  const statuslineRes = await runClaudeStatuslineUninstallStep({
    installPaths,
    runtimePaths: rt,
    serviceStateDir: svcCtxRes.ok ? svcCtxRes.serviceStateDir : null,
    translator: ctx.translator,
  });
  const svcRes = await stopAndRemoveManagedService({
    installRoot: installPaths.installRoot, ...optHome,
    ...(portOverrideNum !== undefined ? { portOverrideNum } : {}), fallbackPort, ctx,
  });
  if (!svcRes.ok) return { code: ctx.emitFailure(svcRes.failure), purgeCompleted: false };
  const extraHomes = rt.orcaHomeRoot !== null
    ? [ctx.homeDir, ctx.realHomeDir, rt.orcaHomeRoot]
    : [ctx.homeDir, ctx.realHomeDir];
  const tsWarnings = await teardownPortTailscaleServe({
    orcaPort: svcRes.orcaPort, tailscaleBin, env: ctx.env, extraHomeDirs: extraHomes,
    runTailscaleCommand: ctx.runTailscaleCommand, adapter: ctx.adapter, translator: ctx.translator,
  });
  const guarded = collectProtectedLeakGuardPaths(installPaths, rt, ctx.env, ctx.homeDir);
  const fileWarnings = cleanLauncherAndInstallRoot(installPaths, guarded.protectedSet, ctx.translator);
  if (args.purge) purgeNonProtectedDataHoldingLock(rt, guarded.protectedSet, STATE_LOCK_BASENAME_SET);
  const code = emitUninstallSuccess({
    purge: args.purge, json: args.json, installPaths,
    displayList: guarded.displayList,
    warnings: [...statuslineRes.warnings, ...tsWarnings, ...fileWarnings],
    ctx,
  });
  return { code, purgeCompleted: args.purge };
}

export async function handleUninstallBuiltin(params: ReleaseBuiltinContext): Promise<CliExitCode> {
  const parsed = parseUninstallCliFlags(params.args);
  if (!parsed.ok) return params.emitFailure(invalidOptionFailure(parsed.field, parsed.detail, params.translator));
  if (parsed.help || params.globals.help) {
    params.writeStdout(formatUninstallHelp(params.contractVersion, params.translator));
    return CLI_EXIT_CODES.OK;
  }
  const args = parsed.data;
  const commandLabel = args.purge ? "orca uninstall --purge" : "orca uninstall";
  if (!args.yes && !params.isInteractiveTty) {
    const p = { command: commandLabel };
    const failure = buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UNINSTALL_CONFIRM_REQUIRED, p, params.translator);
    return params.emitFailure(failure);
  }
  const orcaHomeOverride = args.orcaHomeOverride ?? params.globals.orcaHome;
  const optHome = orcaHomeOverride !== undefined ? { orcaHomeOverride } : {};
  const installPaths = resolveInstallPaths({ env: params.env, homeDir: params.homeDir, ...optHome });
  const rt = resolveRuntimePaths({ env: params.env, homeDir: params.homeDir, ...optHome });
  const extFailure = await checkUninstallExternalPm(installPaths, params);
  if (extFailure !== null) return params.emitFailure(extFailure);
  const confirmErr = await confirmInteractiveUninstallIfNeeded(args, commandLabel, installPaths, rt, params);
  if (confirmErr !== null) return params.emitFailure(confirmErr);
  const lock = await acquireUpgradeLock({
    stateDir: rt.stateDir, isProcessAlive: (pid) => checkAdapterProcessAlive(params.adapter, pid),
  });
  if (!lock.ok) {
    const p = { pid: lock.holderPid ?? "unknown" };
    const key = CLI_DETAIL_I18N_KEYS.UPGRADE_LOCK_HELD;
    return params.emitFailure(buildReleaseFailure(key, p, params.translator, "BACKEND_UNAVAILABLE"));
  }
  let purgeCompleted = false;
  try {
    const res = await executeLockedUninstallCore({ args, orcaHomeOverride, installPaths, rt, ctx: params });
    purgeCompleted = res.purgeCompleted;
    return res.code;
  } finally {
    lock.release();
    const guarded = collectProtectedLeakGuardPaths(installPaths, rt, params.env, params.homeDir);
    const canRemoveStateDir =
      purgeCompleted &&
      existsSync(rt.stateDir) &&
      readdirSync(rt.stateDir).length === 0 &&
      !isSameOrParentOfProtectedPath(rt.stateDir, guarded.protectedSet);
    if (canRemoveStateDir) rmSync(rt.stateDir, { recursive: true, force: true });
  }
}
