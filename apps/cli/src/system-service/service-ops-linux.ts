import { inspectInstalledServiceRuntime } from "./service-installed.ts";
import {
  parseLingerOutput,
  parseSystemctlShowOutput,
  type ParsedSystemdShow,
} from "./service-parsers.ts";
import { assertServiceOpAllowed, withIsolatedRunServiceEnv } from "../shared/owner-copy-guard.ts";
import {
  probeServerHealth,
  usesRealServicePlatformIo,
  waitForServiceReady,
  type CommandExecResult,
  type ManagerRuntimeSnapshot,
} from "./service-platform.ts";
import { renderSystemdEnvFile, renderSystemdUnit } from "./service-spec.ts";
import {
  appendInstallTailscaleHint,
  buildMutationOutput,
  buildNotReadyError,
  evaluateServiceHealthOwnership,
  formatManagerCommandError,
  settleInstalledTailscaleHost,
  type ServiceMutationOutput,
  type ServiceOpContext,
  type ServiceOpResult,
  type ServiceStatusOutput,
} from "./service-types.ts";

const SYSTEMCTL_TIMEOUT_MS = 10_000;
const LOGINCTL_TIMEOUT_MS = 2_000;

async function runSystemctl(
  ctx: ServiceOpContext,
  args: readonly string[],
): Promise<CommandExecResult> {
  return ctx.adapter.runCommand("systemctl", ["--user", ...args], SYSTEMCTL_TIMEOUT_MS);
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

async function finalizeLinuxInstall(params: {
  readonly ctx: ServiceOpContext;
  readonly unit: string;
  readonly startVerb: "start" | "restart";
  readonly previousPid: number | null;
  readonly installDeadline: number;
}): Promise<ServiceOpResult<ServiceMutationOutput>> {
  const { ctx, unit, startVerb, previousPid, installDeadline } = params;
  const ready = await waitForServiceReady({
    baseUrl: ctx.baseUrl, adapter: ctx.adapter, timeoutMs: ctx.timeoutMs, previousPid,
    readManagerState: async () => (await queryLinuxUnitState(ctx)).snapshot,
  });
  if (!ready.ready) {
    return buildNotReadyError(
      `systemctl --user ${startVerb} ${unit}`,
      ready.reason ?? `health check did not become ready within ${String(ctx.timeoutMs)}ms`,
      ctx.logDir,
      ready.failureKind,
    );
  }
  const [settledHealth, lingerEnabled] = await Promise.all([
    settleInstalledTailscaleHost({
      baseUrl: ctx.baseUrl, adapter: ctx.adapter, initialHealth: ready.health, deadlineMs: installDeadline,
    }),
    checkLinuxLinger(ctx),
  ]);
  return {
    ok: true,
    data: buildMutationOutput({
      action: "install", ctx, manager: "systemd-user", domain: null, installed: true,
      previousPid, health: settledHealth, lingerEnabled,
      hints: appendInstallTailscaleHint(buildLinuxHints(lingerEnabled), settledHealth.tailscaleHost, ctx.translator),
    }),
  };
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
  if (reload.exitCode !== 0) {
    return formatManagerCommandError("systemctl --user daemon-reload", reload, "systemctl not found");
  }
  const enable = await runSystemctl(ctx, ["enable", unit]);
  if (enable.exitCode !== 0) {
    return formatManagerCommandError(`systemctl --user enable ${unit}`, enable, "systemctl not found");
  }
  await runSystemctl(ctx, ["reset-failed", unit]);

  const startVerb = beforeState.snapshot.running ? "restart" : "start";
  const started = await runSystemctl(ctx, [startVerb, unit]);
  if (started.exitCode !== 0) {
    return formatManagerCommandError(`systemctl --user ${startVerb} ${unit}`, started, "systemctl not found");
  }
  return finalizeLinuxInstall({
    ctx, unit, startVerb, previousPid, installDeadline: ctx.adapter.nowMs() + ctx.timeoutMs,
  });
}

export async function uninstallLinuxService(
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceMutationOutput>> {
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
  if (ctx.spec.paths.envFile !== null && ctx.spec.paths.envFile !== runtime.recordedEnvFile) {
    await ctx.adapter.removeFileIfExists(ctx.spec.paths.envFile);
  }
  const reload = await runSystemctl(ctx, ["daemon-reload"]);
  if (reload.exitCode !== 0) {
    return formatManagerCommandError("systemctl --user daemon-reload", reload, "systemctl not found");
  }
  await runSystemctl(ctx, ["reset-failed", unit]);
  return {
    ok: true,
    data: buildMutationOutput({
      action: "uninstall", ctx, manager: "systemd-user", domain: null,
      envFile: runtime.recordedEnvFile, port: runtime.port, logDir: runtime.logDir,
      installed: false, previousPid, health: null, lingerEnabled: null, hints: [],
    }),
  };
}

export async function statusLinuxService(
  ctx: ServiceOpContext,
): Promise<ServiceOpResult<ServiceStatusOutput>> {
  assertServiceOpAllowed(ctx, usesRealServicePlatformIo(ctx.adapter));
  const runtime = await inspectInstalledServiceRuntime(ctx);
  const stateRes = await queryLinuxUnitState(ctx);
  if (stateRes.showResult.spawnErrorCode === "ENOENT") {
    return formatManagerCommandError(`systemctl --user show ${ctx.spec.identity.systemdUnit}`, stateRes.showResult, "systemctl not found");
  }
  const [health, lingerEnabled] = await Promise.all([
    probeServerHealth(runtime.baseUrl, ctx.adapter.fetchImpl),
    checkLinuxLinger(ctx),
  ]);
  const servicePid = stateRes.snapshot.pid;
  const ownership = evaluateServiceHealthOwnership({ running: stateRes.snapshot.running, servicePid, health });
  return {
    ok: true,
    data: {
      platform: "linux",
      manager: "systemd-user",
      serviceName: ctx.spec.identity.serviceName,
      serviceFile: ctx.spec.paths.serviceFile,
      envFile: runtime.recordedEnvFile,
      domain: null,
      logDir: runtime.logDir,
      port: runtime.port,
      installed: runtime.installed,
      enabled: stateRes.parsed.unitFileState === "enabled",
      running: stateRes.snapshot.running,
      healthy: ownership.healthy,
      managerState: stateRes.snapshot.state,
      pid: servicePid,
      startedAt: ownership.healthy ? health.startedAt : null,
      contractVersion: ownership.healthy ? health.contractVersion : null,
      lingerEnabled,
      hints: buildLinuxHints(lingerEnabled, ownership.portConflictPid),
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
  const ready = await waitForServiceReady({
    baseUrl: runtime.baseUrl, adapter: ctx.adapter, timeoutMs: ctx.timeoutMs, previousPid,
    readManagerState: async () => (await queryLinuxUnitState(ctx)).snapshot,
  });
  if (!ready.ready) {
    return buildNotReadyError(
      `systemctl --user restart ${unit}`,
      ready.reason ?? `health check did not recover within ${String(ctx.timeoutMs)}ms`,
      runtime.logDir,
      ready.failureKind,
    );
  }
  const lingerEnabled = await checkLinuxLinger(ctx);
  return {
    ok: true,
    data: buildMutationOutput({
      action: "restart", ctx, manager: "systemd-user", domain: null,
      envFile: runtime.recordedEnvFile, port: runtime.port, logDir: runtime.logDir,
      installed: true, previousPid, health: ready.health, lingerEnabled, hints: buildLinuxHints(lingerEnabled),
    }),
  };
}
