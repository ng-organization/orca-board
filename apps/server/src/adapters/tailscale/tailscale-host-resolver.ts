import { execFile } from "node:child_process";
import {
  TAILSCALE_MAX_BUFFER_BYTES, TAILSCALE_TIMEOUT_MS, TailscaleServeStatusSchema,
  classifyTailscaleExecResult, parseTailscaleJson, parseTailscaleRunningStatus,
  redactTailscaleDomains, resolveTailscalePairingBoardUrl,
  type ParsedTailscaleRunningStatus, type TailscaleCommandOutcome,
  type TailscaleHostStatus, type TailscaleHostUnavailableReason,
  type TailscaleReadOnlyArgs, type TailscaleServeStatus, type TailscaleStatus,
} from "@orca-board/contract";
import { DEFAULT_TAILSCALE_BIN, resolveTailscaleCommand } from "@orca-board/host-runtime";
import type { ServerLogger } from "../logger.ts";

const EMPTY_ALLOWED_HOSTS: ReadonlySet<string> = new Set();
const STATUS_JSON_ARGS: TailscaleReadOnlyArgs = ["status", "--json"];
const SERVE_STATUS_JSON_ARGS: TailscaleReadOnlyArgs = ["serve", "status", "--json"];
const DEFAULT_INITIAL_SETTLE_GRACE_MS = 150;
const PENDING_HOST_STATUS: TailscaleHostStatus = { status: "pending" };
const READY_HOST_STATUS: TailscaleHostStatus = { status: "ready" };

type TailscaleStatusProbeRunner = (options: {
  readonly args: TailscaleReadOnlyArgs;
  readonly signal: AbortSignal;
}) => Promise<TailscaleCommandOutcome>;

export interface TailscaleHostResolverOptions {
  readonly bin?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly refreshSeconds: number;
  readonly timeoutMs?: number;
  readonly initialSettleGraceMs?: number;
  readonly logger: Pick<ServerLogger, "info" | "warn">;
  readonly runStatusProbe?: TailscaleStatusProbeRunner;
}

export interface TailscaleHostResolver {
  start(): Promise<void>;
  getAllowedHosts(): ReadonlySet<string>;
  getHostStatus(): TailscaleHostStatus;
  getPairingBoardUrl(backendPort: number): string | null;
  stop(): Promise<void>;
}

interface FailureReport {
  readonly key: string;
  readonly hostStatus: Extract<TailscaleHostStatus, { readonly status: "unavailable" }>;
  readonly fields: Readonly<Record<string, unknown>>;
}

interface ResolverState {
  currentStatus: TailscaleStatus | null;
  currentDnsName: string | null;
  currentServeStatus: TailscaleServeStatus | null;
  currentHostStatus: TailscaleHostStatus;
  activeHosts: ReadonlySet<string>;
  lastFailureKey: string | null;
  hasCompletedFirstProbe: boolean;
  started: boolean;
  stopped: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  inFlightAbort: AbortController | null;
  inFlightPromise: Promise<void> | null;
}

function isResolverStopped(state: ResolverState): boolean {
  return state.stopped;
}

function isProbeCancelled(state: ResolverState, signal: AbortSignal): boolean {
  return state.stopped || signal.aborted;
}

function formatProbeErrorDetail(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "tailscale probe failed";
}

function createSubprocessStatusProbeRunner(
  bin: string,
  timeoutMs: number,
  env?: Readonly<Record<string, string | undefined>>,
): TailscaleStatusProbeRunner {
  return ({ args, signal }) =>
    new Promise<TailscaleCommandOutcome>((resolvePromise) => {
      const resolved = resolveTailscaleCommand({ bin, env });
      try {
        execFile(
          resolved.bin,
          [...args],
          { timeout: timeoutMs, maxBuffer: TAILSCALE_MAX_BUFFER_BYTES, signal, env: resolved.env },
          (err, stdout, stderr) => { resolvePromise(classifyTailscaleExecResult(err, stdout, stderr)); },
        );
      } catch (err: unknown) {
        resolvePromise({ ok: false, kind: "exec_error", detail: formatProbeErrorDetail(err) });
      }
    });
}

function buildUnavailableStatus(
  reason: TailscaleHostUnavailableReason,
  backendState?: string,
): Extract<TailscaleHostStatus, { readonly status: "unavailable" }> {
  return {
    status: "unavailable",
    reason,
    ...(backendState !== undefined ? { backendState } : {}),
  };
}

