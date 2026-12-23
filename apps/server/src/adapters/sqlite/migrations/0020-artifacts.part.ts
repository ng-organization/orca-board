import { defineSqliteMigration } from "../sqlite-migration-parts.ts";

export const part = defineSqliteMigration({
  name: "create_artifacts",
  up(db) {
    // The unique index covers live records only, and reads a missing note as "" because SQLite treats two NULLs as different.
    db.exec(`
      CREATE TABLE artifacts (
        artifact_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        issue INTEGER NOT NULL,
        title TEXT NOT NULL,
        note TEXT,
        kind TEXT NOT NULL,
        placed_by_kind TEXT NOT NULL,
        placed_by_id TEXT NOT NULL,
        placed_by_agent_id TEXT,
        placed_at TEXT NOT NULL,
        files_json TEXT NOT NULL,
        content_key TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        cleared_at TEXT,
        cleared_reason TEXT
      ) STRICT;

      CREATE UNIQUE INDEX idx_artifacts_live_content
        ON artifacts (project_id, issue, placed_by_kind, placed_by_id, title, IFNULL(note, ''), content_key)
        WHERE cleared_at IS NULL;
    `);
  },
});
