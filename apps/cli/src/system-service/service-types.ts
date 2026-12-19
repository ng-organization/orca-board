import {
  CLI_DETAIL_I18N_KEYS,
  defaultCliTranslator,
  type CliTranslator,
} from "../shared/messages.ts";
import {
  defaultIsProcessAlive,
  probeServerHealth,
  usesRealServicePlatformIo,
  type CommandExecResult,
  type HealthProbeResult,
  type HealthTailscaleHostSnapshot,
  type ServiceNotReadyKind,
  type ServicePlatformAdapter,
} from "./service-platform.ts";
import type { ServiceDefinitionSpec, ServicePlatform } from "./service-spec.ts";

export type ServiceAction = "install" | "uninstall" | "status" | "stop" | "restart";
export type ServiceManagerKind = "systemd-user" | "launchd";

export const SERVICE_STOP_SETTLE_MS = 16_000;
const MAX_TAILSCALE_SETTLE_MS = 3_000;
const TAILSCALE_SETTLE_POLL_MS = 100;

export interface ServiceStatusOutput {
  readonly platform: ServicePlatform;
  readonly manager: ServiceManagerKind;
  readonly serviceName: string;
  readonly serviceFile: string;
  readonly envFile: string | null;
  readonly domain: string | null;
  readonly logDir: string;
  readonly port: number;
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly running: boolean;
  readonly healthy: boolean;
  readonly managerState: string;
  readonly pid: number | null;
  readonly startedAt: string | null;
  readonly contractVersion: string | null;
  readonly lingerEnabled: boolean | null;
  readonly hints: readonly string[];
}

export interface ServiceMutationOutput {
  readonly action: Exclude<ServiceAction, "status">;
  readonly platform: ServicePlatform;
  readonly manager: ServiceManagerKind;
  readonly serviceName: string;
  readonly serviceFile: string;
  readonly envFile: string | null;
  readonly domain: string | null;
  readonly logDir: string;
  readonly port: number;
  readonly installed: boolean;
  readonly running: boolean;
  readonly healthy: boolean;
  readonly previousPid: number | null;
  readonly pid: number | null;
  readonly startedAt: string | null;
  readonly contractVersion: string | null;
  readonly lingerEnabled: boolean | null;
  readonly hints: readonly string[];
}

export type ServiceOpErrorKind =
  | "manager_unavailable"
  | "command_failed"
  | "not_installed"
  | "not_ready"
  | "exited"
  | "still_starting";

export interface ServiceOpError {
  readonly ok: false;
  readonly errorKind: ServiceOpErrorKind;
  readonly command: string;
  readonly detail: string;
  readonly logDir?: string;
}

export type ServiceOpResult<T> =
  | { readonly ok: true; readonly data: T }
  | ServiceOpError;

export interface ServiceOpContext {
  readonly spec: ServiceDefinitionSpec;
  readonly homeDir: string;
  readonly baseUrl: string;
  readonly port: number;
  readonly logDir: string;
  readonly explicitPortOverride: boolean;
  readonly timeoutMs: number;
  readonly adapter: ServicePlatformAdapter;
  readonly translator?: CliTranslator;
}

export function formatManagerCommandError(
  command: string,
  res: CommandExecResult,
  missingBinaryMessage: string,
): ServiceOpError {
  const stderr = res.stderr.trim();
  const stdout = res.stdout.trim();
  if (res.spawnErrorCode === "ENOENT") {
    return {
      ok: false,
      errorKind: "manager_unavailable",
      command,
      detail: stderr.length > 0 ? stderr : missingBinaryMessage,
    };
  }
  const detail = res.timedOut
    ? "command timed out"
    : stderr.length > 0
      ? stderr
      : stdout.length > 0
        ? stdout
        : `exit code ${String(res.exitCode)}`;
  return {
    ok: false,
    errorKind: "command_failed",
    command,
    detail,
  };
}

export function buildNotReadyError(
  command: string,
  reason: string,
  logDir?: string,
  failureKind: ServiceNotReadyKind = "other",
): ServiceOpError {
  const errorKind: ServiceOpErrorKind =
    failureKind === "exited" || failureKind === "still_starting"
      ? failureKind
      : "not_ready";
  return {
    ok: false,
    errorKind,
    command,
    detail: reason,
    ...(logDir !== undefined ? { logDir } : {}),
  };
}

export function evaluateServiceHealthOwnership(params: {
  readonly running: boolean;
  readonly servicePid: number | null;
  readonly health: HealthProbeResult;
}): { readonly healthy: boolean; readonly portConflictPid: number | null } {
  const matches =
    params.running &&
    params.servicePid !== null &&
    params.health.ok &&
    !params.health.shuttingDown &&
    params.health.pid !== null &&
    params.health.pid === params.servicePid;
  const portConflictPid =
    !matches && params.health.reachable && params.health.pid !== null && params.health.pid !== params.servicePid
      ? params.health.pid
      : null;
  return { healthy: matches, portConflictPid };
}

