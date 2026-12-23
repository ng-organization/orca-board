import { randomUUID } from "node:crypto";
import {
  DEFAULT_WATCHDOG_STATS_WINDOW_DAYS,
  WATCHDOG_UNSPECIFIED_REASON,
  type GetWatchdogStatsInput,
  type GetWatchdogStatsOutput,
  type GetWatchdogStatusOutput,
  type SubmitWatchdogFeedbackInput,
  type SubmitWatchdogFeedbackOutput,
  type WatchdogFeedbackCounts,
} from "@orca-board/contract";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { WatchdogFeedbackVerdictRecord } from "../adapters/sqlite/sqlite-watchdog-feedback.ts";

const MS_PER_DAY = 24 * 60 * 60 * 1_000;

export interface WatchdogServiceOptions {
  readonly store: Pick<StoragePort, "appendWatchdogFeedback" | "listWatchdogFeedback">;
  readonly readPatrolStatus: () => GetWatchdogStatusOutput;
  readonly logger: Pick<ServerLogger, "warn">;
  readonly now: () => Date;
}

export interface WatchdogService {
  getStatus(): GetWatchdogStatusOutput;
  submitFeedback(input: SubmitWatchdogFeedbackInput): SubmitWatchdogFeedbackOutput;
  getStats(input: GetWatchdogStatsInput): GetWatchdogStatsOutput;
}

function countVerdicts(records: readonly WatchdogFeedbackVerdictRecord[]): WatchdogFeedbackCounts {
  const falsePositiveCount = records.filter((record) => record.verdict === "false_positive").length;
  return { totalCount: records.length, trueStuckCount: records.length - falsePositiveCount, falsePositiveCount };
}

export function createWatchdogService(options: WatchdogServiceOptions): WatchdogService {
  const reportedInvalidRows = new Set<number>();

  /** Damaged rows are left out of the counts and logged once each, not on every query. */
  const readValidRecords = (): readonly WatchdogFeedbackVerdictRecord[] => {
    const { records, invalidRows } = options.store.listWatchdogFeedback();
    for (const row of invalidRows) {
      if (reportedInvalidRows.has(row.rowNumber)) continue;
      reportedInvalidRows.add(row.rowNumber);
      options.logger.warn("watchdog_feedback_record_invalid", { rowNumber: row.rowNumber, invalidFields: row.invalidFields });
    }
    return records;
  };

  return {
    getStatus: () => options.readPatrolStatus(),
    submitFeedback(input) {
      const id = randomUUID();
      const recordedAt = options.now().toISOString();
      options.store.appendWatchdogFeedback({
        id, terminalId: input.terminalId, verdict: input.verdict, reasonKind: input.reasonKind ?? null, note: input.note ?? null, recordedAt,
      });
      return { id, recordedAt };
    },
    getStats(input) {
      const windowDays = input.windowDays ?? DEFAULT_WATCHDOG_STATS_WINDOW_DAYS;
      const nowMs = options.now().getTime();
      const inWindow = readValidRecords().filter((record) => {
        const recordedMs = Date.parse(record.recordedAt);
        return recordedMs >= nowMs - windowDays * MS_PER_DAY && recordedMs <= nowMs;
      });
      const counts = countVerdicts(inWindow);
      const byReason = Map.groupBy(inWindow, (record) => record.reasonKind ?? WATCHDOG_UNSPECIFIED_REASON);
      return {
        windowDays,
        ...counts,
        falsePositiveRate: counts.totalCount === 0 ? 0 : counts.falsePositiveCount / counts.totalCount,
        byReason: Object.fromEntries([...byReason].map(([reason, records]) => [reason, countVerdicts(records)])),
      };
    },
  };
}
