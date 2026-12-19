import { inspectInstalledServiceRuntime } from "./service-installed.ts";
import {
  parseLaunchctlPrintOutput,
  type ParsedLaunchctlPrint,
} from "./service-parsers.ts";
import { assertServiceOpAllowed, withIsolatedRunServiceEnv } from "../shared/owner-copy-guard.ts";
import {
  probeServerHealth,
  usesRealServicePlatformIo,
  waitForServiceReady,
  type CommandExecResult,
  type ManagerRuntimeSnapshot,
} from "./service-platform.ts";
import { renderLaunchdPlist } from "./service-spec.ts";
import {
  appendInstallTailscaleHint,
  buildMutationOutput,
  buildNotReadyError,
  evaluateServiceHealthOwnership,
  formatManagerCommandError,
  settleInstalledTailscaleHost,
  type ServiceMutationOutput,
  type ServiceOpContext,
  type ServiceOpError,
  type ServiceOpResult,
  type ServiceStatusOutput,
} from "./service-types.ts";

const LAUNCHCTL_TIMEOUT_MS = 10_000;
const BOOTOUT_SETTLE_MS = 16_000;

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
): readonly string[] {
  const hints: string[] = [];
  if (fallbackToUserDomain) hints.push("launchd-user-domain-fallback");
  if (portConflictPid !== null) hints.push(`port-occupied-by-other-process:${String(portConflictPid)}`);
  return hints;
}

async function waitUntilUnloaded(ctx: ServiceOpContext, target: string): Promise<boolean> {
  const deadline = ctx.adapter.nowMs() + BOOTOUT_SETTLE_MS;
  for (;;) {
    const check = await ctx.adapter.runCommand("launchctl", ["print", target], LAUNCHCTL_TIMEOUT_MS);
    if (check.exitCode !== 0) return true;
    if (ctx.adapter.nowMs() >= deadline) return false;
    await ctx.adapter.sleep(100);
  }
}

async function bootoutIfLoaded(
  ctx: ServiceOpContext,
  target: string,
): Promise<{ readonly ok: true; readonly previousPid: number | null } | ServiceOpError> {
  const state = await queryDarwinJobState(ctx, target);
  if (!state.loaded) return { ok: true, previousPid: null };
  const bootout = await ctx.adapter.runCommand("launchctl", ["bootout", target], LAUNCHCTL_TIMEOUT_MS);
  if (bootout.exitCode !== 0) {
    return formatManagerCommandError(`launchctl bootout ${target}`, bootout, "launchctl not found");
  }
  const unloaded = await waitUntilUnloaded(ctx, target);
  if (!unloaded) {
    return {
      ok: false,
      errorKind: "command_failed",
      command: `launchctl bootout ${target}`,
      detail: `service did not finish unloading within ${String(BOOTOUT_SETTLE_MS)}ms`,
    };
  }
  return { ok: true, previousPid: state.snapshot.pid };
}

