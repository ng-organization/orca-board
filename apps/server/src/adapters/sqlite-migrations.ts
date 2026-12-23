import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  rotateMigrationBackups,
  writeAtomicMigrationBackup,
} from "./sqlite/sqlite-migration-backup.ts";
import {
  MIGRATION_V5_FRONT_GATE_SQL,
  MIGRATION_V8_ISOLATION_STATUS_SQL,
} from "./sqlite/sqlite-legacy-isolation-front-gate-migrations.ts";
import {
  MIGRATION_V4_HUB_SQL,
  MIGRATION_V5_HUB_INBOX_DROP_AUDIT_SQL,
} from "./sqlite/sqlite-legacy-migrations.ts";
import {
  SQLITE_FOLDER_MIGRATIONS,
  type SqliteMigration,
} from "./sqlite/sqlite-migration-list.ts";
import { loadSqliteMigrations } from "./sqlite/sqlite-migration-parts.ts";

const MIGRATION_V7_ROLE_RUNTIME_SQL = `
  CREATE TABLE hub_role_instances (
    role_instance_id TEXT PRIMARY KEY,
    role_slot_key TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    terminal_id TEXT NOT NULL,
    machine_code TEXT NOT NULL,
    isolation_mode TEXT NOT NULL,
    project_id TEXT NOT NULL,
    role TEXT NOT NULL,
    work_group_id TEXT,
    issue_number INTEGER,
    provider TEXT NOT NULL,
    configured_model TEXT NOT NULL,
    configured_model_raw TEXT NOT NULL,
    configured_effort TEXT,
    verified_model TEXT,
    model_verification_status TEXT NOT NULL,
    account_slot INTEGER,
    exhausted_slots_json TEXT NOT NULL DEFAULT '[]',
    single_provider_fallback INTEGER NOT NULL DEFAULT 0,
    lifecycle_state TEXT NOT NULL,
    wake_count INTEGER NOT NULL DEFAULT 0,
    max_wake_count INTEGER NOT NULL,
    bypass_turn_count INTEGER NOT NULL DEFAULT 0,
    max_bypass_turn_count INTEGER NOT NULL,
    started_at TEXT NOT NULL,
    stopped_at TEXT,
    working_dir TEXT,
    staged_location TEXT NOT NULL,
    staged_machine_name TEXT,
    staged_dir_path TEXT NOT NULL,
    log_file_path TEXT,
    stop_failure_file_path TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX idx_hub_role_instances_agent ON hub_role_instances(agent_id);
  CREATE INDEX idx_hub_role_instances_slot ON hub_role_instances(role_slot_key, lifecycle_state);
  CREATE INDEX idx_hub_role_instances_project ON hub_role_instances(project_id, work_group_id, role, lifecycle_state);

  CREATE TABLE hub_account_fallback_blacklist (
    scope_key TEXT NOT NULL,
    provider TEXT NOT NULL,
    account_slot INTEGER NOT NULL,
    expected_model TEXT NOT NULL,
    actual_model TEXT NOT NULL,
    blacklisted_at TEXT NOT NULL,
    PRIMARY KEY (scope_key, provider, account_slot)
  ) STRICT;

  CREATE INDEX idx_hub_acct_blacklist_provider ON hub_account_fallback_blacklist(provider, scope_key);
`;

export type { SqliteMigration };

