import { failureCode } from "./failure-code.ts";
import type { HerdrNotification } from "./herdr-rpc-protocol.ts";
import {
  HerdrEventNotificationParamsSchema,
  HerdrHeartbeatNotificationParamsSchema,
  HerdrMissedNotificationParamsSchema,
  type HerdrClientHandlers,
  type HerdrFactEvent,
  type HerdrMachineView,
  type HerdrTerminal,
} from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";
import { queueLagWatchFor, type QueueLagWatch } from "./queue-lag-watch.ts";

export type BufferedSyncItem =
  | { readonly kind: "event"; readonly fact: HerdrFactEvent }
  | {
      readonly kind: "missed";
      readonly seq: number;
      readonly terminals: readonly HerdrTerminal[];
    };

type ParsedHerdrNotification =
  | { readonly kind: "heartbeat" }
  | { readonly kind: "ignore" }
  | { readonly kind: "invalid"; readonly logEvent: string; readonly reason: string }
  | BufferedSyncItem;

function parseHerdrNotification(
  notification: HerdrNotification,
): ParsedHerdrNotification {
  if (notification.method === "heartbeat") {
    HerdrHeartbeatNotificationParamsSchema.safeParse(notification.params);
    return { kind: "heartbeat" };
  }
  if (notification.method === "missed") {
    const parsed = HerdrMissedNotificationParamsSchema.safeParse(notification.params);
    if (!parsed.success) {
      return {
        kind: "invalid",
        logEvent: "herdr_missed_invalid",
        reason: failureCode(parsed.error),
      };
    }
    return {
      kind: "missed",
      seq: parsed.data.seq,
      terminals: parsed.data.terminals,
    };
  }
  if (notification.method !== "event") return { kind: "ignore" };
  const parsed = HerdrEventNotificationParamsSchema.safeParse(notification.params);
  if (!parsed.success) {
    return {
      kind: "invalid",
      logEvent: "herdr_event_invalid",
      reason: failureCode(parsed.error),
    };
  }
  return {
    kind: "event",
    fact: {
      seq: parsed.data.seq,
      type: parsed.data.type,
      terminal: parsed.data.terminal ?? null,
      ...(parsed.data.machine !== undefined && parsed.data.machine !== null
        ? { machine: parsed.data.machine }
        : {}),
      data: parsed.data.data,
    },
  };
}

export interface HerdrEventDispatcherDeps {
  readonly logger: ServerLogger;
  readonly isStale: (gen: number) => boolean;
  readonly getHandlers: () => HerdrClientHandlers | null;
  readonly listMachines: () => Promise<readonly HerdrMachineView[]>;
  readonly onActivity: (gen: number) => void;
}

export class HerdrEventDispatcher {
  private readonly deps: HerdrEventDispatcherDeps;
  private readonly lag: QueueLagWatch;
  private syncingInitial = false;
  private bufferedSyncItems: BufferedSyncItem[] = [];
  private lastDispatchedSeq: number | null = null;
  private dispatchTail: Promise<void> = Promise.resolve();

  constructor(deps: HerdrEventDispatcherDeps) {
    this.deps = deps;
    this.lag = queueLagWatchFor(deps.logger);
  }

  beginInitialSync(): void {
    this.syncingInitial = true;
    this.bufferedSyncItems = [];
  }

  reset(): void {
    this.syncingInitial = false;
    this.bufferedSyncItems = [];
    this.lastDispatchedSeq = null;
  }

  takeBufferedAndFinishSync(): readonly BufferedSyncItem[] {
    const pending = this.bufferedSyncItems;
    this.bufferedSyncItems = [];
    this.syncingInitial = false;
    return pending;
  }

  setLastDispatchedSeq(seq: number): void {
    this.lastDispatchedSeq = seq;
  }

  enqueue(gen: number, label: string, work: () => Promise<void> | void): Promise<void> {
    const ticket = this.lag.enter("arrivals", label === "snapshot" || label === "missed" ? "snapshot" : "event");
    const next = this.dispatchTail.then(async () => {
      this.lag.begin("arrivals", ticket);
      try {
        if (!this.deps.isStale(gen)) await work();
      } finally {
        this.lag.end("arrivals");
      }
    });
    this.dispatchTail = next.catch((err: unknown) => {
      this.deps.logger.error("herdr_dispatch_failed", { label, reason: failureCode(err) });
    });
    return this.dispatchTail;
  }

