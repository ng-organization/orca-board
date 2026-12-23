import {
  parseTailscaleRunningStatus,
  resolveTailscalePairingBoardUrl,
  type TailscaleHostStatus,
  type TailscaleReadOnlyArgs,
  type TailscaleServeStatus,
  type TailscaleStatus,
} from "@orca-board/contract";
import type { ServerLogger } from "../logger.ts";
import { deleteTailscaleHostCache, writeTailscaleHostCache } from "./tailscale-host-cache.ts";
import {
  buildExecErrorReport,
  buildFailureReport,
  formatProbeErrorDetail,
  probeServeStatus,
  type FailureReport,
  type TailscaleStatusProbeRunner,
} from "./tailscale-host-probe.ts";

// 查一轮（`status` 加 `serve status`）、把结果记进状态。什么时候查由各平台的循环决定。

const EMPTY_ALLOWED_HOSTS: ReadonlySet<string> = new Set();
const STATUS_JSON_ARGS: TailscaleReadOnlyArgs = ["status", "--json"];
const MAX_BACKOFF_EXPONENT = 16;
const PENDING_HOST_STATUS: TailscaleHostStatus = { status: "pending" };
export const READY_HOST_STATUS: TailscaleHostStatus = { status: "ready" };

export interface KeepalivePolicy {
  readonly maxCount: number;
  readonly maxMs: number;
  readonly retryBaseMs: number;
  readonly refreshMs: number;
  readonly cacheFilePath: string | undefined;
}

export interface ResolverState {
  currentStatus: TailscaleStatus | null;
  currentDnsName: string | null;
  currentServeStatus: TailscaleServeStatus | null;
  currentHostStatus: TailscaleHostStatus;
  activeHosts: ReadonlySet<string>;
  lastFailureKey: string | null;
  consecutiveTransientFailures: number;
  lastSuccessAtMs: number | null;
  cacheConfirmedFromProbe: boolean;
  stopped: boolean;
  inFlightAbort: AbortController | null;
}

export interface ProbeRoundContext {
  readonly state: ResolverState;
  readonly runProbe: TailscaleStatusProbeRunner;
  readonly policy: KeepalivePolicy;
  readonly logger: Pick<ServerLogger, "info" | "warn">;
}

interface ProbeRoundResult {
  /** 认出了机器名，`serve status` 也答上来了。只有 macOS 看这个。 */
  readonly succeeded: boolean;
  /** Linux 隔多久再查；macOS 有自己的规矩，不看这个。 */
  readonly nextDelayMs: number;
}

/** 各平台的循环：什么时候查、对外怎么报。 */
export interface ProbeLoop {
  /** 开始循环；启动时就查的那一轮查完才算完，没有这一轮就马上算完。 */
  start(): Promise<void>;
  getHostStatus(): TailscaleHostStatus;
  getPairingBoardUrl(backendPort: number): string | null;
  /** 清掉计时器，等正在查的那一轮收尾。 */
  stop(): Promise<void>;
}

export function createResolverState(cachedDnsName: string | null): ResolverState {
  return {
    currentStatus: null,
    currentDnsName: cachedDnsName,
    currentServeStatus: null,
    currentHostStatus: PENDING_HOST_STATUS,
    activeHosts: cachedDnsName !== null ? new Set([cachedDnsName]) : EMPTY_ALLOWED_HOSTS,
    lastFailureKey: null,
    consecutiveTransientFailures: 0,
    lastSuccessAtMs: cachedDnsName !== null ? Date.now() : null,
    cacheConfirmedFromProbe: false,
    stopped: false,
    inFlightAbort: null,
  };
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

async function runSingleProbe(context: ProbeRoundContext, signal: AbortSignal): Promise<ProbeRoundResult> {
  const { state, runProbe, policy, logger } = context;
  const cancelled: ProbeRoundResult = { succeeded: false, nextDelayMs: policy.refreshMs };
  const fail = (failure: FailureReport): ProbeRoundResult => ({
    succeeded: false,
    nextDelayMs: recordProbeFailure(state, failure, policy, logger),
  });
  const outcome = await runProbe({ args: STATUS_JSON_ARGS, signal });
  if (isProbeCancelled(state, signal)) return cancelled;
  if (!outcome.ok && outcome.kind === "exec_error") return fail(buildExecErrorReport(outcome.detail, state.currentDnsName));
  const parsed = parseTailscaleRunningStatus(outcome);
  if (!parsed.ok || parsed.dnsName === null) return fail(buildFailureReport(parsed, state.currentDnsName));
  applyRunningHostStatus(state, parsed.status, parsed.dnsName, policy, logger);
  const serveResult = await probeServeStatus(runProbe, signal, parsed.dnsName);
  if (isProbeCancelled(state, signal)) return cancelled;
  state.currentServeStatus = serveResult.ok ? serveResult.serveStatus : null;
  return { succeeded: serveResult.ok, nextDelayMs: policy.refreshMs };
}

export async function runProbeRound(context: ProbeRoundContext): Promise<ProbeRoundResult> {
  const { state, policy, logger } = context;
  const ac = new AbortController();
  state.inFlightAbort = ac;
  try {
    return await runSingleProbe(context, ac.signal);
  } catch (err: unknown) {
    const nextDelayMs = isProbeCancelled(state, ac.signal)
      ? policy.refreshMs
      : recordProbeFailure(state, buildExecErrorReport(formatProbeErrorDetail(err), state.currentDnsName), policy, logger);
    return { succeeded: false, nextDelayMs };
  } finally {
    if (state.inFlightAbort === ac) state.inFlightAbort = null;
  }
}

export function readPairingBoardUrl(state: ResolverState, backendPort: number): string | null {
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
