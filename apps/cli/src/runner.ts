import { CONTRACT_VERSION, computeContractVersion, contract, segment5Contract, type AnyContractRouter, type BearerToken } from "@orca-board/contract";
import { hasUpgradeStateFile, resolveRuntimePaths } from "@orca-board/host-runtime";
import { parseGeneratedCommandArgs } from "./api-definition/arg-input.ts";
import { invalidOptionFailure, routeCliArgv, type BuiltinCommandName, type GlobalCliFlags, type MatchedCommand } from "./api-definition/arg-router.ts";
import {
  handleDeviceCommand,
  handleOpenCommand,
  handlePairCommand,
  handleServeCommand,
  handleServiceCommand,
  handleTailscaleCommand,
  type BuiltinHandlerContext,
} from "./builtin-handlers.ts";
import { handleDoctorBuiltin } from "./release/doctor-command.ts";
import { handleSetupBuiltin } from "./release/setup-command.ts";
import { handleUninstallBuiltin } from "./release/uninstall-command.ts";
import { handleUpgradeBuiltin } from "./release/upgrade-command.ts";
import { callContractProcedure, resolveSegment5Router, type CliFetchFn } from "./shared/client.ts";
import { readNonEmptyEnv, resolveCliConfig, type ResolvedCliConfig } from "./config/config.ts";
import { resolveCliCredential } from "./credentials/credentials.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "./shared/exit-codes.ts";
import { formatCommandHelp, formatRootHelp, generateCliCommands, type GeneratedCommandSpec } from "./api-definition/generator.ts";
import { CLI_DETAIL_I18N_KEYS, buildCliFailure, type CliFailure, type CliTranslator } from "./shared/messages.ts";
import { OwnerCopyCollisionError, buildOwnerCopyGuardFailure } from "./shared/owner-copy-guard.ts";
import { executeRunCommand, formatRunHelp, parseRunCommandArgs } from "./agents/run-command.ts";
import { createDefaultCliDeps, type CliRuntimeDeps } from "./runtime-deps.ts";
import { executeWorkGroupReportCommand, validateWorkGroupReportInput } from "./work-groups/report-command.ts";

export { createDefaultCliDeps, type CliRuntimeDeps };

function emitJson(write: (text: string) => void, value: unknown): void {
  write(`${JSON.stringify(value, null, 2)}\n`);
}

function emitFailure(deps: CliRuntimeDeps, failure: CliFailure): CliExitCode {
  emitJson(deps.writeStderr, failure.envelope);
  return failure.exitCode;
}

async function resolveAuthenticatedContext(
  deps: CliRuntimeDeps,
  urlOverride: string | undefined,
  orcaHomeOverride: string | undefined,
): Promise<{ readonly ok: true; readonly config: ResolvedCliConfig; readonly token: BearerToken } | { readonly ok: false; readonly failure: CliFailure }> {
  const resolved = await resolveCliConfig({
    ...deps,
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    ...(urlOverride !== undefined ? { urlOverride } : {}),
  });
  if (!resolved.ok) return resolved;
  const cred = await resolveCliCredential({
    ...deps,
    ownerTokenPath: resolved.config.paths.ownerTokenPath,
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
  });
  if (!cred.ok) return cred;
  if (urlOverride === undefined && readNonEmptyEnv(deps.env, "ORCA_URL") === undefined && cred.backendUrl !== undefined) {
    const withCredUrl = await resolveCliConfig({
      ...deps,
      ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
      urlOverride: cred.backendUrl,
    });
    if (!withCredUrl.ok) return withCredUrl;
    return { ok: true, config: withCredUrl.config, token: cred.token };
  }
  return { ok: true, config: resolved.config, token: cred.token };
}

function resolveConsistentFlagOverride(
  field: "url" | "orca-home",
  subcommandValue: string | undefined,
  globalValue: string | undefined,
  translator?: CliTranslator,
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false; readonly failure: CliFailure } {
  if (subcommandValue !== undefined && globalValue !== undefined && subcommandValue !== globalValue) {
    return { ok: false, failure: invalidOptionFailure(field, `conflicting_${field}_options`, translator) };
  }
  return { ok: true, value: subcommandValue ?? globalValue };
}