/** Closed: every newer migration is its own file under `sqlite/migrations/`. */
const BUILT_IN_SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    name: "segment_1_initial_schema",
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE machines (
          machine_code TEXT PRIMARY KEY,
          hc_machine_id TEXT NOT NULL,
          hc_session TEXT NOT NULL,
          last_hc_name TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(hc_machine_id, hc_session)
        ) STRICT;

        CREATE TABLE agent_records (
          agent_id TEXT PRIMARY KEY,
          terminal_id TEXT NOT NULL,
          machine_code TEXT NOT NULL,
          provider TEXT NOT NULL,
          read_up_to_turn INTEGER NOT NULL DEFAULT 0,
          crashed_at TEXT,
          crash_expires_at TEXT,
          last_project_id TEXT,
          last_project_kind TEXT,
          last_project_name TEXT,
          last_name TEXT,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE credentials (
          token_hash TEXT PRIMARY KEY,
          identity_kind TEXT NOT NULL,
          identity_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT,
          revoked_at TEXT
        ) STRICT;

        CREATE TABLE one_time_codes (
          code_hash TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT
        ) STRICT;

        CREATE TABLE board_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          server_time TEXT NOT NULL,
          payload_json TEXT NOT NULL
        ) STRICT;

        CREATE INDEX idx_board_events_time ON board_events(server_time);
        CREATE INDEX idx_agent_records_crash_exp ON agent_records(crash_expires_at);
      `);
    },
  },
  {
    version: 2,
    name: "segment_3_conversation_sessions",
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE conversation_sessions (
          agent_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          session_order INTEGER NOT NULL,
          provider TEXT NOT NULL,
          file_path TEXT,
          full_file_path TEXT,
          started_at TEXT NOT NULL,
          last_activity_at TEXT NOT NULL,
          title TEXT,
          is_current INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (agent_id, session_id)
        ) STRICT;

        CREATE INDEX idx_conv_sessions_agent_order
          ON conversation_sessions(agent_id, session_order);
      `);
    },
  },
  {
    version: 3,
    name: "segment_5_credential_origin_and_revocation",
    up(db: DatabaseSync): void {
      db.exec(`
        ALTER TABLE credentials
          ADD COLUMN origin TEXT NOT NULL DEFAULT 'owner_cli_file';
        ALTER TABLE credentials
          ADD COLUMN bound_agent_id TEXT;
        ALTER TABLE credentials
          ADD COLUMN is_worker_role INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX idx_credentials_bound_agent
          ON credentials(bound_agent_id);

        CREATE TABLE staged_hook_assets (
          agent_id TEXT PRIMARY KEY,
          location TEXT NOT NULL,
          machine_name TEXT,
          dir_path TEXT NOT NULL,
          created_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 4,
    name: "segment_7_hub_state",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V4_HUB_SQL);
    },
  },
  {
    version: 5,
    name: "segment_7_hub_inbox_drop_audit",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V5_HUB_INBOX_DROP_AUDIT_SQL);
    },
  },
  {
    version: 6,
    name: "segment_6_front_gate",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V5_FRONT_GATE_SQL);
    },
  },
  {
    version: 7,
    name: "segment_7_role_instances_and_blacklist",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V7_ROLE_RUNTIME_SQL);
    },
  },
  {
    version: 8,
    name: "segment_6_isolation_status",
    up(db: DatabaseSync): void {
      db.exec(MIGRATION_V8_ISOLATION_STATUS_SQL);
    },
  },
  ...SQLITE_FOLDER_MIGRATIONS,
];

/** The built-in list followed by the migration files in `dir`. */
export function loadMigrationsWithParts(dir: string): readonly SqliteMigration[] {
  return loadSqliteMigrations({ legacy: BUILT_IN_SQLITE_MIGRATIONS, dir });
}

export const SQLITE_MIGRATIONS: readonly SqliteMigration[] = loadMigrationsWithParts(
  join(import.meta.dirname, "sqlite", "migrations"),
);

const UserVersionRowSchema = z.object({
  user_version: z.number().int().nonnegative(),
});

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get();
  return UserVersionRowSchema.parse(row).user_version;
}

export interface MigrationRunResult {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly appliedVersions: readonly number[];
  readonly backupPath: string | null;
}

export function assertSqliteSchemaVersionSupported(
  db: DatabaseSync,
  migrations?: readonly SqliteMigration[],
): { readonly fromVersion: number; readonly targetVersion: number } {
  const resolved = migrations ?? SQLITE_MIGRATIONS;
  const targetVersion = resolved[resolved.length - 1]?.version ?? 0;
  const fromVersion = readUserVersion(db);
  if (fromVersion > targetVersion) {
    throw new Error(
      `Database user_version ${String(fromVersion)} is newer than supported schema version ${String(targetVersion)}`,
    );
  }
  return { fromVersion, targetVersion };
}

export function runSqliteMigrations(options: {
  readonly db: DatabaseSync;
  readonly dbFile: string;
  readonly backupsDir: string;
  readonly stateDir?: string;
  readonly migrations?: readonly SqliteMigration[];
  readonly now?: () => Date;
}): MigrationRunResult {
  const migrations = options.migrations ?? SQLITE_MIGRATIONS;
  const { fromVersion, targetVersion } = assertSqliteSchemaVersionSupported(
    options.db,
    migrations,
  );
  if (fromVersion === targetVersion) {
    return {
      fromVersion,
      toVersion: targetVersion,
      appliedVersions: [],
      backupPath: null,
    };
  }

  const now = options.now ?? (() => new Date());
  const isFileBacked = options.dbFile !== ":memory:";
  const backupPath =
    fromVersion > 0 && isFileBacked
      ? writeAtomicMigrationBackup(options.db, options.backupsDir, fromVersion, now())
      : null;
  if (backupPath !== null) {
    rotateMigrationBackups(options.backupsDir, options.stateDir);
  }

  const appliedVersions: number[] = [];
  const pending = migrations.filter((m) => m.version > fromVersion);

  options.db.exec("BEGIN IMMEDIATE");
  try {
    for (const migration of pending) {
      migration.up(options.db);
      options.db.exec(`PRAGMA user_version = ${String(migration.version)}`);
      appliedVersions.push(migration.version);
    }
    options.db.exec("COMMIT");
  } catch (err: unknown) {
    if (options.db.isTransaction) {
      options.db.exec("ROLLBACK");
    }
    throw err;
  }

  return {
    fromVersion,
    toVersion: targetVersion,
    appliedVersions,
    backupPath,
  };
}