export async function settleInstalledTailscaleHost(params: {
  readonly baseUrl: string;
  readonly adapter: ServicePlatformAdapter;
  readonly initialHealth: HealthProbeResult;
  readonly deadlineMs: number;
}): Promise<HealthProbeResult> {
  let current = params.initialHealth;
  if (current.tailscaleHost?.status !== "pending") {
    return current;
  }
  const remainingMs = Math.max(0, params.deadlineMs - params.adapter.nowMs());
  const settleDeadline =
    params.adapter.nowMs() + Math.min(MAX_TAILSCALE_SETTLE_MS, remainingMs);
  while (
    current.tailscaleHost?.status === "pending" &&
    params.adapter.nowMs() < settleDeadline
  ) {
    await params.adapter.sleep(TAILSCALE_SETTLE_POLL_MS);
    const next = await probeServerHealth(params.baseUrl, params.adapter.fetchImpl);
    if (next.ok && !next.shuttingDown && next.pid === current.pid) {
      current = next;
    } else {
      break;
    }
  }
  return current;
}

const TAILSCALE_REASON_HINT_KEYS: Readonly<Record<string, (typeof CLI_DETAIL_I18N_KEYS)[keyof typeof CLI_DETAIL_I18N_KEYS]>> = {
  not_installed: CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_NOT_INSTALLED,
  not_running: CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_NOT_RUNNING,
  invalid_json: CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_INVALID_JSON,
  missing_dns_name: CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_MISSING_DNS_NAME,
};

function formatServiceTailscaleHostHint(
  tailscaleHost: HealthTailscaleHostSnapshot | undefined,
  translator: CliTranslator = defaultCliTranslator,
): string | null {
  if (tailscaleHost === undefined || tailscaleHost.status === "ready") {
    return null;
  }
  const key =
    tailscaleHost.status === "unavailable" && tailscaleHost.reason !== undefined
      ? (TAILSCALE_REASON_HINT_KEYS[tailscaleHost.reason] ?? CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_UNAVAILABLE)
      : CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_UNAVAILABLE;
  return translator(key);
}

export function appendInstallTailscaleHint(
  baseHints: readonly string[],
  tailscaleHost: HealthTailscaleHostSnapshot | undefined,
  translator?: CliTranslator,
): readonly string[] {
  const hint = formatServiceTailscaleHostHint(tailscaleHost, translator);
  return hint !== null ? [...baseHints, hint] : baseHints;
}

async function probeProcessAlive(
  adapter: ServicePlatformAdapter,
  pid: number,
): Promise<boolean | null> {
  if (adapter.isProcessAlive !== undefined) return adapter.isProcessAlive(pid);
  if (usesRealServicePlatformIo(adapter)) return defaultIsProcessAlive(pid);
  return null;
}

export async function pollUntil(params: {
  readonly adapter: ServicePlatformAdapter;
  readonly deadlineMs: number;
  readonly intervalMs?: number;
  readonly check: () => Promise<boolean>;
}): Promise<boolean> {
  const intervalMs = params.intervalMs ?? 100;
  for (;;) {
    if (await params.check()) return true;
    if (params.adapter.nowMs() >= params.deadlineMs) return false;
    await params.adapter.sleep(intervalMs);
  }
}

export function buildStopTimeoutError(command: string, detail: string): ServiceOpError {
  return { ok: false, errorKind: "command_failed", command, detail };
}

export function buildPidExitTimeoutError(command: string, pid: number, timeoutMs: number): ServiceOpError {
  return buildStopTimeoutError(command, `previous process pid ${String(pid)} did not exit within ${String(timeoutMs)}ms`);
}

export async function waitUntilProcessExited(params: {
  readonly adapter: ServicePlatformAdapter;
  readonly pid: number;
  readonly deadlineMs: number;
}): Promise<boolean> {
  return pollUntil({
    adapter: params.adapter,
    deadlineMs: params.deadlineMs,
    check: async () => (await probeProcessAlive(params.adapter, params.pid)) !== true,
  });
}

export function buildMutationOutput(params: {
  readonly action: Exclude<ServiceAction, "status">;
  readonly ctx: ServiceOpContext;
  readonly manager: ServiceManagerKind;
  readonly domain: string | null;
  readonly envFile?: string | null;
  readonly port?: number;
  readonly logDir?: string;
  readonly installed: boolean;
  readonly previousPid: number | null;
  readonly health: HealthProbeResult | null;
  readonly lingerEnabled: boolean | null;
  readonly hints: readonly string[];
}): ServiceMutationOutput {
  const healthy = params.health !== null && params.health.ok && !params.health.shuttingDown;
  return {
    action: params.action,
    platform: params.ctx.spec.platform,
    manager: params.manager,
    serviceName: params.ctx.spec.identity.serviceName,
    serviceFile: params.ctx.spec.paths.serviceFile,
    envFile: params.envFile !== undefined ? params.envFile : params.ctx.spec.paths.envFile,
    domain: params.domain,
    logDir: params.logDir ?? params.ctx.logDir,
    port: params.port ?? params.ctx.port,
    installed: params.installed,
    running: healthy,
    healthy,
    previousPid: params.previousPid,
    pid: params.health?.pid ?? null,
    startedAt: params.health?.startedAt ?? null,
    contractVersion: params.health?.contractVersion ?? null,
    lingerEnabled: params.lingerEnabled,
    hints: params.hints,
  };
}
