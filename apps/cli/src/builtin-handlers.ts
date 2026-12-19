import type { AnyContractRouter, BearerToken } from "@orca-board/contract";
import type { PortPurpose } from "@orca-board/host-runtime";
import type { GlobalCliFlags } from "./api-definition/arg-router.ts";
import type { CliFetchFn } from "./shared/client.ts";
import { DEFAULT_PORT, readNonEmptyEnv, type ResolveCliConfigResult, type ResolvedCliConfig } from "./config/config.ts";
import {
  executeDeviceCheckCommand, executeDeviceListCommand, executeDeviceRevokeCommand,
  formatDeviceCheckHelp, formatDeviceHelp, formatDeviceLsHelp, formatDeviceRevokeHelp,
  parseDeviceCommandArgs,
} from "./pairing/device-command.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "./shared/exit-codes.ts";
import type { CliFailure, CliTranslator } from "./shared/messages.ts";
import {
  executeOpenCommand,
  formatOpenHelp,
  parseOpenCommandArgs,
  type BrowserOpener,
} from "./pairing/open-command.ts";
import {
  checkPairTtyGuard,
  executePairCommand,
  formatPairHelp,
  parsePairCommandArgs,
} from "./pairing/pair-command.ts";
import type { PairingScreenSession } from "./pairing/qr.ts";
import {
  executeServeCommand,
  formatServeHelp,
  parseServeCommandArgs,
  type ServerLauncher,
} from "./system-service/serve-command.ts";
import {
  executeServiceCommand,
  formatServiceHelp,
  parseServiceCommandArgs,
} from "./system-service/service-command.ts";
import type { ServicePlatformAdapter } from "./system-service/service-platform.ts";
import {
  checkTailscaleSetup,
  createDefaultTailscaleRunner,
  toPublicTailscaleReport,
  type TailscaleCommandRunner,
} from "./pairing/tailscale.ts";
import {
  formatTailscaleCheckHelp,
  formatTailscaleHelp,
  parseTailscaleCommandArgs,
} from "./pairing/tailscale-command.ts";

interface BuiltinAuthenticatedOpts {
  readonly router: AnyContractRouter;
  readonly apiBaseUrl: string;
  readonly token: BearerToken;
  readonly contractVersion: string;
  readonly fetchImpl?: CliFetchFn;
  readonly translator: CliTranslator;
}

export interface BuiltinHandlerContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly realHomeDir: string;
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
  readonly isInteractiveTty: boolean;
  readonly confirmPrompt: (message: string) => Promise<boolean>;
  readonly fileExists: (filePath: string) => Promise<boolean>;
  readonly openBrowser: BrowserOpener;
  readonly launchServer: ServerLauncher;
  readonly serviceAdapter: ServicePlatformAdapter;
  readonly runTailscaleCommand: TailscaleCommandRunner;
  readonly usesDefaultTailscaleRunner?: boolean;
  readonly pairingScreen: PairingScreenSession;
  readonly translator: CliTranslator;
  readonly emitJsonStdout: (value: unknown) => void;
  readonly emitFailure: (failure: CliFailure) => CliExitCode;
  readonly resolveConfig: (overrides: {
    readonly orcaHomeOverride?: string;
    readonly urlOverride?: string;
    readonly portOverride?: string;
    readonly portPurpose?: PortPurpose;
  }) => Promise<ResolveCliConfigResult>;
  readonly runAuthenticated: (
    globals: GlobalCliFlags,
    overrides: { readonly urlOverride?: string; readonly orcaHomeOverride?: string },
    contractVersion: string,
    action: (
      clientOptions: BuiltinAuthenticatedOpts,
      config: ResolvedCliConfig,
    ) => Promise<
      | { readonly ok: true; readonly data: unknown; readonly emitStdout?: boolean }
      | { readonly ok: false; readonly failure: CliFailure }
    >,
  ) => Promise<CliExitCode>;
}

function resolveTailscaleRunner(
  ctx: BuiltinHandlerContext,
  config: ResolvedCliConfig,
): TailscaleCommandRunner {
  if (ctx.usesDefaultTailscaleRunner !== true) {
    return ctx.runTailscaleCommand;
  }
  return createDefaultTailscaleRunner({
    bin: config.tailscaleBin,
    env: ctx.env,
  });
}

