import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { z } from "zod";
import { SQLITE_MIGRATIONS, runSqliteMigrations } from "../sqlite-migrations.ts";

const NameRowSchema = z.object({ name: z.string() });
const EventRowSchema = z.object({
  seq: z.number().int(),
  kind: z.string(),
  payload_json: z.string(),
});

function listUserTables(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
    .all()
    .map((row) => NameRowSchema.parse(row).name);
}

it("drops isolation and front-gate tables and cleans board_events on v16 upgrade", () => {
  const db = new DatabaseSync(":memory:");
  try {
    runSqliteMigrations({
      db,
      dbFile: ":memory:",
      backupsDir: "",
      migrations: SQLITE_MIGRATIONS.filter((m) => m.version <= 15),
    });
    expect(listUserTables(db)).toEqual(
      expect.arrayContaining([
        "isolation_status",
        "front_gate_blocked",
        "front_gate_audit_log",
        "front_gate_project_repos",
        "front_gate_pushed_commits",
      ]),
    );

    db.exec(`
      INSERT INTO board_events (seq, kind, server_time, payload_json)
      VALUES
        (1, 'agent_upserted', '2026-12-09T00:00:00.000Z', '{"kind":"agent_upserted","agent":{"id":"m1:t1","isolationMode":"owner_account_manual"}}'),
        (2, 'isolation_changed', '2026-12-09T00:01:00.000Z', '{"kind":"isolation_changed"}'),
        (3, 'front_gate_changed', '2026-12-09T00:02:00.000Z', '{"kind":"front_gate_changed"}'),
        (4, 'agent_removed', '2026-12-09T00:03:00.000Z', '{"kind":"agent_removed","agentId":"m1:t1"}');
    `);

    const upgrade = runSqliteMigrations({ db, dbFile: ":memory:", backupsDir: "" });
    expect(upgrade.fromVersion).toBe(15);
    expect(upgrade.appliedVersions).toEqual(SQLITE_MIGRATIONS.map((m) => m.version).filter((version) => version > 15));

    const tables = listUserTables(db);
    expect(tables).not.toContain("isolation_status");
    expect(tables).not.toContain("front_gate_blocked");
    expect(tables).not.toContain("front_gate_audit_log");
    expect(tables).not.toContain("front_gate_project_repos");
    expect(tables).not.toContain("front_gate_pushed_commits");

    const rows = db
      .prepare("SELECT seq, kind, payload_json FROM board_events ORDER BY seq")
      .all()
      .map((row) => EventRowSchema.parse(row));
    expect(rows).toEqual([
      { seq: 1, kind: "agent_upserted", payload_json: '{"kind":"agent_upserted","agent":{"id":"m1:t1"}}' },
      { seq: 4, kind: "agent_removed", payload_json: '{"kind":"agent_removed","agentId":"m1:t1"}' },
    ]);
  } finally {
    db.close();
  }
});
