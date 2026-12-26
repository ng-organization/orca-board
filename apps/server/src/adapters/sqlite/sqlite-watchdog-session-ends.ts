import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { StoragePort } from "../sqlite-types.ts";

const SessionEndReasonSchema = z.enum([
  "prompt_input_exit",
  "logout",
  "clear",
  "resume",
  "other",
]);

const SessionEndRowSchema = z.object({
  terminal_key: z.string().min(1),
  reason: SessionEndReasonSchema,
  recorded_at_ms: z.number().int(),
});

export interface StoredSessionEnd {
  readonly terminalKey: string;
  readonly reason: z.infer<typeof SessionEndReasonSchema>;
  readonly recordedAtMs: number;
}

export class SqliteWatchdogSessionEnds {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  listAll(): readonly StoredSessionEnd[] {
    return this.db
      .prepare("SELECT terminal_key, reason, recorded_at_ms FROM watchdog_session_ends ORDER BY recorded_at_ms ASC")
      .all()
      .map((row) => {
        const parsed = SessionEndRowSchema.parse(row);
        return {
          terminalKey: parsed.terminal_key,
          reason: parsed.reason,
          recordedAtMs: parsed.recorded_at_ms,
        };
      });
  }

  upsert(entry: StoredSessionEnd): void {
    this.db
      .prepare(
        "INSERT INTO watchdog_session_ends (terminal_key, reason, recorded_at_ms) VALUES (?, ?, ?) ON CONFLICT(terminal_key) DO UPDATE SET reason = excluded.reason, recorded_at_ms = excluded.recorded_at_ms",
      )
      .run(entry.terminalKey, entry.reason, entry.recordedAtMs);
  }

  remove(terminalKey: string): void {
    this.db.prepare("DELETE FROM watchdog_session_ends WHERE terminal_key = ?").run(terminalKey);
  }
}

const sessionEndRepos = new WeakMap<object, SqliteWatchdogSessionEnds>();

export function attachWatchdogSessionEnds(store: StoragePort, db: DatabaseSync): void {
  sessionEndRepos.set(store, new SqliteWatchdogSessionEnds(db));
}

export function getWatchdogSessionEndsIfPresent(store: object): SqliteWatchdogSessionEnds | undefined {
  return sessionEndRepos.get(store);
}
