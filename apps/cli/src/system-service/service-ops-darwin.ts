import { inspectInstalledServiceRuntime } from "./service-installed.ts";
import {
  parseLaunchctlPrintOutput,
  type ParsedLaunchctlPrint,
} from "./service-parsers.ts";
import { assertServiceOpAllowed, withIsolatedRunServiceEnv } from "../shared/owner-copy-guard.ts";
import {
  probeServerHealth,
  usesRealServicePlatformIo,
  type CommandExecResult,
  type ManagerRuntimeSnapshot,
} from "./service-platform.ts";
import {
  buildPidExitTimeoutError,
  buildStopTimeoutError,
  finalizeServiceStart,
  pollUntil,
} from "./service-lifecycle.ts";
import { renderLaunchdPlist } from "./service-spec.ts";
import {
  SERVICE_STOP_SETTLE_MS,
  appendInstallTailscaleHint,
  buildMutationOutput,
  evaluateServiceHealthOwnership,
  formatManagerCommandError,
  waitUntilProcessExited,
  type ServiceMutationOutput,
  type ServiceOpContext,
  type ServiceOpError,
  type ServiceOpResult,
  type ServiceStatusOutput,
} from "./service-types.ts";

const LAUNCHCTL_TIMEOUT_MS = 10_000;

interface ResolvedLaunchdDomain {
  readonly domain: string;
  readonly fallbackToUserDomain: boolean;
}

async function resolveLaunchdDomain(
  ctx: ServiceOpContext,
): Promise<{ readonly ok: true; readonly resolved: ResolvedLaunchdDomain } | ServiceOpError> {
  const uid = ctx.adapter.getUid();
  if (uid === null) {
    return {
      ok: false,
      errorKind: "manager_unavailable",
      command: "launchctl",
      detail: "unable to determine numeric account uid",
    };
  }
  const desktopDomain = "gui/uid".replace("uid", String(uid));
  const guiProbe = await ctx.adapter.runCommand("launchctl", ["print", desktopDomain], LAUNCHCTL_TIMEOUT_MS);
  if (guiProbe.spawnErrorCode === "ENOENT") {
    return formatManagerCommandError(`launchctl print ${desktopDomain}`, guiProbe, "launchctl not found");
  }
  if (guiProbe.exitCode === 0) {
    return { ok: true, resolved: { domain: desktopDomain, fallbackToUserDomain: false } };
  }
  const userDomain = `user/${String(uid)}`;
  const userProbe = await ctx.adapter.runCommand("launchctl", ["print", userDomain], LAUNCHCTL_TIMEOUT_MS);
  if (userProbe.exitCode === 0) {
    return { ok: true, resolved: { domain: userDomain, fallbackToUserDomain: true } };
  }
  return formatManagerCommandError(`launchctl print ${desktopDomain}`, guiProbe, "launchctl not found");
}

function isNotLoadedLaunchctlPrint(res: CommandExecResult): boolean {
  const combined = `${res.stderr}\n${res.stdout}`.toLowerCase();
  return (
    combined.includes("could not find service") ||
    combined.includes("could not find domain") ||
    combined.includes("no such process") ||
    combined.includes("not found")
  );
}

async function queryDarwinJobState(
  ctx: ServiceOpContext,
  target: string,
): Promise<{
  readonly loaded: boolean;
  readonly parsed: ParsedLaunchctlPrint;
  readonly snapshot: ManagerRuntimeSnapshot;
}> {
  const printed = await ctx.adapter.runCommand("launchctl", ["print", target], LAUNCHCTL_TIMEOUT_MS);
  const loaded = printed.exitCode === 0 && !printed.timedOut && printed.spawnErrorCode === null;
  const queryFailed =
    printed.timedOut ||
    printed.spawnErrorCode !== null ||
    (!loaded && !isNotLoadedLaunchctlPrint(printed));
  const parsed: ParsedLaunchctlPrint = loaded
    ? parseLaunchctlPrintOutput(printed.stdout)
    : { state: queryFailed ? "unknown" : "not-loaded", pid: null, lastExitCode: null };
  const running = loaded && (parsed.state === "running" || parsed.pid !== null);
  return {
    loaded,
    parsed,
    snapshot: {
      running,
      pid: running ? parsed.pid : null,
      state: parsed.state,
      lastExitCode: parsed.lastExitCode,
      ...(queryFailed ? { queryFailed: true } : {}),
    },
  };
}

function buildDarwinHints(
  fallbackToUserDomain: boolean,
  portConflictPid: number | null = null,
  extraHint?: string,
): readonly string[] {
  const hints: string[] = [];
  if (fallbackToUserDomain) hints.push("launchd-user-domain-fallback");
  if (portConflictPid !== null) hints.push(`port-occupied-by-other-process:${String(portConflictPid)}`);
  if (extraHint !== undefined) hints.push(extraHint);
  return hints;
}