function buildExtraHomeDirs(
  ctx: BuiltinHandlerContext,
  config: ResolvedCliConfig,
): readonly string[] {
  const orcaHome = config.paths.orcaHomeRoot;
  return orcaHome !== null
    ? [ctx.homeDir, ctx.realHomeDir, orcaHome]
    : [ctx.homeDir, ctx.realHomeDir];
}

export async function handleOpenCommand(
  args: readonly string[],
  globals: GlobalCliFlags,
  contractVersion: string,
  ctx: BuiltinHandlerContext,
): Promise<CliExitCode> {
  const parsed = parseOpenCommandArgs(args, ctx.translator);
  if (!parsed.ok) return ctx.emitFailure(parsed.failure);
  if (parsed.help || globals.help) {
    ctx.writeStdout(formatOpenHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  const explicitUrl =
    parsed.urlOverride !== undefined ||
    globals.url !== undefined ||
    readNonEmptyEnv(ctx.env, "ORCA_URL") !== undefined;
  return ctx.runAuthenticated(globals, parsed, contractVersion, async (opts, cfg) => {
    const out = await executeOpenCommand({
      ...opts,
      env: ctx.env,
      baseUrl: cfg.baseUrl,
      explicitUrl,
      openBrowser: ctx.openBrowser,
    });
    return out.ok ? { ok: true, data: out.output } : out;
  });
}

export async function handleServeCommand(
  args: readonly string[],
  globals: GlobalCliFlags,
  contractVersion: string,
  ctx: BuiltinHandlerContext,
): Promise<CliExitCode> {
  const parsed = parseServeCommandArgs(args, ctx.translator);
  if (!parsed.ok) return ctx.emitFailure(parsed.failure);
  if (parsed.help || globals.help) {
    ctx.writeStdout(formatServeHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  const orcaHomeOverride = parsed.orcaHomeOverride ?? globals.orcaHome;
  const resolved = await ctx.resolveConfig({
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    ...(parsed.portOverride !== undefined ? { portOverride: parsed.portOverride } : {}),
    portPurpose: "listen",
  });
  if (!resolved.ok) return ctx.emitFailure(resolved.failure);
  const out = await executeServeCommand({
    env: ctx.env,
    config: resolved.config,
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    fileExists: ctx.fileExists,
    launchServer: ctx.launchServer,
    translator: ctx.translator,
  });
  return out.ok ? out.exitCode : ctx.emitFailure(out.failure);
}

export async function handleServiceCommand(
  args: readonly string[],
  globals: GlobalCliFlags,
  contractVersion: string,
  ctx: BuiltinHandlerContext,
): Promise<CliExitCode> {
  const parsed = parseServiceCommandArgs(args, ctx.translator);
  if (!parsed.ok) return ctx.emitFailure(parsed.failure);
  if (parsed.help || globals.help) {
    ctx.writeStdout(formatServiceHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  const orcaHomeOverride = parsed.orcaHomeOverride ?? globals.orcaHome;
  const resolved = await ctx.resolveConfig({
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    ...(parsed.portOverride !== undefined ? { portOverride: parsed.portOverride } : {}),
  });
  if (!resolved.ok) return ctx.emitFailure(resolved.failure);
  const out = await executeServiceCommand({
    action: parsed.action,
    env: ctx.env,
    homeDir: ctx.homeDir,
    config: resolved.config,
    ...(parsed.nameOverride !== undefined ? { nameOverride: parsed.nameOverride } : {}),
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    ...(parsed.portOverride !== undefined ? { portOverride: parsed.portOverride } : {}),
    timeoutMs: parsed.timeoutMs,
    adapter: ctx.serviceAdapter,
    translator: ctx.translator,
  });
  if (!out.ok) return ctx.emitFailure(out.failure);
  ctx.emitJsonStdout(out.data);
  return CLI_EXIT_CODES.OK;
}

export async function handlePairCommand(
  args: readonly string[],
  globals: GlobalCliFlags,
  contractVersion: string,
  ctx: BuiltinHandlerContext,
): Promise<CliExitCode> {
  const parsed = parsePairCommandArgs(args, ctx.translator);
  if (!parsed.ok) return ctx.emitFailure(parsed.failure);
  if (parsed.help || globals.help) {
    ctx.writeStdout(formatPairHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  const ttyBlocked = checkPairTtyGuard(ctx.pairingScreen, ctx.translator);
  if (ttyBlocked !== null) return ctx.emitFailure(ttyBlocked);
  return ctx.runAuthenticated(globals, parsed, contractVersion, async (opts, cfg) => {
    const out = await executePairCommand({
      ...opts,
      env: ctx.env,
      backendPort: cfg.port,
      extraHomeDirs: buildExtraHomeDirs(ctx, cfg),
      ...(parsed.deviceName !== undefined ? { deviceName: parsed.deviceName } : {}),
      runTailscaleCommand: resolveTailscaleRunner(ctx, cfg),
      pairingScreen: ctx.pairingScreen,
    });
    return out.ok ? { ok: true, data: out.outcome, emitStdout: false } : out;
  });
}

export async function handleDeviceCommand(
  args: readonly string[], globals: GlobalCliFlags, contractVersion: string, ctx: BuiltinHandlerContext,
): Promise<CliExitCode> {
  const parsed = parseDeviceCommandArgs(args, ctx.translator);
  if (!parsed.ok) return ctx.emitFailure(parsed.failure);
  if (parsed.kind === "help") {
    ctx.writeStdout(formatDeviceHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.kind === "ls_help" || (globals.help && parsed.kind === "ls")) {
    ctx.writeStdout(formatDeviceLsHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.kind === "revoke_help" || (globals.help && parsed.kind === "revoke")) {
    ctx.writeStdout(formatDeviceRevokeHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.kind === "check_help" || (globals.help && parsed.kind === "check")) {
    ctx.writeStdout(formatDeviceCheckHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  return ctx.runAuthenticated(globals, parsed, contractVersion, async (opts) => {
    if (parsed.kind === "ls") {
      const out = await executeDeviceListCommand({ ...opts, env: ctx.env });
      return out.ok ? { ok: true, data: out.output } : out;
    }
    if (parsed.kind === "check") {
      const out = await executeDeviceCheckCommand({ ...opts, env: ctx.env, machine: parsed.machine });
      return out.ok ? { ok: true, data: out.output } : out;
    }
    const out = await executeDeviceRevokeCommand({ ...opts, env: ctx.env, deviceId: parsed.deviceId });
    return out.ok ? { ok: true, data: out.output } : out;
  });
}

export async function handleTailscaleCommand(
  args: readonly string[],
  globals: GlobalCliFlags,
  contractVersion: string,
  ctx: BuiltinHandlerContext,
): Promise<CliExitCode> {
  const parsed = parseTailscaleCommandArgs(args, ctx.translator);
  if (!parsed.ok) return ctx.emitFailure(parsed.failure);
  if (parsed.kind === "help") {
    ctx.writeStdout(formatTailscaleHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.kind === "check_help" || globals.help) {
    ctx.writeStdout(
      formatTailscaleCheckHelp(contractVersion, DEFAULT_PORT, ctx.translator),
    );
    return CLI_EXIT_CODES.OK;
  }
  const orcaHomeOverride = parsed.orcaHomeOverride ?? globals.orcaHome;
  const urlOverride = parsed.urlOverride ?? globals.url;
  const resolved = await ctx.resolveConfig({
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    ...(urlOverride !== undefined ? { urlOverride } : {}),
    ...(parsed.portOverride !== undefined ? { portOverride: parsed.portOverride } : {}),
  });
  if (!resolved.ok) return ctx.emitFailure(resolved.failure);
  const report = await checkTailscaleSetup({
    backendPort: resolved.config.port,
    runCommand: resolveTailscaleRunner(ctx, resolved.config),
    extraHomeDirs: buildExtraHomeDirs(ctx, resolved.config),
    translator: ctx.translator,
  });
  ctx.emitJsonStdout(toPublicTailscaleReport(report));
  return report.ready ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
}