function buildExecErrorReport(detail: string, knownDnsName: string | null): FailureReport {
  return {
    key: "exec_error",
    hostStatus: buildUnavailableStatus("exec_error"),
    fields: { reason: "exec_error", detail: redactTailscaleDomains(detail, knownDnsName) },
  };
}

function buildFailureReport(parsed: ParsedTailscaleRunningStatus, knownDnsName: string | null): FailureReport {
  if (parsed.ok) {
    return {
      key: "missing_dns_name",
      hostStatus: buildUnavailableStatus("missing_dns_name"),
      fields: { reason: "missing_dns_name" },
    };
  }
  switch (parsed.kind) {
    case "not_installed":
      return { key: "not_installed", hostStatus: buildUnavailableStatus("not_installed"), fields: { reason: "not_installed" } };
    case "not_running":
      return {
        key: `not_running:${parsed.state}`,
        hostStatus: buildUnavailableStatus("not_running", parsed.state),
        fields: { reason: "not_running", backendState: parsed.state },
      };
    case "command_failed":
      return {
        key: "command_failed",
        hostStatus: buildUnavailableStatus("command_failed"),
        fields: { reason: "command_failed", detail: redactTailscaleDomains(parsed.detail, knownDnsName) },
      };
    case "invalid_json":
      return {
        key: "invalid_json",
        hostStatus: buildUnavailableStatus("invalid_json"),
        fields: { reason: "invalid_json", detail: redactTailscaleDomains(parsed.detail, knownDnsName) },
      };
  }
}

function recordProbeFailure(
  state: ResolverState,
  failure: FailureReport,
  logger: Pick<ServerLogger, "info" | "warn">,
): void {
  const shouldWarn =
    !state.hasCompletedFirstProbe || state.currentDnsName !== null || state.lastFailureKey !== failure.key;
  state.currentStatus = null;
  state.currentDnsName = null;
  state.currentServeStatus = null;
  state.currentHostStatus = failure.hostStatus;
  state.activeHosts = EMPTY_ALLOWED_HOSTS;
  state.lastFailureKey = failure.key;
  state.hasCompletedFirstProbe = true;
  if (shouldWarn) logger.warn("tailscale_host_unavailable", failure.fields);
}

function applyRunningHostStatus(
  state: ResolverState,
  status: TailscaleStatus,
  dnsName: string,
  logger: Pick<ServerLogger, "info" | "warn">,
): void {
  const changed = state.currentDnsName !== dnsName;
  const replacedPrevious = state.currentDnsName !== null && changed;
  state.currentStatus = status;
  state.currentDnsName = dnsName;
  if (changed) state.currentServeStatus = null;
  state.currentHostStatus = READY_HOST_STATUS;
  state.activeHosts = new Set([dnsName]);
  state.lastFailureKey = null;
  state.hasCompletedFirstProbe = true;
  if (changed) logger.info("tailscale_host_updated", { active: true, replacedPrevious });
}

type ServeProbeResult =
  | { readonly ok: true; readonly serveStatus: TailscaleServeStatus }
  | { readonly ok: false; readonly reason: string };

async function probeServeStatus(
  runProbe: TailscaleStatusProbeRunner,
  signal: AbortSignal,
  knownDnsName: string,
): Promise<ServeProbeResult> {
  try {
    const outcome = await runProbe({ args: SERVE_STATUS_JSON_ARGS, signal });
    if (!outcome.ok) {
      const reason = outcome.kind === "not_installed" ? "not_installed" : redactTailscaleDomains(outcome.detail, knownDnsName);
      return { ok: false, reason };
    }
    const parsed = parseTailscaleJson(outcome.stdout, TailscaleServeStatusSchema);
    return parsed.ok
      ? { ok: true, serveStatus: parsed.data }
      : { ok: false, reason: redactTailscaleDomains(parsed.detail, knownDnsName) };
  } catch (err: unknown) {
    return { ok: false, reason: redactTailscaleDomains(formatProbeErrorDetail(err), knownDnsName) };
  }
}