async function waitUntilUnloaded(ctx: ServiceOpContext, target: string, deadlineMs: number): Promise<boolean> {
  return pollUntil({
    adapter: ctx.adapter,
    deadlineMs,
    check: async () => (await ctx.adapter.runCommand("launchctl", ["print", target], LAUNCHCTL_TIMEOUT_MS)).exitCode !== 0,
  });
}

async function bootoutIfLoaded(
  ctx: ServiceOpContext,
  target: string,
): Promise<{ readonly ok: true; readonly previousPid: number | null } | ServiceOpError> {
  const state = await queryDarwinJobState(ctx, target);
  if (!state.loaded) return { ok: true, previousPid: null };
  const cmd = `launchctl bootout ${target}`;
  const bootout = await ctx.adapter.runCommand("launchctl", ["bootout", target], LAUNCHCTL_TIMEOUT_MS);
  if (bootout.exitCode !== 0) return formatManagerCommandError(cmd, bootout, "launchctl not found");
  const deadlineMs = ctx.adapter.nowMs() + SERVICE_STOP_SETTLE_MS;
  if (!(await waitUntilUnloaded(ctx, target, deadlineMs))) {
    return buildStopTimeoutError(cmd, `service did not finish unloading within ${String(SERVICE_STOP_SETTLE_MS)}ms`);
  }
  const previousPid = state.snapshot.pid;
  if (previousPid !== null && !(await waitUntilProcessExited({ adapter: ctx.adapter, pid: previousPid, deadlineMs }))) {
    return buildPidExitTimeoutError(cmd, previousPid, SERVICE_STOP_SETTLE_MS);
  }
  return { ok: true, previousPid };
}

function finalizeDarwinStart(params: {
  readonly action: "install" | "restart";
  readonly ctx: ServiceOpContext;
  readonly domain: string;
  readonly fallbackToUserDomain: boolean;
  readonly target: string;
  readonly baseUrl: string;
  readonly port: number;
  readonly logDir: string;
  readonly previousPid: number | null;
}): Promise<ServiceOpResult<ServiceMutationOutput>> {
  const { ctx, domain, fallbackToUserDomain, target } = params;
  return finalizeServiceStart({
    action: params.action, ctx, manager: "launchd",
    command: `launchctl bootstrap ${domain} ${ctx.spec.paths.serviceFile}`,
    domain, baseUrl: params.baseUrl, port: params.port, logDir: params.logDir,
    previousPid: params.previousPid, deadlineMs: ctx.adapter.nowMs() + ctx.timeoutMs,
    readManagerState: async () => (await queryDarwinJobState(ctx, target)).snapshot,
    buildPostStart: (tailscaleHost) => Promise.resolve({
      lingerEnabled: null,
      hints: appendInstallTailscaleHint(buildDarwinHints(fallbackToUserDomain), tailscaleHost, ctx.translator),
    }),
  });
}

export async function installDarwinService(
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceMutationOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter), { checkPort: true });
  const domainRes = await resolveLaunchdDomain(ctx);
  if (!domainRes.ok) return domainRes;
  const { domain, fallbackToUserDomain } = domainRes.resolved;
  const target = `${domain}/${ctx.spec.identity.darwinLabel}`;

  const unloaded = await bootoutIfLoaded(ctx, target);
  if (!unloaded.ok) return unloaded;

  await ctx.adapter.writeFileAtomic(
    ctx.spec.paths.serviceFile,
    renderLaunchdPlist(
      { ...ctx.spec, environment: withIsolatedRunServiceEnv(ctx.spec.environment) },
      fallbackToUserDomain ? { limitLoadToSessionType: "Background" } : undefined,
    ),
    0o600,
  );
  const bootstrap = await ctx.adapter.runCommand("launchctl", ["bootstrap", domain, ctx.spec.paths.serviceFile], LAUNCHCTL_TIMEOUT_MS);
  if (bootstrap.exitCode !== 0) {
    return formatManagerCommandError(`launchctl bootstrap ${domain} ${ctx.spec.paths.serviceFile}`, bootstrap, "launchctl not found");
  }
  return finalizeDarwinStart({
    action: "install", ctx, domain, fallbackToUserDomain, target,
    baseUrl: ctx.baseUrl, port: ctx.port, logDir: ctx.logDir,
    previousPid: unloaded.previousPid,
  });
}

async function bootoutInstalledDarwinService(ctx: ServiceOpContext): Promise<
  | {
      readonly ok: true;
      readonly domain: string;
      readonly fallbackToUserDomain: boolean;
      readonly runtime: Awaited<ReturnType<typeof inspectInstalledServiceRuntime>>;
      readonly previousPid: number | null;
    }
  | ServiceOpError
> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const domainRes = await resolveLaunchdDomain(ctx);
  if (!domainRes.ok) return domainRes;
  const { domain, fallbackToUserDomain } = domainRes.resolved;
  const runtime = await inspectInstalledServiceRuntime(ctx);
  const unloaded = await bootoutIfLoaded(ctx, `${domain}/${ctx.spec.identity.darwinLabel}`);
  if (!unloaded.ok) return unloaded;
  return { ok: true, domain, fallbackToUserDomain, runtime, previousPid: unloaded.previousPid };
}

export async function stopDarwinService(
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceMutationOutput>> {
  const stopped = await bootoutInstalledDarwinService(ctx);
  if (!stopped.ok) return stopped;
  const extraHint = stopped.previousPid === null
    ? (stopped.runtime.installed ? "already-stopped" : "not-installed")
    : undefined;
  return {
    ok: true,
    data: buildMutationOutput({
      action: "stop", ctx, manager: "launchd", domain: stopped.domain,
      port: stopped.runtime.port, logDir: stopped.runtime.logDir, installed: stopped.runtime.installed,
      previousPid: stopped.previousPid, health: null, lingerEnabled: null,
      hints: buildDarwinHints(stopped.fallbackToUserDomain, null, extraHint),
    }),
  };
}

export async function uninstallDarwinService(
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceMutationOutput>> {
  const stopped = await bootoutInstalledDarwinService(ctx);
  if (!stopped.ok) return stopped;
  await ctx.adapter.removeFileIfExists(ctx.spec.paths.serviceFile);
  return {
    ok: true,
    data: buildMutationOutput({
      action: "uninstall", ctx, manager: "launchd", domain: stopped.domain,
      port: stopped.runtime.port, logDir: stopped.runtime.logDir, installed: false,
      previousPid: stopped.previousPid, health: null, lingerEnabled: null,
      hints: buildDarwinHints(stopped.fallbackToUserDomain),
    }),
  };
}

export async function statusDarwinService(
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceStatusOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const domainRes = await resolveLaunchdDomain(ctx);
  if (!domainRes.ok) return domainRes;
  const { domain, fallbackToUserDomain } = domainRes.resolved;
  const runtime = await inspectInstalledServiceRuntime(ctx);
  const target = `${domain}/${ctx.spec.identity.darwinLabel}`;
  const [jobState, health] = await Promise.all([
    queryDarwinJobState(ctx, target),
    probeServerHealth(runtime.baseUrl, ctx.adapter.fetchImpl),
  ]);
  const servicePid = jobState.snapshot.pid;
  const ownership = evaluateServiceHealthOwnership({ running: jobState.snapshot.running, servicePid, health });
  return {
    ok: true,
    data: {
      platform: "darwin", manager: "launchd", serviceName: ctx.spec.identity.serviceName,
      serviceFile: ctx.spec.paths.serviceFile, envFile: null, domain,
      logDir: runtime.logDir, port: runtime.port, installed: runtime.installed,
      enabled: runtime.installed && jobState.loaded, running: jobState.snapshot.running,
      healthy: ownership.healthy, managerState: jobState.snapshot.state, pid: servicePid,
      startedAt: ownership.healthy ? health.startedAt : null, contractVersion: ownership.healthy ? health.contractVersion : null,
      lingerEnabled: null, hints: buildDarwinHints(fallbackToUserDomain, ownership.portConflictPid),
    },
  };
}

export async function restartDarwinService(
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceMutationOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const runtime = await inspectInstalledServiceRuntime(ctx);
  if (!runtime.installed) {
    return { ok: false, errorKind: "not_installed", command: "orca service restart", detail: `service plist not found at ${ctx.spec.paths.serviceFile}` };
  }
  const domainRes = await resolveLaunchdDomain(ctx);
  if (!domainRes.ok) return domainRes;
  const { domain, fallbackToUserDomain } = domainRes.resolved;
  const target = `${domain}/${ctx.spec.identity.darwinLabel}`;
  const unloaded = await bootoutIfLoaded(ctx, target);
  if (!unloaded.ok) return unloaded;

  const cmdDesc = `launchctl bootstrap ${domain} ${ctx.spec.paths.serviceFile}`;
  const bootstrap = await ctx.adapter.runCommand("launchctl", ["bootstrap", domain, ctx.spec.paths.serviceFile], LAUNCHCTL_TIMEOUT_MS);
  if (bootstrap.exitCode !== 0) {
    return formatManagerCommandError(cmdDesc, bootstrap, "launchctl not found");
  }
  return finalizeDarwinStart({
    action: "restart", ctx, domain, fallbackToUserDomain, target,
    baseUrl: runtime.baseUrl, port: runtime.port, logDir: runtime.logDir,
    previousPid: unloaded.previousPid,
  });
}
