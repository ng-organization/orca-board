import type { ServerLogger } from "../adapters/logger.ts";

/** A piece of work that waited this long gets a warning. */
const QUEUE_LAG_WARN_AFTER_MS = 3_000;
/** While the queue stays blocked, warn again this often (must stay within 10 to 60 seconds). */
const QUEUE_LAG_REPEAT_MS = 30_000;
/** Shortest gap between any two warnings, also when the queue clears and blocks again. */
const QUEUE_LAG_MIN_GAP_MS = 10_000;

export type BoardWorkKind =
  | "event"
  | "snapshot"
  | "machine_poll"
  | "project_resolved"
  | "status_clear"
  | "rename"
  | "pin";

/**
 * Runs board updates one at a time, in order, and warns while work is stuck waiting.
 * The warning timer exists only while something waits, so an idle board has none.
 */
export class BoardWorkQueue {
  private readonly logger: ServerLogger;
  private readonly waitingSince: number[] = [];
  private tail: Promise<void> = Promise.resolve();
  private running: BoardWorkKind | null = null;
  private lagTimer: NodeJS.Timeout | null = null;
  private lastWarnedAt = Number.NEGATIVE_INFINITY;
  private warnedThisBlock = false;

  constructor(logger: ServerLogger) {
    this.logger = logger;
  }

  enqueue<T>(kind: BoardWorkKind, work: () => Promise<T>): Promise<T> {
    this.waitingSince.push(performance.now());
    if (this.running !== null) this.armLagTimer();
    const run = this.tail.then(() => {
      this.begin(kind);
      return work();
    });
    this.tail = run.then(
      () => { this.running = null; },
      (err: unknown) => {
        this.running = null;
        this.logger.error("board_work_queue_failed", { error: err });
      },
    );
    return run;
  }

  /** Enqueues work nobody waits for; its failure is logged. */
  schedule(kind: BoardWorkKind, work: () => Promise<void>): void {
    this.enqueue(kind, work).catch((err: unknown) => {
      this.logger.error("board_work_queue_unhandled", { error: err });
    });
  }

  waitIdle(): Promise<void> {
    return this.tail;
  }

  private begin(kind: BoardWorkKind): void {
    this.running = kind;
    this.waitingSince.shift();
    if (this.waitingSince.length > 0) {
      this.armLagTimer();
      return;
    }
    this.warnedThisBlock = false;
    if (this.lagTimer !== null) clearTimeout(this.lagTimer);
    this.lagTimer = null;
  }

  private armLagTimer(): void {
    const oldest = this.waitingSince[0];
    if (this.lagTimer !== null || oldest === undefined) return;
    const gapMs = this.warnedThisBlock ? QUEUE_LAG_REPEAT_MS : QUEUE_LAG_MIN_GAP_MS;
    const dueAt = Math.max(oldest + QUEUE_LAG_WARN_AFTER_MS, this.lastWarnedAt + gapMs);
    this.lagTimer = setTimeout(() => {
      this.lagTimer = null;
      this.warnIfLagging();
      this.armLagTimer();
    }, Math.max(1, Math.ceil(dueAt - performance.now())));
    this.lagTimer.unref();
  }

  private warnIfLagging(): void {
    const oldest = this.waitingSince[0];
    if (oldest === undefined) return;
    const now = performance.now();
    if (now - oldest < QUEUE_LAG_WARN_AFTER_MS) return;
    this.lastWarnedAt = now;
    this.warnedThisBlock = true;
    this.logger.warn("board_queue_lag", { waitedMs: Math.round(now - oldest), blockedBy: this.running });
  }
}
