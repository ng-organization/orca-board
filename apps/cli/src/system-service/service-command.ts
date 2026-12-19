import { formatBuiltinCommandHelp, invalidOptionFailure, parseStrictStringFlags } from "../api-definition/arg-router.ts";
import type { ResolvedCliConfig } from "../config/config.ts";
import { CLI_DETAIL_I18N_KEYS, buildCliFailure, defaultCliTranslator, type CliFailure, type CliTranslator } from "../shared/messages.ts";
import { DEFAULT_PORT } from "../shared/paths.ts";
import { resolveServerEntryPath } from "./serve-command.ts";
import { installDarwinService, restartDarwinService, statusDarwinService, stopDarwinService, uninstallDarwinService } from "./service-ops-darwin.ts";
import { installLinuxService, restartLinuxService, statusLinuxService, stopLinuxService, uninstallLinuxService } from "./service-ops-linux.ts";
import type { ServicePlatformAdapter } from "./service-platform.ts";
import { buildServiceEnvironment, normalizeServicePlatform, resolveManagedInstallPaths, resolveManagedInstallRoot, resolveServiceFiles, resolveServiceIdentity, type ServiceDefinitionSpec } from "./service-spec.ts";
import type { ServiceAction, ServiceMutationOutput, ServiceOpContext, ServiceOpError, ServiceOpResult, ServiceStatusOutput } from "./service-types.ts";

// Under heavy load server startup can take 13-27s before listening; combined with fast-fail on exit, 60s covers slow starts while staying below systemd's 90s default.
export const DEFAULT_SERVICE_READY_TIMEOUT_MS = 60_000;
const MIN_READY_TIMEOUT_MS = 500;
const MAX_READY_TIMEOUT_MS = 120_000;

export type ServiceCommandArgsResult =
  | { readonly ok: true; readonly help: true }
  | {
      readonly ok: true;
      readonly help: false;
      readonly action: ServiceAction;
      readonly nameOverride?: string;
      readonly portOverride?: string;
      readonly orcaHomeOverride?: string;
      readonly timeoutMs: number;
    }
  | { readonly ok: false; readonly failure: CliFailure };

function parseServiceAction(token: string | undefined): ServiceAction | null {
  if (token === "install" || token === "uninstall" || token === "status" || token === "stop" || token === "restart") {
    return token;
  }
  return null;
}

function parseTimeoutMs(
  raw: string | undefined,
  translator?: CliTranslator,
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly failure: CliFailure } {
  if (raw === undefined) return { ok: true, value: DEFAULT_SERVICE_READY_TIMEOUT_MS };
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    return { ok: false, failure: invalidOptionFailure("timeout-ms", "expected_integer", translator) };
  }
  const num = Number.parseInt(trimmed, 10);
  if (num < MIN_READY_TIMEOUT_MS || num > MAX_READY_TIMEOUT_MS) {
    return {
      ok: false,
      failure: invalidOptionFailure("timeout-ms", `out_of_range_${String(MIN_READY_TIMEOUT_MS)}_${String(MAX_READY_TIMEOUT_MS)}`, translator),
    };
  }
  return { ok: true, value: num };
}

export function parseServiceCommandArgs(
  args: readonly string[],
  translator?: CliTranslator,
): ServiceCommandArgsResult {
  const first = args[0];
  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    return { ok: true, help: true };
  }
  const action = parseServiceAction(first);
  if (action === null) {
    return { ok: false, failure: invalidOptionFailure("service", `unknown_action_${first}`, translator) };
  }
  const parsed = parseStrictStringFlags(args.slice(1), ["name", "port", "orca-home", "timeout-ms"], translator);
  if (!parsed.ok) return parsed;
  if (parsed.help) return { ok: true, help: true };
  const timeout = parseTimeoutMs(parsed.values["timeout-ms"], translator);
  if (!timeout.ok) return timeout;
  const { name: nameVal, port: portVal, "orca-home": homeVal } = parsed.values;
  return {
    ok: true,
    help: false,
    action,
    ...(nameVal !== undefined ? { nameOverride: nameVal } : {}),
    ...(portVal !== undefined ? { portOverride: portVal } : {}),
    ...(homeVal !== undefined ? { orcaHomeOverride: homeVal } : {}),
    timeoutMs: timeout.value,
  };
}