async function runSingleProbe(
  state: ResolverState,
  runProbe: TailscaleStatusProbeRunner,
  signal: AbortSignal,
  logger: Pick<ServerLogger, "info" | "warn">,
): Promise<void> {
  const outcome = await runProbe({ args: STATUS_JSON_ARGS, signal });
  if (isProbeCancelled(state, signal)) return;
  if (!outcome.ok && outcome.kind === "exec_error") {
    recordProbeFailure(state, buildExecErrorReport(outcome.detail, state.currentDnsName), logger);
    return;
  }
  const parsed = parseTailscaleRunningStatus(outcome);
  if (!parsed.ok || parsed.dnsName === null) {
    recordProbeFailure(state, buildFailureReport(parsed, state.currentDnsName), logger);
    return;
  }
  applyRunningHostStatus(state, parsed.status, parsed.dnsName, logger);
  const serveResult = await probeServeStatus(runProbe, signal, parsed.dnsName);
  if (isProbeCancelled(state, signal)) return;
  state.currentServeStatus = serveResult.ok ? serveResult.serveStatus : null;
}

function waitWithGrace(promise: Promise<void>, graceMs: number): Promise<void> {
  if (graceMs <= 0) return Promise.resolve();
  return new Promise<void>((resolvePromise) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(graceTimer);
      resolvePromise();
    };
    const graceTimer = setTimeout(finish, graceMs);
    graceTimer.unref();
    promise.then(finish, finish);
  });
}

async function executeProbeCycle(params: {
  readonly state: ResolverState;
  readonly runProbe: TailscaleStatusProbeRunner;
  readonly refreshMs: number;
  readonly logger: Pick<ServerLogger, "info" | "warn">;
}): Promise<void> {
  const { state, runProbe, refreshMs, logger } = params;
  if (isResolverStopped(state)) return;
  const ac = new AbortController();
  state.inFlightAbort = ac;
  try {
    await runSingleProbe(state, runProbe, ac.signal, logger);
  } catch (err: unknown) {
    if (!isProbeCancelled(state, ac.signal)) {
      recordProbeFailure(state, buildExecErrorReport(formatProbeErrorDetail(err), state.currentDnsName), logger);
    }
  } finally {
    if (state.inFlightAbort === ac) state.inFlightAbort = null;
    if (!isResolverStopped(state)) {
      const nextTimer = setTimeout(() => { state.inFlightPromise = executeProbeCycle(params); }, refreshMs);
      nextTimer.unref();
      state.timer = nextTimer;
    }
  }
}

function readPairingBoardUrl(state: ResolverState, backendPort: number): string | null {
  if (state.currentStatus === null || state.currentDnsName === null || state.currentServeStatus === null) {
    return null;
  }
  return resolveTailscalePairingBoardUrl({
    status: state.currentStatus,
    dnsName: state.currentDnsName,
    serveStatus: state.currentServeStatus,
    backendPort,
  });
}

async function stopResolver(state: ResolverState): Promise<void> {
  state.stopped = true;
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (state.inFlightAbort !== null) state.inFlightAbort.abort();
  if (state.inFlightPromise !== null) await state.inFlightPromise;
}

export function createTailscaleHostResolver(options: TailscaleHostResolverOptions): TailscaleHostResolver {
  const bin = options.bin ?? DEFAULT_TAILSCALE_BIN;
  const timeoutMs = options.timeoutMs ?? TAILSCALE_TIMEOUT_MS;
  const refreshMs = Math.max(100, Math.round(options.refreshSeconds * 1000));
  const initialGraceMs = options.initialSettleGraceMs ?? DEFAULT_INITIAL_SETTLE_GRACE_MS;
  const runProbe = options.runStatusProbe ?? createSubprocessStatusProbeRunner(bin, timeoutMs, options.env);
  const state: ResolverState = {
    currentStatus: null, currentDnsName: null, currentServeStatus: null,
    currentHostStatus: PENDING_HOST_STATUS, activeHosts: EMPTY_ALLOWED_HOSTS,
    lastFailureKey: null, hasCompletedFirstProbe: false, started: false, stopped: false,
    timer: null, inFlightAbort: null, inFlightPromise: null,
  };
  const cycleParams = { state, runProbe, refreshMs, logger: options.logger };

  return {
    async start(): Promise<void> {
      if (state.started || state.stopped) return;
      state.started = true;
      const first = executeProbeCycle(cycleParams);
      state.inFlightPromise = first;
      await waitWithGrace(first, initialGraceMs);
    },
    getAllowedHosts: () => state.activeHosts,
    getHostStatus: () => state.currentHostStatus,
    getPairingBoardUrl: (backendPort) => readPairingBoardUrl(state, backendPort),
    stop: () => stopResolver(state),
  };
}
