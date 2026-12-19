import { finalizeServiceStart, inspectInstalledServiceRuntime } from "./service-installed.ts";
import {
  parseLingerOutput,
  parseSystemctlShowOutput,
  type ParsedSystemdShow,
} from "./service-parsers.ts";
import { assertServiceOpAllowed, withIsolatedRunServiceEnv } from "../shared/owner-copy-guard.ts";
import {
  probeServerHealth,
  usesRealServicePlatformIo,
  type CommandExecResult,
  type ManagerRuntimeSnapshot,
} from "./service-platform.ts";
import { renderSystemdEnvFile, renderSystemdUnit } from "./service-spec.ts";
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

const SYSTEMCTL_TIMEOUT_MS = 10_000;
const SYSTEMCTL_STOP_TIMEOUT_MS = 18_000;
const LOGINCTL_TIMEOUT_MS = 2_000;

async function runSystemctl(
  ctx: ServiceOpContext,
  args: readonly string[],
  timeoutMs = SYSTEMCTL_TIMEOUT_MS,
): Promise<CommandExecResult> {
  return ctx.adapter.runCommand("systemctl", ["--user", ...args], timeoutMs);
}

async function queryLinuxUnitState(ctx: ServiceOpContext): Promise<{
  readonly showResult: CommandExecResult;
  readonly parsed: ParsedSystemdShow;
  readonly snapshot: ManagerRuntimeSnapshot;
}> {
  const unit = ctx.spec.identity.systemdUnit;
  const showResult = await runSystemctl(ctx, [
    "show",
    unit,
    "--property=LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecMainStatus",
  ]);
  const queryFailed =
    showResult.exitCode !== 0 || showResult.timedOut || showResult.spawnErrorCode !== null;
  const parsed: ParsedSystemdShow = !queryFailed
    ? parseSystemctlShowOutput(showResult.stdout)
    : {
        loadState: "not-found",
        activeState: "inactive",
        subState: "dead",
        unitFileState: "disabled",
        mainPid: null,
        execMainStatus: null,
      };
  const running = !queryFailed && parsed.activeState === "active";
  return {
    showResult,
    parsed,
    snapshot: {
      running,
      pid: running ? parsed.mainPid : null,
      state: queryFailed ? "unknown" : `${parsed.activeState}/${parsed.subState}`,
      activeState: parsed.activeState,
      subState: parsed.subState,
      execMainStatus: parsed.execMainStatus,
      ...(queryFailed ? { queryFailed: true } : {}),
    },
  };
}

async function checkLinuxLinger(ctx: ServiceOpContext): Promise<boolean | null> {
  const uid = ctx.adapter.getUid();
  const args =
    uid !== null
      ? ["show-user", String(uid), "-p", "Linger"]
      : ["show-user", "-p", "Linger"];
  const res = await ctx.adapter.runCommand("loginctl", args, LOGINCTL_TIMEOUT_MS);
  if (res.exitCode !== 0 || res.timedOut || res.spawnErrorCode !== null) {
    return null;
  }
  return parseLingerOutput(res.stdout);
}

function buildLinuxHints(
  lingerEnabled: boolean | null,
  portConflictPid: number | null = null,
): readonly string[] {
  const hints: string[] = [];
  if (lingerEnabled === false) hints.push("loginctl enable-linger");
  if (portConflictPid !== null) hints.push(`port-occupied-by-other-process:${String(portConflictPid)}`);
  return hints;
}

function isBenignSystemctlDisableError(res: CommandExecResult): boolean {
  const combined = `${res.stderr}\n${res.stdout}`.toLowerCase();
  return (
    combined.includes("not loaded") ||
    combined.includes("does not exist") ||
    combined.includes("no such file") ||
    combined.includes("not found")
  );
}

async function writeLinuxUnitFiles(ctx: ServiceOpContext): Promise<void> {
  if (ctx.spec.paths.envFile !== null) {
    await ctx.adapter.writeFileAtomic(
      ctx.spec.paths.envFile,
      renderSystemdEnvFile(withIsolatedRunServiceEnv(ctx.spec.environment)),
      0o600,
    );
  }
  await ctx.adapter.writeFileAtomic(
    ctx.spec.paths.serviceFile,
    renderSystemdUnit(ctx.spec),
    0o644,
  );
}

function isLinuxActiveOrTransitioning(parsed: ParsedSystemdShow): boolean {
  const s = parsed.activeState;
  return s === "active" || s === "activating" || s === "reloading" || s === "deactivating";
}

function getLinuxKnownPid(parsed: ParsedSystemdShow): number | null {
  return parsed.mainPid !== null && parsed.mainPid > 0 ? parsed.mainPid : null;
}

