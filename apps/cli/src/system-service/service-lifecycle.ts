import {
  waitForServiceReady,
  type HealthTailscaleHostSnapshot,
  type ManagerRuntimeSnapshot,
  type ServicePlatformAdapter,
} from "./service-platform.ts";
import {
  buildMutationOutput,
  buildNotReadyError,
  settleInstalledTailscaleHost,
  type ServiceManagerKind,
  type ServiceMutationOutput,
  type ServiceOpContext,
  type ServiceOpError,
  type ServiceOpResult,
} from "./service-types.ts";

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
  return {
    ok: false,
    errorKind: "command_failed",
    command,
    detail,
  };
}

export function buildPidExitTimeoutError(
  command: string,
  pid: number,
  timeoutMs: number,
): ServiceOpError {
  return buildStopTimeoutError(
    command,
    `previous process pid ${String(pid)} did not exit within ${String(timeoutMs)}ms`,
  );
}

export async function finalizeServiceStart(params: {
  readonly action: "install" | "restart";
  readonly ctx: ServiceOpContext;
  readonly manager: ServiceManagerKind;
  readonly command: string;
  readonly domain: string | null;
  readonly envFile?: string | null;
  readonly baseUrl: string;
  readonly port: number;
  readonly logDir: string;
  readonly previousPid: number | null;
  readonly deadlineMs: number;
  readonly readManagerState: () => Promise<ManagerRuntimeSnapshot>;
  readonly buildPostStart: (tailscaleHost: HealthTailscaleHostSnapshot | undefined) => Promise<{
    readonly lingerEnabled: boolean | null;
    readonly hints: readonly string[];
  }>;
}): Promise<ServiceOpResult<ServiceMutationOutput>> {
  const { action, ctx, manager, command, domain, envFile, baseUrl, port, logDir, previousPid, deadlineMs } = params;
  const ready = await waitForServiceReady({
    baseUrl, adapter: ctx.adapter, timeoutMs: ctx.timeoutMs, previousPid,
    readManagerState: params.readManagerState,
  });
  if (!ready.ready) {
    const fallbackVerb = action === "install" ? "become ready" : "recover";
    return buildNotReadyError(
      command,
      ready.reason ?? `health check did not ${fallbackVerb} within ${String(ctx.timeoutMs)}ms`,
      logDir,
      ready.failureKind,
    );
  }
  const settledHealth = await settleInstalledTailscaleHost({
    baseUrl, adapter: ctx.adapter, initialHealth: ready.health, deadlineMs,
  });
  const post = await params.buildPostStart(settledHealth.tailscaleHost);
  return {
    ok: true,
    data: buildMutationOutput({
      action, ctx, manager, domain, port, logDir, installed: true,
      ...(envFile !== undefined ? { envFile } : {}),
      previousPid, health: settledHealth,
      lingerEnabled: post.lingerEnabled,
      hints: post.hints,
    }),
  };
}
