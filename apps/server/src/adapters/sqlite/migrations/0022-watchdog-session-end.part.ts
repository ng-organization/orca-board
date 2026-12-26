import { defineSqliteMigration } from "../sqlite-migration-parts.ts";

export const part = defineSqliteMigration({
  name: "create_watchdog_session_ends",
  up(db) {
    db.exec(`
      CREATE TABLE watchdog_session_ends (
        terminal_key TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        recorded_at_ms INTEGER NOT NULL
      ) STRICT;
    `);
  },
});