async function finalizeDarwinInstall(params: {
  readonly ctx: ServiceOpContext;
  readonly domain: string;
  readonly fallbackToUserDomain: boolean;
  readonly target: string;
  readonly previousPid: number | null;
  readonly installDeadline: number;
}): Promise<ServiceOpResult<ServiceMutationOutput>> {
  const { ctx, domain, fallbackToUserDomain, target, previousPid, installDeadline } = params;
  const ready = await waitForServiceReady({
    baseUrl: ctx.baseUrl, adapter: ctx.adapter, timeoutMs: ctx.timeoutMs, previousPid,
    readManagerState: async () => (await queryDarwinJobState(ctx, target)).snapshot,
  });
  if (!ready.ready) {
    return buildNotReadyError(
      `launchctl bootstrap ${domain} ${ctx.spec.paths.serviceFile}`,
      ready.reason ?? `health check did not become ready within ${String(ctx.timeoutMs)}ms`,
      ctx.logDir,
      ready.failureKind,
    );
  }
  const settledHealth = await settleInstalledTailscaleHost({
    baseUrl: ctx.baseUrl, adapter: ctx.adapter, initialHealth: ready.health, deadlineMs: installDeadline,
  });
  return {
    ok: true,
    data: buildMutationOutput({
      action: "install", ctx, manager: "launchd", domain, installed: true,
      previousPid, health: settledHealth, lingerEnabled: null,
      hints: appendInstallTailscaleHint(buildDarwinHints(fallbackToUserDomain), settledHealth.tailscaleHost, ctx.translator),
    }),
  };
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
    renderLaunchdPlist({ ...ctx.spec, environment: withIsolatedRunServiceEnv(ctx.spec.environment) }),
    0o600,
  );
  const bootstrap = await ctx.adapter.runCommand("launchctl", ["bootstrap", domain, ctx.spec.paths.serviceFile], LAUNCHCTL_TIMEOUT_MS);
  if (bootstrap.exitCode !== 0) {
    return formatManagerCommandError(`launchctl bootstrap ${domain} ${ctx.spec.paths.serviceFile}`, bootstrap, "launchctl not found");
  }
  return finalizeDarwinInstall({
    ctx, domain, fallbackToUserDomain, target,
    previousPid: unloaded.previousPid, installDeadline: ctx.adapter.nowMs() + ctx.timeoutMs,
  });
}

export async function uninstallDarwinService(
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceMutationOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const domainRes = await resolveLaunchdDomain(ctx);
  if (!domainRes.ok) return domainRes;
  const { domain, fallbackToUserDomain } = domainRes.resolved;
  const runtime = await inspectInstalledServiceRuntime(ctx);
  const target = `${domain}/${ctx.spec.identity.darwinLabel}`;
  const unloaded = await bootoutIfLoaded(ctx, target);
  if (!unloaded.ok) return unloaded;
  await ctx.adapter.removeFileIfExists(ctx.spec.paths.serviceFile);
  return {
    ok: true,
    data: buildMutationOutput({
      action: "uninstall", ctx, manager: "launchd", domain,
      port: runtime.port, logDir: runtime.logDir, installed: false,
      previousPid: unloaded.previousPid, health: null, lingerEnabled: null,
      hints: buildDarwinHints(fallbackToUserDomain),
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
      platform: "darwin",
      manager: "launchd",
      serviceName: ctx.spec.identity.serviceName,
      serviceFile: ctx.spec.paths.serviceFile,
      envFile: null,
      domain,
      logDir: runtime.logDir,
      port: runtime.port,
      installed: runtime.installed,
      enabled: runtime.installed && jobState.loaded,
      running: jobState.snapshot.running,
      healthy: ownership.healthy,
      managerState: jobState.snapshot.state,
      pid: servicePid,
      startedAt: ownership.healthy ? health.startedAt : null,
      contractVersion: ownership.healthy ? health.contractVersion : null,
      lingerEnabled: null,
      hints: buildDarwinHints(fallbackToUserDomain, ownership.portConflictPid),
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
  const ready = await waitForServiceReady({
    baseUrl: runtime.baseUrl, adapter: ctx.adapter, timeoutMs: ctx.timeoutMs, previousPid: unloaded.previousPid,
    readManagerState: async () => (await queryDarwinJobState(ctx, target)).snapshot,
  });
  if (!ready.ready) {
    return buildNotReadyError(
      cmdDesc,
      ready.reason ?? `health check did not recover within ${String(ctx.timeoutMs)}ms`,
      runtime.logDir,
      ready.failureKind,
    );
  }
  return {
    ok: true,
    data: buildMutationOutput({
      action: "restart", ctx, manager: "launchd", domain,
      port: runtime.port, logDir: runtime.logDir, installed: true,
      previousPid: unloaded.previousPid, health: ready.health, lingerEnabled: null,
      hints: buildDarwinHints(fallbackToUserDomain),
    }),
  };
}
