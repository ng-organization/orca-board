import type { DatabaseSync } from "node:sqlite";
import {
  IsoTimestampSchema,
  TerminalIdSchema,
  WatchdogReasonKindSchema,
  WatchdogVerdictSchema,
  type TerminalId,
  type WatchdogVerdict,
} from "@orca-board/contract";
import { z } from "zod";

export interface StoredWatchdogFeedback {
  readonly id: string;
  readonly terminalId: TerminalId;
  readonly verdict: WatchdogVerdict;
  readonly reasonKind: string | null;
  readonly note: string | null;
  readonly recordedAt: string;
}

/** What the statistics need. The note is left out so a damaged note cannot drop a verdict from the counts. */
export type WatchdogFeedbackVerdictRecord = Omit<StoredWatchdogFeedback, "note">;

/** A row that no longer parses. Carries only the row number and field names, never the content. */
interface InvalidWatchdogFeedbackRow {
  readonly rowNumber: number;
  readonly invalidFields: readonly string[];
}

export interface WatchdogFeedbackListing {
  readonly records: readonly WatchdogFeedbackVerdictRecord[];
  readonly invalidRows: readonly InvalidWatchdogFeedbackRow[];
}

const RowNumberSchema = z.object({ row_number: z.number().int() });

const WatchdogFeedbackRowSchema = z.object({
  feedback_id: z.string().min(1),
  terminal_id: TerminalIdSchema,
  verdict: WatchdogVerdictSchema,
  reason_kind: WatchdogReasonKindSchema.nullable(),
  recorded_at: IsoTimestampSchema,
});

export class SqliteWatchdogFeedbackRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  append(record: StoredWatchdogFeedback): void {
    this.db
      .prepare(
        "INSERT INTO watchdog_feedback (feedback_id, terminal_id, verdict, reason_kind, note, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(record.id, record.terminalId, record.verdict, record.reasonKind, record.note, record.recordedAt);
  }

  /** Reads every row: filtering by time in SQL would silently drop rows whose timestamp is damaged. */
  list(): WatchdogFeedbackListing {
    const records: WatchdogFeedbackVerdictRecord[] = [];
    const invalidRows: InvalidWatchdogFeedbackRow[] = [];
    const rows = this.db
      .prepare(
        "SELECT rowid AS row_number, feedback_id, terminal_id, verdict, reason_kind, recorded_at FROM watchdog_feedback ORDER BY rowid",
      )
      .all();
    for (const raw of rows) {
      const parsed = WatchdogFeedbackRowSchema.safeParse(raw);
      if (!parsed.success) {
        invalidRows.push({
          rowNumber: RowNumberSchema.parse(raw).row_number,
          invalidFields: [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))],
        });
        continue;
      }
      const row = parsed.data;
      records.push({
        id: row.feedback_id,
        terminalId: row.terminal_id,
        verdict: row.verdict,
        reasonKind: row.reason_kind,
        recordedAt: row.recorded_at,
      });
    }
    return { records, invalidRows };
  }
}
