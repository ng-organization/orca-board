import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "./adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort } from "./adapters/herdr-types.ts";
import { SQLITE_MIGRATIONS, runSqliteMigrations } from "./adapters/sqlite-migrations.ts";
import { startServer } from "./index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createStubHerdrClient(): HerdrClientPort {
  return {
    start: () => Promise.resolve(),
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: () => Promise.resolve(fakeHcExecResult()),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
}

it("passes stateDir from startServer so upgrade-state.json protects its referenced migration backup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-start-backup-state-"));
  tempDirs.push(dir);

  const dataDir = join(dir, "data");
  const backupsDir = join(dataDir, "backups");
  const stateDir = join(dir, "state");
  const dbFile = join(dataDir, "orca-board.sqlite");
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const seedDb = new DatabaseSync(dbFile);
  runSqliteMigrations({
    db: seedDb,
    dbFile,
    backupsDir,
    migrations: SQLITE_MIGRATIONS.slice(0, 1),
    now: () => new Date("2026-01-01T12:00:00.000Z"),
  });
  seedDb.close();

  const referencedName = "migration-v1-2026-01-01T12-00-00-000Z.sqlite";
  const oldUnreferencedName = "migration-v1-2026-01-02T12-00-00-000Z.sqlite";
  const recentNames = [
    "migration-v1-2026-01-03T12-00-00-000Z.sqlite",
    "migration-v1-2026-01-04T12-00-00-000Z.sqlite",
  ];
  for (const name of [referencedName, oldUnreferencedName, ...recentNames]) {
    writeFileSync(join(backupsDir, name), `fixture-${name}`, { mode: 0o600 });
  }
  const referencedPath = join(backupsDir, referencedName);
  writeFileSync(
    join(stateDir, "upgrade-state.json"),
    JSON.stringify({ backupPath: referencedPath }),
    { mode: 0o600 },
  );

  const server = await startServer({
    configOptions: {
      env: {
        ORCA_HOME: dir,
        ORCA_PORT: "0",
      },
    },
    herdrClient: createStubHerdrClient(),
    now: () => new Date("2026-01-05T12:00:00.000Z"),
  });
  await server.stop();

  const remaining = readdirSync(backupsDir);
  expect(existsSync(referencedPath)).toBe(true);
  expect(remaining).toContain(referencedName);
  expect(remaining).not.toContain(oldUnreferencedName);
  for (const name of recentNames) {
    expect(remaining).toContain(name);
  }
  expect(remaining).toContain("migration-v1-2026-01-05T12-00-00-000Z.sqlite");
});
