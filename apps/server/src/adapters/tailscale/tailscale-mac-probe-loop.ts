import type { TailscaleHostStatus } from "@orca-board/contract";
import { extractErrorCode } from "./tailscale-host-cache.ts";
import {
  READY_HOST_STATUS, readPairingBoardUrl, runProbeRound, type ProbeLoop, type ProbeRoundContext,
} from "./tailscale-host-state.ts";
import { createMacProbeSchedule } from "./tailscale-mac-probe-schedule.ts";
import { readTailscaleAddressKey, type NetworkInterfacesReader } from "./tailscale-network-addresses.ts";

interface MacProbeLoopOptions {
  readonly readNetworkInterfaces: NetworkInterfacesReader;
  readonly isInstalled: () => boolean;
}

/** 读网卡失败当成没变化；一直失败只记一次日志。 */
function createAddressKeyReader(readNetworkInterfaces: NetworkInterfacesReader, logger: ProbeRoundContext["logger"]): () => string {
  let lastKey = "";
  let failing = false;
  return () => {
    try {
      lastKey = readTailscaleAddressKey(readNetworkInterfaces);
      failing = false;
    } catch (err: unknown) {
      if (!failing) logger.warn("tailscale_network_interfaces_error", { errorCode: extractErrorCode(err) });
      failing = true;
    }
    return lastKey;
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
  const schedule = createMacProbeSchedule({ hasKnownName: state.currentDnsName !== null, lookIntervalMs: policy.refreshMs });
  const readAddressKey = createAddressKeyReader(options.readNetworkInterfaces, logger);
  /** 网卡上没有 Tailscale 地址时对外报的状态；有地址，或者还没看过网卡时是 null。 */
  let noAddressStatus: Extract<TailscaleHostStatus, { readonly status: "unavailable" }> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> = Promise.resolve();

  const lookAtNetwork = (): void => {
    schedule.noteAddresses(readAddressKey(), Date.now());
    const reason = options.isInstalled() ? "not_running" : "not_installed";
    if (!schedule.hasAddress() && noAddressStatus?.reason !== reason) logger.warn("tailscale_host_unavailable", { reason });
    noAddressStatus = schedule.hasAddress() ? null : { status: "unavailable", reason };
  };

  /** 最迟隔 `refreshMs` 看一次网卡；该查的时刻更早就在那一刻醒。 */
  const armTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (state.stopped) return;
    const nextRoundAtMs = schedule.nextRoundAtMs();
    const untilRoundMs = nextRoundAtMs === null ? policy.refreshMs : Math.max(0, nextRoundAtMs - Date.now());
    timer = setTimeout(wake, Math.min(policy.refreshMs, untilRoundMs));
    timer.unref();
  };

  const runRound = async (): Promise<void> => {
    schedule.noteRoundStarted();
    const { recognized } = await runProbeRound(context);
    schedule.noteRoundFinished(recognized, Date.now());
    armTimer();
  };

  /** 每次都先看一眼网卡再决定，免得地址刚没了还去调。 */
  function wake(): void {
    lookAtNetwork();
    const nextRoundAtMs = schedule.nextRoundAtMs();
    if (nextRoundAtMs !== null && nextRoundAtMs <= Date.now()) inFlight = runRound();
    armTimer();
  }

  const refreshOnDemand = (): void => {
    if (state.stopped || !schedule.mayRefreshOnDemand(Date.now())) return;
    lookAtNetwork();
    if (schedule.mayRefreshOnDemand(Date.now())) inFlight = runRound();
    armTimer();
  };

  return {
    start(): Promise<void> {
      wake();
      return inFlight;
    },
    getHostStatus: () => noAddressStatus ?? describeWithAddress(state, schedule.hasAddress()),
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