async function waitUntilLinuxStopped(
  ctx: ServiceOpContext,
  deadlineMs: number,
): Promise<{ readonly ok: true } | ServiceOpError> {
  const unit = ctx.spec.identity.systemdUnit;
  const observed: { enoent: CommandExecResult | null; lastState: string; lastPid: number | null } = {
    enoent: null, lastState: "unknown", lastPid: null,
  };
  const settled = await pollUntil({
    adapter: ctx.adapter,
    deadlineMs,
    check: async () => {
      const state = await queryLinuxUnitState(ctx);
      if (state.showResult.spawnErrorCode === "ENOENT") {
        observed.enoent = state.showResult;
        return true;
      }
      observed.lastState = state.snapshot.state;
      observed.lastPid = state.parsed.mainPid;
      return state.snapshot.queryFailed !== true && !isLinuxActiveOrTransitioning(state.parsed) && getLinuxKnownPid(state.parsed) === null;
    },
  });
  if (observed.enoent !== null) {
    return formatManagerCommandError(`systemctl --user show ${unit}`, observed.enoent, "systemctl not found");
  }
  return settled
    ? { ok: true }
    : buildStopTimeoutError(`systemctl --user stop ${unit}`, `service did not finish stopping within ${String(SERVICE_STOP_SETTLE_MS)}ms (state=${observed.lastState}, pid=${String(observed.lastPid)})`);
}

function finalizeLinuxStart(params: {
  readonly action: "install" | "restart";
  readonly ctx: ServiceOpContext;
  readonly unit: string;
  readonly startVerb: "start" | "restart";
  readonly envFile: string | null;
  readonly baseUrl: string;
  readonly port: number;
  readonly logDir: string;
  readonly previousPid: number | null;
}): Promise<ServiceOpResult<ServiceMutationOutput>> {
  const { ctx, unit, startVerb } = params;
  return finalizeServiceStart({
    action: params.action, ctx, manager: "systemd-user",
    command: `systemctl --user ${startVerb} ${unit}`,
    domain: null, envFile: params.envFile, baseUrl: params.baseUrl, port: params.port, logDir: params.logDir,
    previousPid: params.previousPid, deadlineMs: ctx.adapter.nowMs() + ctx.timeoutMs,
    readManagerState: async () => (await queryLinuxUnitState(ctx)).snapshot,
    buildPostStart: async (tailscaleHost) => {
      const lingerEnabled = await checkLinuxLinger(ctx);
      return { lingerEnabled, hints: appendInstallTailscaleHint(buildLinuxHints(lingerEnabled), tailscaleHost, ctx.translator) };
    },
  });
}

export async function installLinuxService(
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceMutationOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter), { checkPort: true });
  const unit = ctx.spec.identity.systemdUnit;
  const beforeState = await queryLinuxUnitState(ctx);
  if (beforeState.showResult.spawnErrorCode === "ENOENT") {
    return formatManagerCommandError(`systemctl --user show ${unit}`, beforeState.showResult, "systemctl not found");
  }
  const previousPid = beforeState.snapshot.running ? beforeState.snapshot.pid : null;

  await writeLinuxUnitFiles(ctx);
  const reload = await runSystemctl(ctx, ["daemon-reload"]);
  if (reload.exitCode !== 0) return formatManagerCommandError("systemctl --user daemon-reload", reload, "systemctl not found");
  const enable = await runSystemctl(ctx, ["enable", unit]);
  if (enable.exitCode !== 0) return formatManagerCommandError(`systemctl --user enable ${unit}`, enable, "systemctl not found");
  await runSystemctl(ctx, ["reset-failed", unit]);
  const startVerb = beforeState.snapshot.running ? "restart" : "start";
  const started = await runSystemctl(ctx, [startVerb, unit]);
  if (started.exitCode !== 0) return formatManagerCommandError(`systemctl --user ${startVerb} ${unit}`, started, "systemctl not found");
  return finalizeLinuxStart({ action: "install", ctx, unit, startVerb, envFile: ctx.spec.paths.envFile, baseUrl: ctx.baseUrl, port: ctx.port, logDir: ctx.logDir, previousPid });
}

export async function stopLinuxService(ctx: ServiceOpContext): Promise<ServiceOpResult<ServiceMutationOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const unit = ctx.spec.identity.systemdUnit;
  const runtime = await inspectInstalledServiceRuntime(ctx);
  const beforeState = await queryLinuxUnitState(ctx);
  if (beforeState.showResult.spawnErrorCode === "ENOENT" || beforeState.snapshot.queryFailed === true) {
    return formatManagerCommandError(`systemctl --user show ${unit}`, beforeState.showResult, "systemctl not found");
  }
  const previousPid = getLinuxKnownPid(beforeState.parsed);
  const common = { action: "stop" as const, ctx, manager: "systemd-user" as const, domain: null, envFile: runtime.recordedEnvFile, port: runtime.port, logDir: runtime.logDir, installed: runtime.installed, health: null, lingerEnabled: null };
  if (!isLinuxActiveOrTransitioning(beforeState.parsed) && previousPid === null) {
    return { ok: true, data: buildMutationOutput({ ...common, previousPid: null, hints: [runtime.installed ? "already-stopped" : "not-installed"] }) };
  }
  const stopRes = await runSystemctl(ctx, ["stop", unit], SYSTEMCTL_STOP_TIMEOUT_MS);
  if (stopRes.exitCode !== 0 && !isBenignSystemctlDisableError(stopRes)) {
    return formatManagerCommandError(`systemctl --user stop ${unit}`, stopRes, "systemctl not found");
  }
  const deadlineMs = ctx.adapter.nowMs() + SERVICE_STOP_SETTLE_MS;
  const settled = await waitUntilLinuxStopped(ctx, deadlineMs);
  if (!settled.ok) return settled;
  if (previousPid !== null && !(await waitUntilProcessExited({ adapter: ctx.adapter, pid: previousPid, deadlineMs }))) {
    return buildPidExitTimeoutError(`systemctl --user stop ${unit}`, previousPid, SERVICE_STOP_SETTLE_MS);
  }
  return { ok: true, data: buildMutationOutput({ ...common, previousPid, hints: [] }) };
}

