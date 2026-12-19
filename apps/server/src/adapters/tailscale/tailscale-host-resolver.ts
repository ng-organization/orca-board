import {
  TAILSCALE_TIMEOUT_MS,
  parseTailscaleRunningStatus,
  resolveTailscalePairingBoardUrl,
  type TailscaleHostStatus,
  type TailscaleReadOnlyArgs,
  type TailscaleServeStatus,
  type TailscaleStatus,
} from "@orca-board/contract";
import { DEFAULT_TAILSCALE_BIN } from "@orca-board/host-runtime";
import type { ServerLogger } from "../logger.ts";
import { deleteTailscaleHostCache, loadInitialCachedDnsName, writeTailscaleHostCache } from "./tailscale-host-cache.ts";
import {
  buildExecErrorReport,
  buildFailureReport,
  createSubprocessStatusProbeRunner,
  formatProbeErrorDetail,
  probeServeStatus,
  type FailureReport,
  type TailscaleStatusProbeRunner,
} from "./tailscale-host-probe.ts";

const EMPTY_ALLOWED_HOSTS: ReadonlySet<string> = new Set();
const STATUS_JSON_ARGS: TailscaleReadOnlyArgs = ["status", "--json"];
const DEFAULT_INITIAL_SETTLE_GRACE_MS = 2_000;
const DEFAULT_TRANSIENT_FAILURE_MAX_COUNT = 5;
const DEFAULT_TRANSIENT_FAILURE_MAX_MS = 120_000;
const DEFAULT_TRANSIENT_RETRY_BASE_MS = 3_000;
const MAX_BACKOFF_EXPONENT = 16;
const PENDING_HOST_STATUS: TailscaleHostStatus = { status: "pending" };
const READY_HOST_STATUS: TailscaleHostStatus = { status: "ready" };