export function formatServiceHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return formatBuiltinCommandHelp(
    "service <install|uninstall|status|stop|restart>",
    CLI_DETAIL_I18N_KEYS.COMMAND_SERVICE_SUMMARY,
    [
      `  --name <name>       ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SERVICE_NAME)}`,
      `  --port <port>       ${translator(CLI_DETAIL_I18N_KEYS.OPTION_PORT, { port: DEFAULT_PORT })}`,
      `  --orca-home <dir>   ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
      `  --timeout-ms <ms>   ${translator(CLI_DETAIL_I18N_KEYS.OPTION_TIMEOUT_MS, { timeoutMs: DEFAULT_SERVICE_READY_TIMEOUT_MS })}`,
    ],
    contractVersion,
    translator,
  );
}

const NOT_READY_FAILURE_SPECS = {
  exited: { retryable: false, aiHint: "report_internal_error", detailKey: CLI_DETAIL_I18N_KEYS.SERVICE_EXITED },
  still_starting: { retryable: true, aiHint: "retry_with_backoff", detailKey: CLI_DETAIL_I18N_KEYS.SERVICE_STILL_STARTING },
  not_ready: { retryable: true, aiHint: "retry_with_backoff", detailKey: CLI_DETAIL_I18N_KEYS.SERVICE_NOT_READY },
} as const;

function mapServiceOpErrorToFailure(
  err: ServiceOpError,
  logDir: string,
  translator?: CliTranslator,
): CliFailure {
  const translatorOpt = translator !== undefined ? { translator } : {};
  switch (err.errorKind) {
    case "not_installed":
      return buildCliFailure({
        code: "BACKEND_UNAVAILABLE",
        params: { detail: err.detail },
        retryable: false,
        aiHint: "request_owner_action",
        detailKey: CLI_DETAIL_I18N_KEYS.SERVICE_NOT_INSTALLED,
        ...translatorOpt,
      });
    case "manager_unavailable":
      return buildCliFailure({
        code: "BACKEND_UNAVAILABLE",
        params: { command: err.command, detail: err.detail },
        retryable: false,
        aiHint: "request_owner_action",
        detailKey: CLI_DETAIL_I18N_KEYS.SERVICE_MANAGER_UNAVAILABLE,
        ...translatorOpt,
      });
    case "exited":
    case "still_starting":
    case "not_ready":
      return buildCliFailure({
        code: "BACKEND_UNAVAILABLE",
        params: { command: err.command, detail: err.detail, logDir },
        ...NOT_READY_FAILURE_SPECS[err.errorKind],
        ...translatorOpt,
      });
    case "command_failed":
      return buildCliFailure({
        code: "INTERNAL_ERROR",
        params: { command: err.command, detail: err.detail },
        retryable: false,
        aiHint: "report_internal_error",
        detailKey: CLI_DETAIL_I18N_KEYS.SERVICE_COMMAND_FAILED,
        ...translatorOpt,
      });
  }
}

export interface ExecuteServiceCommandOptions {
  readonly action: ServiceAction;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly config: ResolvedCliConfig;
  readonly nameOverride?: string;
  readonly orcaHomeOverride?: string;
  readonly portOverride?: string;
  readonly timeoutMs: number;
  readonly adapter: ServicePlatformAdapter;
  readonly translator?: CliTranslator;
}

export function stopInstalledService(
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceMutationOutput>> {
  return ctx.spec.platform === "linux" ? stopLinuxService(ctx) : stopDarwinService(ctx);
}

function dispatchPlatformServiceOp(
  action: ServiceAction,
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceStatusOutput | ServiceMutationOutput>> {
  if (action === "stop") return stopInstalledService(ctx);
  if (ctx.spec.platform === "linux") {
    switch (action) {
      case "install": return installLinuxService(ctx);
      case "uninstall": return uninstallLinuxService(ctx);
      case "status": return statusLinuxService(ctx);
      case "restart": return restartLinuxService(ctx);
    }
  }
  switch (action) {
    case "install": return installDarwinService(ctx);
    case "uninstall": return uninstallDarwinService(ctx);
    case "status": return statusDarwinService(ctx);
    case "restart": return restartDarwinService(ctx);
  }
}

function buildServerEntryNotFoundFailure(translator?: CliTranslator): CliFailure {
  return buildCliFailure({
    code: "BACKEND_UNAVAILABLE",
    params: { startCommand: "orca serve" },
    retryable: false,
    aiHint: "report_internal_error",
    detailKey: CLI_DETAIL_I18N_KEYS.SERVER_ENTRY_NOT_FOUND,
    ...(translator !== undefined ? { translator } : {}),
  });
}

async function resolveInstallEntry(
  options: ExecuteServiceCommandOptions,
  installRoot: string | null,
): Promise<{ readonly ok: true; readonly entryPath: string } | { readonly ok: false; readonly failure: CliFailure }> {
  if (options.action !== "install") return { ok: true, entryPath: "" };
  if (installRoot !== null) {
    const managed = resolveManagedInstallPaths(installRoot);
    if (await options.adapter.fileExists(managed.serverEntryPath)) {
      return { ok: true, entryPath: managed.serverEntryPath };
    }
    return { ok: false, failure: buildServerEntryNotFoundFailure(options.translator) };
  }
  const entry = await resolveServerEntryPath(options.env, (p) => options.adapter.fileExists(p));
  if (entry !== null && entry.length > 0) return { ok: true, entryPath: entry };
  return { ok: false, failure: buildServerEntryNotFoundFailure(options.translator) };
}

async function buildServiceSpecForOptions(
  options: ExecuteServiceCommandOptions,
): Promise<{ readonly ok: true; readonly spec: ServiceDefinitionSpec } | { readonly ok: false; readonly failure: CliFailure }> {
  const platform = normalizeServicePlatform(options.adapter.platform);
  if (platform === null) {
    return {
      ok: false,
      failure: buildCliFailure({
        code: "INVALID_INPUT",
        params: { platform: options.adapter.platform },
        retryable: false,
        aiHint: "request_owner_action",
        detailKey: CLI_DETAIL_I18N_KEYS.SERVICE_UNSUPPORTED_PLATFORM,
        ...(options.translator !== undefined ? { translator: options.translator } : {}),
      }),
    };
  }
  const orcaHome = options.config.paths.orcaHomeRoot ?? undefined;
  const idRes = resolveServiceIdentity({
    ...(options.nameOverride !== undefined ? { explicitName: options.nameOverride } : {}),
    isolated: options.config.paths.isolated,
    ...(orcaHome !== undefined ? { orcaHome } : {}),
  });
  if (!idRes.ok) {
    return {
      ok: false,
      failure: invalidOptionFailure("name", `invalid_service_name_${idRes.invalidName}`, options.translator),
    };
  }
  const installRoot = resolveManagedInstallRoot(options.env);
  const entryRes = await resolveInstallEntry(options, installRoot);
  if (!entryRes.ok) return entryRes;
  const nodePath = installRoot !== null
    ? resolveManagedInstallPaths(installRoot).nodePath
    : options.adapter.execPath;
  return {
    ok: true,
    spec: {
      platform,
      identity: idRes.identity,
      paths: resolveServiceFiles({ platform, homeDir: options.homeDir, env: options.env, stateDir: options.config.paths.stateDir, identity: idRes.identity }),
      nodePath,
      serverEntryPath: entryRes.entryPath,
      environment: buildServiceEnvironment({
        platform,
        env: options.env,
        homeDir: options.homeDir,
        nodePath,
        ...(orcaHome !== undefined ? { orcaHome } : {}),
        ...(options.portOverride !== undefined ? { portOverride: options.config.port } : {}),
      }),
    },
  };
}

export async function executeServiceCommand(
  options: ExecuteServiceCommandOptions,
): Promise<{ readonly ok: true; readonly data: ServiceStatusOutput | ServiceMutationOutput } | { readonly ok: false; readonly failure: CliFailure }> {
  const specRes = await buildServiceSpecForOptions(options);
  if (!specRes.ok) return specRes;
  const result = await dispatchPlatformServiceOp(options.action, {
    spec: specRes.spec,
    homeDir: options.homeDir,
    baseUrl: options.config.baseUrl,
    port: options.config.port,
    logDir: options.config.paths.logDir,
    explicitPortOverride: options.portOverride !== undefined,
    timeoutMs: options.timeoutMs,
    adapter: options.adapter,
    ...(options.translator !== undefined ? { translator: options.translator } : {}),
  });
  if (!result.ok) {
    return {
      ok: false,
      failure: mapServiceOpErrorToFailure(
        result,
        result.logDir ?? options.config.paths.logDir,
        options.translator,
      ),
    };
  }
  return { ok: true, data: result.data };
}