async function runAuthenticatedAction(
  deps: CliRuntimeDeps,
  globals: GlobalCliFlags,
  overrides: { readonly urlOverride?: string; readonly orcaHomeOverride?: string },
  contractVersion: string,
  action: (
    clientOptions: {
      readonly router: AnyContractRouter;
      readonly apiBaseUrl: string;
      readonly token: BearerToken;
      readonly contractVersion: string;
      readonly fetchImpl?: CliFetchFn;
      readonly translator: CliTranslator;
    },
    config: ResolvedCliConfig,
  ) => Promise<{ readonly ok: true; readonly data: unknown; readonly emitStdout?: boolean } | { readonly ok: false; readonly failure: CliFailure }>,
): Promise<CliExitCode> {
  const urlRes = resolveConsistentFlagOverride("url", overrides.urlOverride, globals.url, deps.translator);
  if (!urlRes.ok) return emitFailure(deps, urlRes.failure);
  const homeRes = resolveConsistentFlagOverride("orca-home", overrides.orcaHomeOverride, globals.orcaHome, deps.translator);
  if (!homeRes.ok) return emitFailure(deps, homeRes.failure);
  const ctx = await resolveAuthenticatedContext(deps, urlRes.value, homeRes.value);
  if (!ctx.ok) return emitFailure(deps, ctx.failure);
  const result = await action(
    {
      router: deps.router, apiBaseUrl: ctx.config.apiBaseUrl, token: ctx.token,
      contractVersion, ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      translator: deps.translator,
    },
    ctx.config,
  );
  if (!result.ok) return emitFailure(deps, result.failure);
  if (result.emitStdout !== false) emitJson(deps.writeStdout, result.data);
  return CLI_EXIT_CODES.OK;
}

function buildBuiltinContext(deps: CliRuntimeDeps): BuiltinHandlerContext {
  return {
    env: deps.env, homeDir: deps.homeDir, realHomeDir: deps.realHomeDir, writeStdout: deps.writeStdout,
    fileExists: deps.fileExists, openBrowser: deps.openBrowser, launchServer: deps.launchServer,
    serviceAdapter: deps.serviceAdapter, runTailscaleCommand: deps.runTailscaleCommand,
    ...(deps.usesDefaultTailscaleRunner !== undefined ? { usesDefaultTailscaleRunner: deps.usesDefaultTailscaleRunner } : {}),
    pairingScreen: deps.pairingScreen, translator: deps.translator,
    emitJsonStdout: (value: unknown) => { emitJson(deps.writeStdout, value); },
    emitFailure: (failure: CliFailure) => emitFailure(deps, failure),
    resolveConfig: (overrides) => resolveCliConfig({ ...deps, ...overrides }),
    runAuthenticated: (globals, overrides, contractVersion, action) => runAuthenticatedAction(deps, globals, overrides, contractVersion, action),
  };
}

