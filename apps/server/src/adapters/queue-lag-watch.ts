import type { ServerLogger } from "./logger.ts";

/** Work that waited this long gets a warning. */
const QUEUE_LAG_WARN_AFTER_MS = 3_000;
/** While the queues stay blocked, warn again this often (must stay within 10 to 60 seconds). */
const QUEUE_LAG_REPEAT_MS = 30_000;
/** Shortest gap between any two warnings, also when the queues clear and block again. */
const QUEUE_LAG_MIN_GAP_MS = 10_000;

interface LagTicket {
  readonly kind: string;
  readonly since: number;
}

/** One serial queue as the watch sees it: what waits, and what is being worked on. */
interface LagLane {
  readonly waiting: Set<LagTicket>;
  running: LagTicket | null;
}

type LaneName = "arrivals" | "board";

/**
 * Warns while work waits too long in the two queues an event passes: the arrival queue,
 * which hands events over one at a time, and the board's own queue behind it. They share
 * one watch, so one jam gives one series of warnings, and a wait counts from arrival.
 * The timer exists only while something waits.
 */
export class QueueLagWatch {
  private readonly logger: ServerLogger;
  private readonly lanes: Readonly<Record<LaneName, LagLane>> = {
    arrivals: { waiting: new Set(), running: null },
    board: { waiting: new Set(), running: null },
  };
  private timer: NodeJS.Timeout | null = null;
  private lastWarnedAt = Number.NEGATIVE_INFINITY;
  private warnedThisJam = false;

  constructor(logger: ServerLogger) {
    this.logger = logger;
  }

  /** `handedOver`: this is the arrival being delivered right now, so it keeps its arrival time. */
  enter(lane: LaneName, kind: string, handedOver = false): LagTicket {
    const arrival = handedOver ? this.lanes.arrivals.running : null;
    const ticket = { kind, since: arrival?.since ?? performance.now() };
    this.lanes[lane].waiting.add(ticket);
    if (this.lanes[lane].running !== null) this.arm();
    return ticket;
  }

  begin(lane: LaneName, ticket: LagTicket): void {
    this.lanes[lane].waiting.delete(ticket);
    this.lanes[lane].running = ticket;
    if (this.oldestWaitingSince() !== null) {
      this.arm();
      return;
    }
    this.warnedThisJam = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  end(lane: LaneName): void {
    this.lanes[lane].running = null;
  }

  private oldestWaitingSince(): number | null {
    let oldest: number | null = null;
    for (const { waiting } of [this.lanes.arrivals, this.lanes.board]) {
      for (const { since } of waiting) oldest = oldest === null ? since : Math.min(oldest, since);
    }
    return oldest;
  }

  private arm(): void {
    if (this.timer !== null) return;
    const oldest = this.oldestWaitingSince();
    if (oldest === null) return;
    const gapMs = this.warnedThisJam ? QUEUE_LAG_REPEAT_MS : QUEUE_LAG_MIN_GAP_MS;
    const dueAt = Math.max(oldest + QUEUE_LAG_WARN_AFTER_MS, this.lastWarnedAt + gapMs);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.warnIfLagging();
      this.arm();
    }, Math.max(1, Math.ceil(dueAt - performance.now())));
    this.timer.unref();
  }

  private warnIfLagging(): void {
    const oldest = this.oldestWaitingSince();
    const now = performance.now();
    if (oldest === null || now - oldest < QUEUE_LAG_WARN_AFTER_MS) return;
    this.lastWarnedAt = now;
    this.warnedThisJam = true;
    // An arrival under way is itself waiting for the board's queue, so that one is asked first.
    const blockedBy = this.lanes.board.running ?? this.lanes.arrivals.running;
    this.logger.warn("board_queue_lag", { waitedMs: Math.round(now - oldest), blockedBy: blockedBy?.kind ?? null });
  }
}

const watchByLogger = new WeakMap<ServerLogger, QueueLagWatch>();

/** The one watch of a running server; both queues of a server log through the same logger. */
export function queueLagWatchFor(logger: ServerLogger): QueueLagWatch {
  const existing = watchByLogger.get(logger);
  if (existing !== undefined) return existing;
  const created = new QueueLagWatch(logger);
  watchByLogger.set(logger, created);
  return created;
}
