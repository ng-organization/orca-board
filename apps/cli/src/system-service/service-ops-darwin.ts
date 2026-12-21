import { finalizeServiceStart, inspectInstalledServiceRuntime } from "./service-installed.ts";
import {
  parseLaunchctlPrintOutput,
  parseLaunchdPlistSessionType,
  rewriteLaunchdPlistProcessType,
  type ParsedLaunchctlPrint,
} from "./service-parsers.ts";
import { assertServiceOpAllowed, withIsolatedRunServiceEnv } from "../shared/owner-copy-guard.ts";
import {
  probeServerHealth,
  usesRealServicePlatformIo,
  type CommandExecResult,
  type ManagerRuntimeSnapshot,
} from "./service-platform.ts";
import { renderLaunchdPlist } from "./service-spec.ts";
import {
  SERVICE_STOP_SETTLE_MS,
  appendInstallTailscaleHint,
  buildMutationOutput,
  buildPidExitTimeoutError,
  buildStopTimeoutError,
  evaluateServiceHealthOwnership,
  formatManagerCommandError,
  pollUntil,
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
  preferUserDomain = false,
): Promise<{ readonly ok: true; readonly resolved: ResolvedLaunchdDomain } | ServiceOpError> {
  const uid = ctx.adapter.getUid();
  if (uid === null) return { ok: false, errorKind: "manager_unavailable", command: "launchctl", detail: "unable to determine numeric account uid" };
  const userDomain = `user/${String(uid)}`;
  const desktopDomain = "gui/uid".replace("uid", String(uid));
  const candidates = preferUserDomain ? [userDomain] : [desktopDomain, userDomain];
  let lastProbe: CommandExecResult | null = null;
  for (const domain of candidates) {
    const probe = await ctx.adapter.runCommand("launchctl", ["print", domain], LAUNCHCTL_TIMEOUT_MS);
    if (probe.spawnErrorCode === "ENOENT") return formatManagerCommandError(`launchctl print ${domain}`, probe, "launchctl not found");
    if (probe.exitCode === 0) return { ok: true, resolved: { domain, fallbackToUserDomain: domain === userDomain } };
    lastProbe ??= probe;
  }
  return formatManagerCommandError(`launchctl print ${candidates[0] ?? desktopDomain}`, lastProbe ?? { exitCode: 1, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null }, "launchctl not found");
}

function isNotLoadedLaunchctlPrint(res: CommandExecResult): boolean {
  if (res.exitCode === 113) return true;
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
  readonly printed: CommandExecResult;
  readonly parsed: ParsedLaunchctlPrint;
  readonly snapshot: ManagerRuntimeSnapshot;
}> {
  const printed = await ctx.adapter.runCommand("launchctl", ["print", target], LAUNCHCTL_TIMEOUT_MS);
  const loaded = printed.exitCode === 0 && !printed.timedOut && printed.spawnErrorCode === null;
  const queryFailed = printed.timedOut || printed.spawnErrorCode !== null || (!loaded && !isNotLoadedLaunchctlPrint(printed));
  const parsed: ParsedLaunchctlPrint = loaded ? parseLaunchctlPrintOutput(printed.stdout) : { state: queryFailed ? "unknown" : "not-loaded", pid: null, lastExitCode: null };
  const running = loaded && (parsed.state === "running" || parsed.pid !== null);
  return { loaded, printed, parsed, snapshot: { running, pid: running ? parsed.pid : null, state: parsed.state, lastExitCode: parsed.lastExitCode, ...(queryFailed ? { queryFailed: true } : {}) } };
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
  if (state.snapshot.queryFailed === true) return formatManagerCommandError(`launchctl print ${target}`, state.printed, "launchctl not found");
  if (!state.loaded) return { ok: true, previousPid: null };
  const cmd = `launchctl bootout ${target}`;
  const bootout = await ctx.adapter.runCommand("launchctl", ["bootout", target], LAUNCHCTL_TIMEOUT_MS);
  if (bootout.exitCode !== 0) return formatManagerCommandError(cmd, bootout, "launchctl not found");
  const deadlineMs = ctx.adapter.nowMs() + SERVICE_STOP_SETTLE_MS;
  if (!(await waitUntilUnloaded(ctx, target, deadlineMs))) return buildStopTimeoutError(cmd, `service did not finish unloading within ${String(SERVICE_STOP_SETTLE_MS)}ms`);
  const previousPid = state.snapshot.pid;
  if (previousPid !== null && !(await waitUntilProcessExited({ adapter: ctx.adapter, pid: previousPid, deadlineMs }))) return buildPidExitTimeoutError(cmd, previousPid, SERVICE_STOP_SETTLE_MS);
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

async function bootoutAltDarwinDomain(
  ctx: ServiceOpContext,
  fallbackToUserDomain: boolean,
  label: string,
): Promise<{ readonly ok: true; readonly altDomain: string; readonly previousPid: number | null } | ServiceOpError> {
  const uid = ctx.adapter.getUid();
  if (uid === null) return { ok: true, altDomain: "", previousPid: null };
  const altDomain = fallbackToUserDomain ? "gui/uid".replace("uid", String(uid)) : `user/${String(uid)}`;
  const altProbe = await ctx.adapter.runCommand("launchctl", ["print", altDomain], LAUNCHCTL_TIMEOUT_MS);
  if (altProbe.timedOut || altProbe.spawnErrorCode !== null || (altProbe.exitCode !== 0 && !isNotLoadedLaunchctlPrint(altProbe))) {
    return formatManagerCommandError(`launchctl print ${altDomain}`, altProbe, "launchctl not found");
  }
  if (altProbe.exitCode !== 0) return { ok: true, altDomain, previousPid: null };
  const alt = await bootoutIfLoaded(ctx, `${altDomain}/${label}`);
  return alt.ok ? { ok: true, altDomain, previousPid: alt.previousPid } : alt;
}

async function bootoutInstalledDarwinService(ctx: ServiceOpContext): Promise<
  | {
      readonly ok: true;
      readonly domain: string;
      readonly stoppedDomain: string;
      readonly fallbackToUserDomain: boolean;
      readonly plistText: string | null;
      readonly runtime: Awaited<ReturnType<typeof inspectInstalledServiceRuntime>>;
      readonly previousPid: number | null;
    }
  | ServiceOpError
> {
  const plistText = await ctx.adapter.readFileIfExists(ctx.spec.paths.serviceFile);
  const preferUserDomain = plistText !== null && parseLaunchdPlistSessionType(plistText) === "Background";
  const domainRes = await resolveLaunchdDomain(ctx, preferUserDomain);
  if (!domainRes.ok) return domainRes;
  const { domain, fallbackToUserDomain } = domainRes.resolved;
  const runtime = await inspectInstalledServiceRuntime(ctx);
  const label = ctx.spec.identity.darwinLabel;
  const primary = await bootoutIfLoaded(ctx, `${domain}/${label}`);
  if (!primary.ok) return primary;
  const alt = await bootoutAltDarwinDomain(ctx, fallbackToUserDomain, label);
  if (!alt.ok) return alt;
  const usedAlt = primary.previousPid === null && alt.previousPid !== null;
  return {
    ok: true, domain, stoppedDomain: usedAlt ? alt.altDomain : domain,
    fallbackToUserDomain, plistText, runtime, previousPid: usedAlt ? alt.previousPid : primary.previousPid,
  };
}

export async function stopDarwinService(ctx: ServiceOpContext): Promise<ServiceOpResult<ServiceMutationOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const stopped = await bootoutInstalledDarwinService(ctx);
  if (!stopped.ok) return stopped;
  const extraHint = stopped.previousPid === null ? (stopped.runtime.installed ? "already-stopped" : "not-installed") : undefined;
  return {
    ok: true,
    data: buildMutationOutput({
      action: "stop", ctx, manager: "launchd", domain: stopped.stoppedDomain,
      port: stopped.runtime.port, logDir: stopped.runtime.logDir, installed: stopped.runtime.installed,
      previousPid: stopped.previousPid, health: null, lingerEnabled: null,
      hints: buildDarwinHints(stopped.stoppedDomain.startsWith("user/"), null, extraHint),
    }),
  };
}

