import type { DatabaseSync } from "node:sqlite";
import { MIGRATION_V15_DROP_HUB_TABLES_SQL } from "./sqlite-drop-hub-migration.ts";
import { MIGRATION_V16_DROP_ISOLATION_AND_FRONT_GATE_SQL } from "./sqlite-drop-isolation-and-front-gate-migration.ts";
import { MIGRATION_V12_FRONT_GATE_PUSHED_COMMITS_SQL } from "./sqlite-legacy-isolation-front-gate-migrations.ts";
import {
  MIGRATION_V11_ROLE_SLOT_GENERATIONS_SQL,
  MIGRATION_V13_HUB_COUNTER_GROUPS_SQL,
  MIGRATION_V13_HUB_RULE_TRACKS_SQL,
  MIGRATION_V14_HUB_SCOPE_LOCKS_SQL,
  MIGRATION_V9_TASK_ACCOUNTING_SQL,
} from "./sqlite-legacy-migrations.ts";

export interface SqliteMigration {
  readonly version: number;
  readonly name: string;
  readonly up: (db: DatabaseSync) => void;
}

const MIGRATION_V10_HUB_KNOWN_FACTS_COMMIT_SHA_SQL = `
  CREATE TABLE hub_known_facts_v10 (
    scope_key TEXT NOT NULL,
    fact_category TEXT NOT NULL,
    commit_sha TEXT NOT NULL DEFAULT '',
    fact_event TEXT NOT NULL,
    subject_key TEXT NOT NULL,
    project_id TEXT NOT NULL,
    work_group_id TEXT,
    issue_number INTEGER,
    payload_json TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (scope_key, fact_category, commit_sha)
  ) STRICT;

  INSERT INTO hub_known_facts_v10 (
    scope_key, fact_category, commit_sha, fact_event, subject_key,
    project_id, work_group_id, issue_number, payload_json, observed_at
  )
  SELECT
    scope_key, fact_category, '', fact_event, subject_key,
    project_id, work_group_id, issue_number, payload_json, observed_at
  FROM hub_known_facts;

  DROP TABLE hub_known_facts;
  ALTER TABLE hub_known_facts_v10 RENAME TO hub_known_facts;
  CREATE INDEX idx_hub_known_facts_scope ON hub_known_facts(scope_key, observed_at);
`;

/**
 * Append-only migration registry for storage modules under `adapters/sqlite/`.
 * Kept unfrozen so callers and tests can register folder migrations before
 * `sqlite-migrations.ts` composes `SQLITE_MIGRATIONS`.
 */
export const SQLITE_FOLDER_MIGRATIONS: SqliteMigration[] = [
  {
    version: 9,
    name: "segment_7_task_accounting",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V9_TASK_ACCOUNTING_SQL);
    },
  },
  {
    version: 10,
    name: "segment_7_hub_known_facts_commit_sha",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V10_HUB_KNOWN_FACTS_COMMIT_SHA_SQL);
    },
  },
  {
    version: 11,
    name: "segment_7_role_slot_generations",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V11_ROLE_SLOT_GENERATIONS_SQL);
    },
  },
  {
    version: 12,
    name: "segment_7_front_gate_pushed_commits",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V12_FRONT_GATE_PUSHED_COMMITS_SQL);
    },
  },
  {
    version: 13,
    name: "segment_7_hub_rule_tracks",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V13_HUB_RULE_TRACKS_SQL);
      db.exec(MIGRATION_V13_HUB_COUNTER_GROUPS_SQL);
    },
  },
  {
    version: 14,
    name: "segment_7_fast_lane_states_and_scope_locks",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V14_HUB_SCOPE_LOCKS_SQL);
    },
  },
  {
    version: 15,
    name: "drop_hub_and_role_runtime_tables",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V15_DROP_HUB_TABLES_SQL);
    },
  },
  {
    version: 16,
    name: "drop_isolation_and_front_gate",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V16_DROP_ISOLATION_AND_FRONT_GATE_SQL);
    },
  },
  {
    version: 17,
    name: "create_devices",
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE devices (
          device_id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE REFERENCES credentials(token_hash),
          name TEXT NOT NULL,
          paired_at TEXT NOT NULL,
          last_used_at TEXT NOT NULL,
          revoked_at TEXT
        ) STRICT;
      `);
    },
  },
  {
    version: 18,
    name: "create_push_subscriptions",
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE push_subscriptions (
          device_id TEXT PRIMARY KEY REFERENCES devices(device_id),
          endpoint TEXT,
          p256dh TEXT,
          auth TEXT,
          vapid_public_key TEXT,
          client_kind TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_push_status TEXT,
          last_push_at TEXT,
          last_success_at TEXT,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          last_http_status INTEGER,
          last_error_code TEXT
        ) STRICT;
      `);
    },
  },
  {
    version: 19,
    name: "create_project_resolution_cache",
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE project_resolution_cache (
          machine_code TEXT NOT NULL,
          cwd TEXT NOT NULL,
          project_id TEXT NOT NULL,
          project_kind TEXT NOT NULL,
          project_name TEXT NOT NULL,
          normalized_remote TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (machine_code, cwd)
        ) STRICT;
      `);
    },
  },
];
