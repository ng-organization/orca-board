import { defineSqliteMigration } from "../sqlite-migration-parts.ts";

/**
 * Append-only. The allowed values are checked by `JournalEntrySchema`, not by the table, so that adding a
 * kind later needs no migration.
 */
export const part = defineSqliteMigration({
  name: "create_work_journal",
  up(db) {
    db.exec(`
      CREATE TABLE work_journal (
        seq INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        occurred_at TEXT,
        precision TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        source TEXT NOT NULL,
        project_id TEXT NOT NULL,
        repo TEXT,
        group_id TEXT NOT NULL,
        issue INTEGER,
        role TEXT,
        is_lead INTEGER,
        step TEXT,
        terminal_id TEXT,
        agent TEXT,
        model TEXT,
        report_kind TEXT,
        pr_number INTEGER,
        commit_sha TEXT,
        note TEXT,
        UNIQUE (kind, id)
      ) STRICT;

      CREATE INDEX idx_work_journal_issue ON work_journal(project_id, issue);
      CREATE INDEX idx_work_journal_time ON work_journal(COALESCE(occurred_at, recorded_at));
      CREATE INDEX idx_work_journal_group ON work_journal(group_id, kind);
    `);
  },
});
