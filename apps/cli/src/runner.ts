import {
  CONTRACT_VERSION,
  computeContractVersion,
  contract,
} from "@orca-board/contract";
import { executeRunCommand, formatRunHelp, parseRunCommandArgs } from "./agents/run-command.ts";
import { parseGeneratedCommandArgs, type GeneratedOptionValue } from "./api-definition/arg-input.ts";
import {
  routeCliArgv,
  type BuiltinCommandName,
  type GlobalCliFlags,
} from "./api-definition/arg-router.ts";
import {
  formatCommandHelp,
  formatRootHelp,
  generateCliCommands,
  type GeneratedCommandSpec,
} from "./api-definition/generator.ts";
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
import {
  buildBuiltinHandlerContext,
  createDefaultCliDeps,
  emitCliFailure,
  emitCliJson,
  maybeEmitResidualUpgradeStateNotice,
  runAuthenticatedCliAction,
  type CliRuntimeDeps,
} from "./runtime-deps.ts";
import { callContractProcedure } from "./shared/client.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "./shared/exit-codes.ts";
import { buildCliFailure } from "./shared/messages.ts";
import {
  OwnerCopyCollisionError,
  buildOwnerCopyGuardFailure,
} from "./shared/owner-copy-guard.ts";
import { handleWorkGroupAnswerCommand, toAnswerFlags } from "./work-groups/answer-command.ts";
import { handleWorkGroupMergeCommand } from "./work-groups/merge-command.ts";
import {
  executeWorkGroupReportCommand,
  validateWorkGroupReportInput,
} from "./work-groups/report-command.ts";
import { handleSideBuiltin } from "./work-groups/side-command.ts";

export { createDefaultCliDeps, type CliRuntimeDeps };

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
      ...opts,
      env: ctx.env,
      defaultCwd: deps.cwd ?? process.cwd(),
      provider: parsed.provider,
      providerArgs: parsed.providerArgs,
      isWorkerRole: parsed.isWorkerRole,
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
  const ctx = buildBuiltinHandlerContext(deps);
  const relCtx = { ...ctx, args, globals, contractVersion, adapter: ctx.serviceAdapter };
  switch (name) {
    case "open":
      return handleOpenCommand(args, globals, contractVersion, ctx);
    case "serve":
      return handleServeCommand(args, globals, contractVersion, ctx);
    case "service":
      return handleServiceCommand(args, globals, contractVersion, ctx);
    case "pair":
      return handlePairCommand(args, globals, contractVersion, ctx);
    case "device":
      return handleDeviceCommand(args, globals, contractVersion, ctx);
    case "tailscale":
      return handleTailscaleCommand(args, globals, contractVersion, ctx);
    case "run":
      return handleRunBuiltin(args, globals, contractVersion, deps, ctx);
    case "side":
      return handleSideBuiltin(args, globals, contractVersion, ctx);
    case "setup":
      return handleSetupBuiltin(relCtx);
    case "doctor":
      return handleDoctorBuiltin(relCtx);
    case "upgrade":
      return handleUpgradeBuiltin(relCtx);
    case "uninstall":
      return handleUninstallBuiltin(relCtx);
  }
}

/** The backend may have stored it before the call failed; only the same value can be sent again without a second copy. */
function emitResendHints(deps: CliRuntimeDeps, generated: readonly GeneratedOptionValue[]): void {
  for (const { flagName, value } of generated) {
    deps.writeStderr(`${deps.translator("cli_generated_option.resend_hint", { flag: flagName, value })}\n`);
  }
}

async function handleGeneratedCommand(
  command: GeneratedCommandSpec,
  args: readonly string[],
  globals: GlobalCliFlags,
  contractVersion: string,
  deps: CliRuntimeDeps,
): Promise<CliExitCode> {
  const flags = command.keyPath === "workGroups.answer" ? toAnswerFlags(args, deps.translator) : { ok: true as const, args };
  if (!flags.ok) return emitCliFailure(deps, flags.failure);
  const parsed = parseGeneratedCommandArgs(command, flags.args, deps.translator);
  if (!parsed.ok) return emitCliFailure(deps, parsed.failure);
  if (parsed.help || globals.help) {
    deps.writeStdout(formatCommandHelp(command, contractVersion, deps.translator));
    return CLI_EXIT_CODES.OK;
  }
  if (command.keyPath === "workGroups.report") {
    const validated = validateWorkGroupReportInput(parsed.input, deps.translator);
    if (!validated.ok) return emitCliFailure(deps, validated.failure);
    return runAuthenticatedCliAction(deps, globals, parsed, contractVersion, (opts) =>
      executeWorkGroupReportCommand({ ...opts, env: deps.env, input: validated.data }),
    );
  }
  if (command.keyPath === "workGroups.merge") {
    return handleWorkGroupMergeCommand({
      deps,
      globals,
      overrides: parsed,
      contractVersion,
      input: parsed.input,
    });
  }
  if (command.keyPath === "workGroups.answer") {
    return handleWorkGroupAnswerCommand({ deps, globals, overrides: parsed, contractVersion, input: parsed.input });
  }
  return runAuthenticatedCliAction(deps, globals, parsed, contractVersion, async (opts) => {
    const result = await callContractProcedure(opts, command.pathSegments, parsed.input);
    if (!result.ok) emitResendHints(deps, parsed.generated ?? []);
    return result;
  });
}

async function dispatchCli(argv: readonly string[], deps: CliRuntimeDeps): Promise<CliExitCode> {
  const ver = deps.router === contract ? CONTRACT_VERSION : computeContractVersion(deps.router);
  const commands = generateCliCommands(deps.router, { aliases: deps.aliases });
  const routed = routeCliArgv(argv, commands, deps.translator);
  if (!routed.ok) return emitCliFailure(deps, routed.failure);
  maybeEmitResidualUpgradeStateNotice(routed.match, deps);
  switch (routed.match.kind) {
    case "root_help":
      deps.writeStdout(formatRootHelp(commands, ver, deps.translator));
      return CLI_EXIT_CODES.OK;
    case "version":
      emitCliJson(deps.writeStdout, { contractVersion: ver });
      return CLI_EXIT_CODES.OK;
    case "builtin":
      return dispatchBuiltinCommand(routed.match.name, routed.match.args, routed.match.globals, ver, deps);
    case "generated":
      return handleGeneratedCommand(routed.match.command, routed.match.args, routed.match.globals, ver, deps);
  }
}

export async function runOrcaCli(
  argv: readonly string[],
  deps: CliRuntimeDeps = createDefaultCliDeps(),
): Promise<CliExitCode> {
  try {
    return await dispatchCli(argv, deps);
  } catch (err: unknown) {
    if (err instanceof OwnerCopyCollisionError) {
      return emitCliFailure(deps, buildOwnerCopyGuardFailure(err.collisions, deps.translator));
    }
    const reason = err instanceof Error ? err.message : String(err);
    return emitCliFailure(
      deps,
      buildCliFailure({
        code: "INTERNAL_ERROR",
        params: { reason },
        retryable: false,
        aiHint: "report_internal_error",
        translator: deps.translator,
      }),
    );
  }
}