export async function uninstallDarwinService(ctx: ServiceOpContext): Promise<ServiceOpResult<ServiceMutationOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const stopped = await bootoutInstalledDarwinService(ctx);
  if (!stopped.ok) return stopped;
  await ctx.adapter.removeFileIfExists(ctx.spec.paths.serviceFile);
  return {
    ok: true,
    data: buildMutationOutput({
      action: "uninstall", ctx, manager: "launchd", domain: stopped.stoppedDomain,
      port: stopped.runtime.port, logDir: stopped.runtime.logDir, installed: false,
      previousPid: stopped.previousPid, health: null, lingerEnabled: null,
      hints: buildDarwinHints(stopped.stoppedDomain.startsWith("user/")),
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
  options?: { readonly preserveExistingPlist?: boolean },
): Promise<ServiceOpResult<ServiceMutationOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const runtimeCheck = await inspectInstalledServiceRuntime(ctx);
  if (!runtimeCheck.installed) {
    return { ok: false, errorKind: "not_installed", command: "orca service restart", detail: `service plist not found at ${ctx.spec.paths.serviceFile}` };
  }
  const stopped = await bootoutInstalledDarwinService(ctx);
  if (!stopped.ok) return stopped;
  if (options?.preserveExistingPlist !== true && stopped.plistText !== null) {
    const rewritten = rewriteLaunchdPlistProcessType(stopped.plistText);
    if (rewritten.changed) {
      await ctx.adapter.writeFileAtomic(ctx.spec.paths.serviceFile, rewritten.content, 0o600);
    }
  }
  const { domain, fallbackToUserDomain, runtime, previousPid } = stopped;
  const cmdDesc = `launchctl bootstrap ${domain} ${ctx.spec.paths.serviceFile}`;
  const bootstrap = await ctx.adapter.runCommand("launchctl", ["bootstrap", domain, ctx.spec.paths.serviceFile], LAUNCHCTL_TIMEOUT_MS);
  if (bootstrap.exitCode !== 0) return formatManagerCommandError(cmdDesc, bootstrap, "launchctl not found");
  return finalizeDarwinStart({ action: "restart", ctx, domain, fallbackToUserDomain, target: `${domain}/${ctx.spec.identity.darwinLabel}`, baseUrl: runtime.baseUrl, port: runtime.port, logDir: runtime.logDir, previousPid });
}
