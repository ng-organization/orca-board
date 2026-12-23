// macOS 上什么时候该调命令行 `tailscale`。那边的 `tailscale status` 不是只读的：它会启动隧道、重存 VPN 配置，
// 撞上隧道刚起来的那一刻会把连接弄断（#1292）。所以只在这几种时候调一轮（`status` 加 `serve status`）：
//   - 地址刚出现或刚变：连续 60 秒没再变以后；后台启动时手上没有机器名的，马上调。
//   - 电脑睡醒：隧道多半正在恢复，跟地址刚出现一样，重新数满 60 秒。系统时钟往回拨也重新数。
//   - 上一轮两条命令都答上来了、地址一直没变：隔 1 小时。
//   - 上一轮有一条失败，或者答复里没有机器名：隔 60 秒。
//   - 有人来取配对地址却给不出：上次结果满 60 秒，并且地址已经稳了。
// 网卡上没有 Tailscale 地址、或者这会儿读不到网卡时，一律不调。Linux 的命令不动隧道，不走这里。

const ADDRESS_SETTLE_MS = 60_000;
const MIN_ROUND_GAP_MS = 60_000;
const IDLE_ROUND_GAP_MS = 60 * 60_000;
/** 看网卡比该看的时候晚了不止这么久，就当电脑睡过；机器忙晚几秒不算。 */
const MAX_LOOK_LATENESS_MS = 10_000;

export interface MacProbeSchedule {
  /** 每看一次网卡报一次；地址跟上次不同，或者离上次看隔得太久（电脑睡过），就重新数 60 秒。 */
  noteAddresses(addressKey: string, nowMs: number): void;
  /** 这次读不到网卡：不知道地址还在不在，读得到之前不查，也不当成地址没了。 */
  noteLookFailed(): void;
  noteRoundStarted(): void;
  noteRoundFinished(succeeded: boolean, nowMs: number): void;
  hasAddress(): boolean;
  /** 下一轮该在什么时候调；没有地址、读不到网卡或正在查时是 null。 */
  nextRoundAtMs(): number | null;
  /** 有人来取配对地址却给不出时，能不能现在就补查一轮。 */
  mayRefreshOnDemand(nowMs: number): boolean;
}

export function createMacProbeSchedule(options: {
  /** 启动时手上已经有存下来的机器名，用不着抢在地址稳下来之前查。 */
  readonly hasKnownName: boolean;
  /** 最迟隔多久看一次网卡。 */
  readonly lookIntervalMs: number;
}): MacProbeSchedule {
  const maxLookGapMs = options.lookIntervalMs + MAX_LOOK_LATENESS_MS;
  let addressKey: string | null = null;
  let lastLookAtMs: number | null = null;
  /** 地址变过或电脑睡过、还没为它查过时，是稳满 60 秒的时刻。 */
  let settledAtMs: number | null = null;
  let lastRound: { readonly finishedAtMs: number; readonly succeeded: boolean } | null = null;
  let running = false;
  let atStartup = true;
  let lookFailed = false;

  const hasAddress = (): boolean => addressKey !== null && addressKey !== "";
  const canRunRound = (): boolean => !running && !lookFailed && hasAddress();
  return {
    noteAddresses(nextKey, nowMs): void {
      const sinceLastLookMs = lastLookAtMs === null ? 0 : nowMs - lastLookAtMs;
      const clockWentBack = sinceLastLookMs < 0;
      const restart = nextKey !== addressKey || clockWentBack || sinceLastLookMs > maxLookGapMs;
      if (restart) settledAtMs = atStartup && !options.hasKnownName ? nowMs : nowMs + ADDRESS_SETTLE_MS;
      // 上一轮的时刻是按拨之前的钟记的，不拉回来就要等钟重新走到那里才肯查。
      if (clockWentBack && lastRound !== null) lastRound = { ...lastRound, finishedAtMs: Math.min(lastRound.finishedAtMs, nowMs) };
      addressKey = nextKey;
      lastLookAtMs = nowMs;
      atStartup = false;
      lookFailed = false;
    },
    noteLookFailed(): void {
      atStartup = false;
      lookFailed = true;
    },
    noteRoundStarted(): void {
      running = true;
      settledAtMs = null;
    },
    noteRoundFinished(succeeded, nowMs): void {
      running = false;
      lastRound = { finishedAtMs: nowMs, succeeded };
    },
    hasAddress,
    nextRoundAtMs(): number | null {
      if (!canRunRound()) return null;
      const earliestMs = lastRound === null ? 0 : lastRound.finishedAtMs + MIN_ROUND_GAP_MS;
      if (settledAtMs !== null) return Math.max(settledAtMs, earliestMs);
      return lastRound?.succeeded === true ? lastRound.finishedAtMs + IDLE_ROUND_GAP_MS : earliestMs;
    },
    mayRefreshOnDemand: (nowMs) =>
      canRunRound() && settledAtMs === null && lastRound !== null && nowMs - lastRound.finishedAtMs >= MIN_ROUND_GAP_MS,
  };
}
