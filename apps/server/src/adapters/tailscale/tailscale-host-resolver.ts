import { networkInterfaces } from "node:os";
import { TAILSCALE_TIMEOUT_MS, type TailscaleHostStatus } from "@orca-board/contract";
import { DEFAULT_TAILSCALE_BIN } from "@orca-board/host-runtime";
import type { ServerLogger } from "../logger.ts";
import { loadInitialCachedDnsName } from "./tailscale-host-cache.ts";
import { createSubprocessStatusProbeRunner, type TailscaleStatusProbeRunner } from "./tailscale-host-probe.ts";
import {
  createResolverState,
  readPairingBoardUrl,
  runProbeRound,
  type KeepalivePolicy,
  type ProbeLoop,
  type ProbeRoundContext,
} from "./tailscale-host-state.ts";
import { createMacProbeLoop } from "./tailscale-mac-probe-loop.ts";
import { isTailscaleInstalled, type NetworkInterfacesReader } from "./tailscale-network-addresses.ts";

const DEFAULT_INITIAL_SETTLE_GRACE_MS = 2_000;
const DEFAULT_TRANSIENT_FAILURE_MAX_COUNT = 5;
const DEFAULT_TRANSIENT_FAILURE_MAX_MS = 120_000;
const DEFAULT_TRANSIENT_RETRY_BASE_MS = 3_000;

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
  /** macOS 有自己的查法（见 tailscale-mac-probe-schedule.ts），其余平台按 `refreshSeconds` 定时查。 */
  readonly platform?: NodeJS.Platform;
  /** 只有 macOS 用。 */
  readonly readNetworkInterfaces?: NetworkInterfacesReader;
}

export interface TailscaleHostResolver {
  start(): Promise<void>;
  getAllowedHosts(): ReadonlySet<string>;
  getHostStatus(): TailscaleHostStatus;
  getPairingBoardUrl(backendPort: number): string | null;
  stop(): Promise<void>;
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

/** 查完一轮隔一段再查下一轮，查命令行没有副作用的平台用。 */
function createIntervalProbeLoop(context: ProbeRoundContext): ProbeLoop {
  const { state } = context;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> = Promise.resolve();
  const runCycle = async (): Promise<void> => {
    const { nextDelayMs } = await runProbeRound(context);
    if (state.stopped) return;
    timer = setTimeout(() => { inFlight = runCycle(); }, nextDelayMs);
    timer.unref();
  };
  return {
    start(): Promise<void> {
      inFlight = runCycle();
      return inFlight;
    },
    getHostStatus: () => state.currentHostStatus,
    getPairingBoardUrl: (backendPort) => readPairingBoardUrl(state, backendPort),
    async stop(): Promise<void> {
      if (timer !== null) clearTimeout(timer);
      await inFlight;
    },
  };
}

export function createTailscaleHostResolver(options: TailscaleHostResolverOptions): TailscaleHostResolver {
  const { env, logger } = options;
  const bin = options.bin ?? DEFAULT_TAILSCALE_BIN;
  const platform = options.platform ?? process.platform;
  const initialGraceMs = options.initialSettleGraceMs ?? DEFAULT_INITIAL_SETTLE_GRACE_MS;
  const policy: KeepalivePolicy = {
    maxCount: Math.max(1, options.transientFailureMaxCount ?? DEFAULT_TRANSIENT_FAILURE_MAX_COUNT),
    maxMs: Math.max(0, options.transientFailureMaxMs ?? DEFAULT_TRANSIENT_FAILURE_MAX_MS),
    retryBaseMs: Math.max(100, options.transientRetryBaseMs ?? DEFAULT_TRANSIENT_RETRY_BASE_MS),
    refreshMs: Math.max(100, Math.round(options.refreshSeconds * 1000)),
    cacheFilePath: options.cacheFilePath,
  };
  const runProbe =
    options.runStatusProbe ??
    createSubprocessStatusProbeRunner({ bin, timeoutMs: options.timeoutMs ?? TAILSCALE_TIMEOUT_MS, env, platform });
  const state = createResolverState(loadInitialCachedDnsName(policy.cacheFilePath, logger));
  const context: ProbeRoundContext = { state, runProbe, policy, logger };
  const loop =
    platform === "darwin"
      ? createMacProbeLoop(context, {
          readNetworkInterfaces: options.readNetworkInterfaces ?? networkInterfaces,
          isInstalled: () => isTailscaleInstalled({ bin, env, platform }),
        })
      : createIntervalProbeLoop(context);
  let started = false;

  return {
    async start(): Promise<void> {
      if (started || state.stopped) return;
      started = true;
      await waitWithGrace(loop.start(), initialGraceMs);
    },
    getAllowedHosts: () => state.activeHosts,
    getHostStatus: () => loop.getHostStatus(),
    getPairingBoardUrl: (backendPort) => loop.getPairingBoardUrl(backendPort),
    async stop(): Promise<void> {
      state.stopped = true;
      state.inFlightAbort?.abort();
      await loop.stop();
    },
  };
}
