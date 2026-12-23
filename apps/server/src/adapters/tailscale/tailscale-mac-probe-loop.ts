import type { TailscaleHostStatus } from "@orca-board/contract";
import {
  READY_HOST_STATUS, readPairingBoardUrl, runProbeRound, type ProbeLoop, type ProbeRoundContext,
} from "./tailscale-host-state.ts";
import { createMacProbeSchedule, type MacProbeSchedule } from "./tailscale-mac-probe-schedule.ts";
import { readTailscaleAddresses, type NetworkInterfacesReader } from "./tailscale-network-addresses.ts";

interface MacProbeLoopOptions {
  readonly readNetworkInterfaces: NetworkInterfacesReader;
  readonly isInstalled: () => boolean;
}

/** 看网卡最多隔这么久（`refreshSeconds` 更短就用更短的）：隔得久了，中间断了又连上会看不见。 */
const MAX_LOOK_INTERVAL_MS = 5_000;

type UnavailableHostStatus = Extract<TailscaleHostStatus, { readonly status: "unavailable" }>;

interface NetworkWatch {
  /** 看一眼网卡，把看到的报给 `MacProbeSchedule`。 */
  look(): void;
  /** 网卡上没有 Tailscale 地址时对外报的状态；有地址，或者还没看过网卡时是 null。 */
  noAddressStatus(): UnavailableHostStatus | null;
}

function createNetworkWatch(
  schedule: MacProbeSchedule,
  logger: ProbeRoundContext["logger"],
  options: MacProbeLoopOptions,
): NetworkWatch {
  let noAddressStatus: UnavailableHostStatus | null = null;
  let failing = false;
  return {
    look(): void {
      const result = readTailscaleAddresses(options.readNetworkInterfaces);
      if (!result.ok) {
        // 一直读不到只记一次日志。
        if (!failing) logger.warn("tailscale_network_interfaces_error", { errorCode: result.errorCode });
        failing = true;
        schedule.noteLookFailed();
        return;
      }
      failing = false;
      schedule.noteAddresses(result.addressKey, Date.now());
      if (schedule.hasAddress()) {
        noAddressStatus = null;
        return;
      }
      const reason = options.isInstalled() ? "not_running" : "not_installed";
      if (noAddressStatus?.reason !== reason) logger.warn("tailscale_host_unavailable", { reason });
      noAddressStatus = { status: "unavailable", reason };
    },
    noAddressStatus: () => noAddressStatus,
  };
}

/** 有地址、还没查过，但手上有存下来的机器名：照常能用，报 ready。 */
function describeWithAddress(state: ProbeRoundContext["state"], hasAddress: boolean): TailscaleHostStatus {
  const usingCachedName = hasAddress && state.currentHostStatus.status === "pending" && state.currentDnsName !== null;
  return usingCachedName ? READY_HOST_STATUS : state.currentHostStatus;
}

/**
 * macOS 的循环：平时只看网卡，到了 `MacProbeSchedule` 说该查的时候才调命令行。
 * 网卡上没有地址只说明眼下不通，所以只改对外怎么报，认出的机器名、存的那份和上次的结果都不动。
 */
export function createMacProbeLoop(context: ProbeRoundContext, options: MacProbeLoopOptions): ProbeLoop {
  const { state, policy, logger } = context;
  const lookIntervalMs = Math.min(policy.refreshMs, MAX_LOOK_INTERVAL_MS);
  const schedule = createMacProbeSchedule({ hasKnownName: state.currentDnsName !== null, lookIntervalMs });
  const network = createNetworkWatch(schedule, logger, options);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> = Promise.resolve();

  /** 最迟隔 `lookIntervalMs` 看一次网卡；该查的时刻更早就在那一刻醒。 */
  const armTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (state.stopped) return;
    const nextRoundAtMs = schedule.nextRoundAtMs();
    const untilRoundMs = nextRoundAtMs === null ? lookIntervalMs : Math.max(0, nextRoundAtMs - Date.now());
    timer = setTimeout(wake, Math.min(lookIntervalMs, untilRoundMs));
    timer.unref();
  };

  const runRound = async (): Promise<void> => {
    schedule.noteRoundStarted();
    const { succeeded } = await runProbeRound(context);
    schedule.noteRoundFinished(succeeded, Date.now());
    armTimer();
  };

  /** 每次都先看一眼网卡再决定，免得地址刚没了还去调。 */
  function wake(): void {
    network.look();
    const nextRoundAtMs = schedule.nextRoundAtMs();
    if (nextRoundAtMs !== null && nextRoundAtMs <= Date.now()) inFlight = runRound();
    armTimer();
  }

  const refreshOnDemand = (): void => {
    if (state.stopped || !schedule.mayRefreshOnDemand(Date.now())) return;
    network.look();
    if (schedule.mayRefreshOnDemand(Date.now())) inFlight = runRound();
    armTimer();
  };

  return {
    start(): Promise<void> {
      wake();
      return inFlight;
    },
    getHostStatus: () => network.noAddressStatus() ?? describeWithAddress(state, schedule.hasAddress()),
    getPairingBoardUrl(backendPort): string | null {
      const url = schedule.hasAddress() ? readPairingBoardUrl(state, backendPort) : null;
      if (url === null) refreshOnDemand();
      return url;
    },
    async stop(): Promise<void> {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      await inFlight;
    },
  };
}