async function handleRunBuiltin(
  args: readonly string[],
  globals: GlobalCliFlags,
  contractVersion: string,
  deps: CliRuntimeDeps,
  ctx: BuiltinHandlerContext,
): Promise<CliExitCode> {
  const parsed = parseRunCommandArgs(args, ctx.translator);
  if (!parsed.ok) return ctx.emitFailure(parsed.failure);
  if (parsed.help || globals.help) {
    ctx.writeStdout(formatRunHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  return ctx.runAuthenticated(globals, parsed, contractVersion, async (opts) => {
    const out = await executeRunCommand({
      ...opts, env: ctx.env, defaultCwd: deps.cwd ?? process.cwd(),
      provider: parsed.provider, providerArgs: parsed.providerArgs, isWorkerRole: parsed.isWorkerRole,
      ...(parsed.machine !== undefined ? { machine: parsed.machine } : {}),
      ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.hookBackendUrl !== undefined ? { hookBackendUrl: parsed.hookBackendUrl } : {}),
    });
    return out.ok ? { ok: true, data: out.output } : out;
  });
}

function dispatchBuiltinCommand(
  name: BuiltinCommandName,
  args: readonly string[],
  globals: GlobalCliFlags,
  contractVersion: string,
  deps: CliRuntimeDeps,
): Promise<CliExitCode> {
  const ctx = buildBuiltinContext(deps);
  const relCtx = { ...ctx, args, globals, contractVersion, adapter: ctx.serviceAdapter };
  switch (name) {
    case "open": return handleOpenCommand(args, globals, contractVersion, ctx);
    case "serve": return handleServeCommand(args, globals, contractVersion, ctx);
    case "service": return handleServiceCommand(args, globals, contractVersion, ctx);
    case "pair": return handlePairCommand(args, globals, contractVersion, ctx);
    case "device": return handleDeviceCommand(args, globals, contractVersion, ctx);
    case "tailscale": return handleTailscaleCommand(args, globals, contractVersion, ctx);
    case "run": return handleRunBuiltin(args, globals, contractVersion, deps, ctx);
    case "setup": return handleSetupBuiltin(relCtx);
    case "doctor": return handleDoctorBuiltin(relCtx);
    case "upgrade": return handleUpgradeBuiltin(relCtx);
    case "uninstall": return handleUninstallBuiltin(relCtx);
  }
}

async function handleGeneratedCommand(
  command: GeneratedCommandSpec,
  args: readonly string[],
  globals: GlobalCliFlags,
  contractVersion: string,
  deps: CliRuntimeDeps,
): Promise<CliExitCode> {
  const parsed = parseGeneratedCommandArgs(command, args, deps.translator);
  if (!parsed.ok) return emitFailure(deps, parsed.failure);
  if (parsed.help || globals.help) {
    deps.writeStdout(formatCommandHelp(command, contractVersion, deps.translator));
    return CLI_EXIT_CODES.OK;
  }
  if (command.keyPath === "workGroups.report") {
    const validated = validateWorkGroupReportInput(parsed.input, deps.translator);
    if (!validated.ok) return emitFailure(deps, validated.failure);
    return runAuthenticatedAction(deps, globals, parsed, contractVersion, (opts) =>
      executeWorkGroupReportCommand({ ...opts, env: deps.env, input: validated.data }),
    );
  }
  return runAuthenticatedAction(deps, globals, parsed, contractVersion, (opts) => {
    const targetRouter = command.pathSegments[0] === "questions" ? resolveSegment5Router(opts.router, "questions") : opts.router;
    return callContractProcedure({ ...opts, router: targetRouter }, command.pathSegments, parsed.input);
  });
}

function maybeEmitResidualUpgradeStateNotice(match: MatchedCommand, deps: CliRuntimeDeps): void {
  if (match.kind === "root_help" || match.kind === "version") return;
  if (match.globals.help || match.args.includes("-h") || match.args.includes("--help") || match.args[0] === "help") return;
  if (match.kind === "builtin" && match.name === "upgrade" && (match.args.includes("--resume") || match.args.includes("--rollback"))) return;
  const homeIdx = match.args.indexOf("--orca-home");
  const argHome = homeIdx >= 0 ? match.args[homeIdx + 1] : undefined;
  const orcaHome = (argHome !== undefined && !argHome.startsWith("-") ? argHome : undefined) ?? match.globals.orcaHome;
  const rt = resolveRuntimePaths({ env: deps.env, homeDir: deps.homeDir, ...(orcaHome !== undefined ? { orcaHomeOverride: orcaHome } : {}) });
  if (hasUpgradeStateFile(rt.stateDir)) {
    deps.writeStderr(`${deps.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_RESIDUAL_NOTICE)}\n`);
  }
}

async function dispatchCli(argv: readonly string[], deps: CliRuntimeDeps): Promise<CliExitCode> {
  const ver = deps.router === contract ? CONTRACT_VERSION : computeContractVersion(deps.router);
  const effectiveRouter: AnyContractRouter = deps.router === contract ? { ...contract, questions: segment5Contract.questions } : deps.router;
  const effectiveAliases: Readonly<Record<string, readonly (readonly string[])[]>> = deps.router === contract ? { "questions.register": [["ask"]], ...deps.aliases } : deps.aliases;
  const commands = generateCliCommands(effectiveRouter, { aliases: effectiveAliases });
  const routed = routeCliArgv(argv, commands, deps.translator);
  if (!routed.ok) return emitFailure(deps, routed.failure);
  maybeEmitResidualUpgradeStateNotice(routed.match, deps);
  switch (routed.match.kind) {
    case "root_help":
      deps.writeStdout(formatRootHelp(commands, ver, deps.translator));
      return CLI_EXIT_CODES.OK;
    case "version":
      emitJson(deps.writeStdout, { contractVersion: ver });
      return CLI_EXIT_CODES.OK;
    case "builtin":
      return dispatchBuiltinCommand(routed.match.name, routed.match.args, routed.match.globals, ver, deps);
    case "generated":
      return handleGeneratedCommand(routed.match.command, routed.match.args, routed.match.globals, ver, deps);
  }
}

export async function runOrcaCli(argv: readonly string[], deps: CliRuntimeDeps = createDefaultCliDeps()): Promise<CliExitCode> {
  try {
    return await dispatchCli(argv, deps);
  } catch (err: unknown) {
    if (err instanceof OwnerCopyCollisionError) return emitFailure(deps, buildOwnerCopyGuardFailure(err.collisions, deps.translator));
    const reason = err instanceof Error ? err.message : String(err);
    return emitFailure(deps, buildCliFailure({ code: "INTERNAL_ERROR", params: { reason }, retryable: false, aiHint: "report_internal_error", translator: deps.translator }));
  }
}