export async function uninstallLinuxService(ctx: ServiceOpContext): Promise<ServiceOpResult<ServiceMutationOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const unit = ctx.spec.identity.systemdUnit;
  const runtime = await inspectInstalledServiceRuntime(ctx);
  const beforeState = await queryLinuxUnitState(ctx);
  const previousPid = beforeState.snapshot.running ? beforeState.snapshot.pid : null;
  const disable = await runSystemctl(ctx, ["disable", "--now", unit]);
  if (disable.exitCode !== 0 && !isBenignSystemctlDisableError(disable)) {
    return formatManagerCommandError(`systemctl --user disable --now ${unit}`, disable, "systemctl not found");
  }
  await ctx.adapter.removeFileIfExists(ctx.spec.paths.serviceFile);
  if (runtime.recordedEnvFile !== null) await ctx.adapter.removeFileIfExists(runtime.recordedEnvFile);
  if (ctx.spec.paths.envFile !== null && ctx.spec.paths.envFile !== runtime.recordedEnvFile) await ctx.adapter.removeFileIfExists(ctx.spec.paths.envFile);
  const reload = await runSystemctl(ctx, ["daemon-reload"]);
  if (reload.exitCode !== 0) return formatManagerCommandError("systemctl --user daemon-reload", reload, "systemctl not found");
  await runSystemctl(ctx, ["reset-failed", unit]);
  return { ok: true, data: buildMutationOutput({ action: "uninstall", ctx, manager: "systemd-user", domain: null, envFile: runtime.recordedEnvFile, port: runtime.port, logDir: runtime.logDir, installed: false, previousPid, health: null, lingerEnabled: null, hints: [] }) };
}

export async function statusLinuxService(ctx: ServiceOpContext): Promise<ServiceOpResult<ServiceStatusOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const runtime = await inspectInstalledServiceRuntime(ctx);
  const stateRes = await queryLinuxUnitState(ctx);
  if (stateRes.showResult.spawnErrorCode === "ENOENT") {
    return formatManagerCommandError(`systemctl --user show ${ctx.spec.identity.systemdUnit}`, stateRes.showResult, "systemctl not found");
  }
  const [health, lingerEnabled] = await Promise.all([probeServerHealth(runtime.baseUrl, ctx.adapter.fetchImpl), checkLinuxLinger(ctx)]);
  const servicePid = stateRes.snapshot.pid;
  const ownership = evaluateServiceHealthOwnership({ running: stateRes.snapshot.running, servicePid, health });
  return {
    ok: true,
    data: {
      platform: "linux", manager: "systemd-user", serviceName: ctx.spec.identity.serviceName,
      serviceFile: ctx.spec.paths.serviceFile, envFile: runtime.recordedEnvFile, domain: null,
      logDir: runtime.logDir, port: runtime.port, installed: runtime.installed,
      enabled: stateRes.parsed.unitFileState === "enabled", running: stateRes.snapshot.running,
      healthy: ownership.healthy, managerState: stateRes.snapshot.state, pid: servicePid,
      startedAt: ownership.healthy ? health.startedAt : null, contractVersion: ownership.healthy ? health.contractVersion : null,
      lingerEnabled, hints: buildLinuxHints(lingerEnabled, ownership.portConflictPid),
    },
  };
}

export async function restartLinuxService(
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceMutationOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const runtime = await inspectInstalledServiceRuntime(ctx);
  if (!runtime.installed) {
    return { ok: false, errorKind: "not_installed", command: "orca service restart", detail: `service unit not found at ${ctx.spec.paths.serviceFile}` };
  }
  const unit = ctx.spec.identity.systemdUnit;
  const beforeState = await queryLinuxUnitState(ctx);
  const previousPid = beforeState.snapshot.running ? beforeState.snapshot.pid : null;
  const reload = await runSystemctl(ctx, ["daemon-reload"]);
  if (reload.exitCode !== 0) {
    return formatManagerCommandError("systemctl --user daemon-reload", reload, "systemctl not found");
  }
  await runSystemctl(ctx, ["reset-failed", unit]);
  const restarted = await runSystemctl(ctx, ["restart", unit]);
  if (restarted.exitCode !== 0) {
    return formatManagerCommandError(`systemctl --user restart ${unit}`, restarted, "systemctl not found");
  }
  return finalizeLinuxStart({
    action: "restart", ctx, unit, startVerb: "restart", envFile: runtime.recordedEnvFile,
    baseUrl: runtime.baseUrl, port: runtime.port, logDir: runtime.logDir, previousPid,
  });
}