  private schedule(gen: number, label: string, work: () => Promise<void> | void): void {
    this.enqueue(gen, label, work).catch((err: unknown) => {
      this.deps.logger.error("herdr_dispatch_unhandled", { label, reason: failureCode(err) });
    });
  }

  private isStaleSeq(seq: number): boolean {
    return this.lastDispatchedSeq !== null && seq <= this.lastDispatchedSeq;
  }

  private async dispatchFactEvent(gen: number, fact: HerdrFactEvent): Promise<void> {
    if (this.deps.isStale(gen) || this.isStaleSeq(fact.seq)) return;
    await this.deps.getHandlers()?.onEvent(fact);
    this.lastDispatchedSeq = fact.seq;
  }

  private async dispatchMissedSnapshot(
    gen: number,
    seq: number,
    terminals: readonly HerdrTerminal[],
  ): Promise<void> {
    if (this.deps.isStale(gen) || this.isStaleSeq(seq)) return;
    let machines: readonly HerdrMachineView[] = [];
    try {
      machines = await this.deps.listMachines();
    } catch (err: unknown) {
      this.deps.logger.warn("herdr_missed_machine_list_failed", { reason: failureCode(err) });
    }
    if (this.deps.isStale(gen) || this.isStaleSeq(seq)) return;
    await this.deps.getHandlers()?.onSnapshot({
      source: "missed",
      seq,
      terminals,
      machines,
    });
    this.lastDispatchedSeq = seq;
  }

  async replayBuffered(gen: number, items: readonly BufferedSyncItem[]): Promise<void> {
    for (const item of items) {
      if (this.deps.isStale(gen)) return;
      if (item.kind === "event") {
        await this.dispatchFactEvent(gen, item.fact);
      } else {
        await this.dispatchMissedSnapshot(gen, item.seq, item.terminals);
      }
    }
  }

  handleNotification(notification: HerdrNotification, gen: number): void {
    if (this.deps.isStale(gen)) return;
    this.deps.onActivity(gen);
    const parsed = parseHerdrNotification(notification);
    if (parsed.kind === "heartbeat" || parsed.kind === "ignore") return;
    if (parsed.kind === "invalid") {
      this.deps.logger.warn(parsed.logEvent, { reason: parsed.reason });
      return;
    }
    if (this.syncingInitial) {
      this.bufferedSyncItems.push(parsed);
      return;
    }
    if (parsed.kind === "missed") {
      this.schedule(gen, "missed", () =>
        this.dispatchMissedSnapshot(gen, parsed.seq, parsed.terminals),
      );
      return;
    }
    this.schedule(gen, parsed.fact.type, () =>
      this.dispatchFactEvent(gen, parsed.fact),
    );
  }
}

export interface HerdrWatchdogOptions {
  readonly reconnectInitialMs: number;
  readonly reconnectMaxMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly logger: ServerLogger;
}

export class HerdrReconnectWatchdog {
  private readonly options: HerdrWatchdogOptions;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private backoffMs: number;

  constructor(options: HerdrWatchdogOptions) {
    this.options = options;
    this.backoffMs = options.reconnectInitialMs;
  }

  clear(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  resetBackoff(): void {
    this.backoffMs = this.options.reconnectInitialMs;
  }

  resetHeartbeat(isStale: () => boolean, onTimeout: () => void): void {
    if (this.heartbeatTimer !== null) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      if (!isStale()) {
        this.options.logger.warn("herdr_events_heartbeat_timeout", {
          timeoutMs: this.options.heartbeatTimeoutMs,
        });
        onTimeout();
      }
    }, this.options.heartbeatTimeoutMs);
  }

  scheduleReconnect(reason: string, run: () => void): void {
    this.clear();
    const delayMs = this.backoffMs;
    this.backoffMs = Math.min(
      this.options.reconnectMaxMs,
      Math.max(delayMs * 2, delayMs),
    );
    this.options.logger.info("herdr_reconnect_scheduled", { reason, delayMs });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      run();
    }, delayMs);
  }
}