export interface TailscaleHostResolverOptions {
  readonly bin?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly refreshSeconds: number;
  readonly timeoutMs?: number;
  readonly initialSettleGraceMs?: number;
  readonly transientFailureMaxCount?: number;
  readonly transientFailureMaxMs?: number;
  readonly transientRetryBaseMs?: number;
  readonly cacheFilePath?: string;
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

interface KeepalivePolicy {
  readonly maxCount: number;
  readonly maxMs: number;
  readonly retryBaseMs: number;
  readonly refreshMs: number;
  readonly cacheFilePath: string | undefined;
}

interface ResolverState {
  currentStatus: TailscaleStatus | null;
  currentDnsName: string | null;
  currentServeStatus: TailscaleServeStatus | null;
  currentHostStatus: TailscaleHostStatus;
  activeHosts: ReadonlySet<string>;
  lastFailureKey: string | null;
  consecutiveTransientFailures: number;
  lastSuccessAtMs: number | null;
  cacheConfirmedFromProbe: boolean;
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

function computeBackoffDelayMs(consecutiveFailures: number, policy: KeepalivePolicy): number {
  const exponent = Math.min(Math.max(0, consecutiveFailures - 1), MAX_BACKOFF_EXPONENT);
  return Math.min(policy.refreshMs, policy.retryBaseMs * 2 ** exponent);
}

function clearResolvedHost(state: ResolverState, nextStatus: TailscaleHostStatus): void {
  state.currentStatus = null;
  state.currentDnsName = null;
  state.currentServeStatus = null;
  state.currentHostStatus = nextStatus;
  state.activeHosts = EMPTY_ALLOWED_HOSTS;
  state.consecutiveTransientFailures = 0;
  state.lastSuccessAtMs = null;
}

function recordProbeFailure(
  state: ResolverState,
  failure: FailureReport,
  policy: KeepalivePolicy,
  logger: Pick<ServerLogger, "info" | "warn">,
): number {
  if (failure.transient && state.currentDnsName !== null) {
    const nextCount = state.consecutiveTransientFailures + 1;
    const elapsedMs = state.lastSuccessAtMs === null ? 0 : Date.now() - state.lastSuccessAtMs;
    const exceededGrace = nextCount >= policy.maxCount && elapsedMs > policy.maxMs;
    state.lastFailureKey = failure.key;
    if (!exceededGrace) {
      state.consecutiveTransientFailures = nextCount;
      logger.warn("tailscale_host_unavailable", { ...failure.fields, keepalive: true, consecutiveFailures: nextCount });
      return computeBackoffDelayMs(nextCount, policy);
    }
    clearResolvedHost(state, failure.hostStatus);
    logger.warn("tailscale_host_unavailable", failure.fields);
    return policy.refreshMs;
  }
  const shouldWarn =
    state.currentDnsName !== null || state.lastFailureKey !== failure.key || state.currentHostStatus.status === "pending";
  if (!failure.transient && policy.cacheFilePath !== undefined) {
    deleteTailscaleHostCache(policy.cacheFilePath, logger);
    state.cacheConfirmedFromProbe = false;
  }
  clearResolvedHost(state, failure.hostStatus);
  state.lastFailureKey = failure.key;
  if (shouldWarn) logger.warn("tailscale_host_unavailable", failure.fields);
  return policy.refreshMs;
}

function applyRunningHostStatus(
  state: ResolverState,
  status: TailscaleStatus,
  dnsName: string,
  policy: KeepalivePolicy,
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
  state.consecutiveTransientFailures = 0;
  state.lastSuccessAtMs = Date.now();
  if (policy.cacheFilePath !== undefined && (changed || !state.cacheConfirmedFromProbe)) {
    writeTailscaleHostCache(policy.cacheFilePath, dnsName, logger);
  }
  state.cacheConfirmedFromProbe = true;
  if (changed) logger.info("tailscale_host_updated", { active: true, replacedPrevious });
}

async function runSingleProbe(
  state: ResolverState,
  runProbe: TailscaleStatusProbeRunner,
  signal: AbortSignal,
  policy: KeepalivePolicy,
  logger: Pick<ServerLogger, "info" | "warn">,
): Promise<number> {
  const outcome = await runProbe({ args: STATUS_JSON_ARGS, signal });
  if (isProbeCancelled(state, signal)) return policy.refreshMs;
  if (!outcome.ok && outcome.kind === "exec_error") {
    return recordProbeFailure(state, buildExecErrorReport(outcome.detail, state.currentDnsName), policy, logger);
  }
  const parsed = parseTailscaleRunningStatus(outcome);
  if (!parsed.ok || parsed.dnsName === null) {
    return recordProbeFailure(state, buildFailureReport(parsed, state.currentDnsName), policy, logger);
  }
  applyRunningHostStatus(state, parsed.status, parsed.dnsName, policy, logger);
  const serveResult = await probeServeStatus(runProbe, signal, parsed.dnsName);
  if (isProbeCancelled(state, signal)) return policy.refreshMs;
  state.currentServeStatus = serveResult.ok ? serveResult.serveStatus : null;
  return policy.refreshMs;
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
  readonly policy: KeepalivePolicy;
  readonly logger: Pick<ServerLogger, "info" | "warn">;
}): Promise<void> {
  const { state, runProbe, policy, logger } = params;
  if (isResolverStopped(state)) return;
  const ac = new AbortController();
  state.inFlightAbort = ac;
  let nextDelayMs = policy.refreshMs;
  try {
    nextDelayMs = await runSingleProbe(state, runProbe, ac.signal, policy, logger);
  } catch (err: unknown) {
    if (!isProbeCancelled(state, ac.signal)) {
      nextDelayMs = recordProbeFailure(state, buildExecErrorReport(formatProbeErrorDetail(err), state.currentDnsName), policy, logger);
    }
  } finally {
    if (state.inFlightAbort === ac) state.inFlightAbort = null;
    if (!isResolverStopped(state)) {
      const nextTimer = setTimeout(() => { state.inFlightPromise = executeProbeCycle(params); }, nextDelayMs);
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
  const policy: KeepalivePolicy = {
    maxCount: Math.max(1, options.transientFailureMaxCount ?? DEFAULT_TRANSIENT_FAILURE_MAX_COUNT),
    maxMs: Math.max(0, options.transientFailureMaxMs ?? DEFAULT_TRANSIENT_FAILURE_MAX_MS),
    retryBaseMs: Math.max(100, options.transientRetryBaseMs ?? DEFAULT_TRANSIENT_RETRY_BASE_MS),
    refreshMs,
    cacheFilePath: options.cacheFilePath,
  };
  const runProbe = options.runStatusProbe ?? createSubprocessStatusProbeRunner(bin, timeoutMs, options.env);
  const cachedDnsName = loadInitialCachedDnsName(policy.cacheFilePath, options.logger);
  const state: ResolverState = {
    currentStatus: null,
    currentDnsName: cachedDnsName,
    currentServeStatus: null,
    currentHostStatus: PENDING_HOST_STATUS,
    activeHosts: cachedDnsName !== null ? new Set([cachedDnsName]) : EMPTY_ALLOWED_HOSTS,
    lastFailureKey: null,
    consecutiveTransientFailures: 0,
    lastSuccessAtMs: cachedDnsName !== null ? Date.now() : null,
    cacheConfirmedFromProbe: false,
    started: false,
    stopped: false,
    timer: null,
    inFlightAbort: null,
    inFlightPromise: null,
  };
  const cycleParams = { state, runProbe, policy, logger: options.logger };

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
