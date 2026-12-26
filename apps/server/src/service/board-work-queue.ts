import type { ServerLogger } from "../adapters/logger.ts";
import { queueLagWatchFor, type QueueLagWatch } from "../adapters/queue-lag-watch.ts";

export type BoardWorkKind =
  | "event"
  | "snapshot"
  | "machine_poll"
  | "project_resolved"
  | "status_clear"
  | "turn_starter"
  | "rename"
  | "pin";

/** Runs board updates one at a time, in order. Work stuck waiting is reported by the lag watch. */
export class BoardWorkQueue {
  private readonly logger: ServerLogger;
  private readonly lag: QueueLagWatch;
  private tail: Promise<void> = Promise.resolve();

  constructor(logger: ServerLogger) {
    this.logger = logger;
    this.lag = queueLagWatchFor(logger);
  }

  enqueue<T>(kind: BoardWorkKind, work: () => Promise<T>): Promise<T> {
    const ticket = this.lag.enter("board", kind, kind === "event" || kind === "snapshot");
    const run = this.tail.then(() => {
      this.lag.begin("board", ticket);
      return work();
    });
    this.tail = run.then(
      () => { this.lag.end("board"); },
      (err: unknown) => {
        this.lag.end("board");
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
}
