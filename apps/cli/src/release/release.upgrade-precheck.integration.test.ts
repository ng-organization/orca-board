import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  runBundledConfigAndOrchPrecheck,
  runBundledSqliteMigrationPrecheck,
} from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultServicePlatformAdapter } from "../system-service/service-platform.ts";
import { checkSqliteCopyInProcess, exportReadOnlySqliteVacuum } from "./artifact-verify.ts";

function stageRealNodeBinary(stagingDir: string): void {
  const binDir = join(stagingDir, "bin");
  mkdirSync(binDir, { recursive: true });
  try {
    symlinkSync(process.execPath, join(binDir, "node"));
  } catch (err: unknown) {
    if (!(err instanceof Error) || !("code" in err) || err.code !== "EPERM") {
      throw err;
    }
    copyFileSync(process.execPath, join(binDir, "node"));
  }
}

function seedOnlineSqlite(dbFile: string): Buffer {
  mkdirSync(join(dbFile, ".."), { recursive: true });
  const seedDb = new DatabaseSync(dbFile);
  seedDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);");
  seedDb.exec("INSERT INTO items (label) VALUES ('keep-online-intact');");
  seedDb.exec("PRAGMA user_version = 1;");
  seedDb.close();
  return readFileSync(dbFile);
}

const tempRoots: string[] = [];
const adapter = createDefaultServicePlatformAdapter();

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedMigrationFixture(prefix: string, bodyLines: readonly string[]) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  const dbFile = join(root, "data", "orca.sqlite");
  const beforeBytes = seedOnlineSqlite(dbFile);
  const stagingDir = join(root, "staging");
  stageRealNodeBinary(stagingDir);
  const adapterDir = join(stagingDir, "app", "apps", "server", "src", "adapters");
  mkdirSync(adapterDir, { recursive: true });
  writeFileSync(join(adapterDir, "sqlite-migrations.ts"), bodyLines.join("\n"), "utf8");
  return { dbFile, beforeBytes, stagingDir };
}

describe("upgrade-precheck real bundled Node preflight #2", () => {
  it("blocks broken runSqliteMigrations via <newVersion>/bin/node with 0-byte online DB diff", async () => {
    const { dbFile, beforeBytes, stagingDir } = seedMigrationFixture("orca-precheck-mig-", [
      "export function runSqliteMigrations({ db }: { readonly db: { exec: (sql: string) => void } }): void {",
      "  db.exec('CREATE TABLE partial_change (id INTEGER PRIMARY KEY);');",
      "  throw new Error('simulated_migration_syntax_explosion');",
      "}",
    ]);
    const failed = await runBundledSqliteMigrationPrecheck({
      dbFile, stagingDir, env: process.env,
      runCommand: (b, a, t, o) => adapter.runCommand(b, a, t, o),
      exportVacuumCopy: exportReadOnlySqliteVacuum,
      fallbackCheckCopy: checkSqliteCopyInProcess,
    });
    expect(failed.ok).toBe(false);
    expect(failed.ok ? "" : failed.detail).toContain("simulated_migration_syntax_explosion");
    expect(Buffer.compare(readFileSync(dbFile), beforeBytes)).toBe(0);
    expect(existsSync(`${dbFile}-wal`)).toBe(false);
    expect(existsSync(`${dbFile}-shm`)).toBe(false);
  });

  it("passes valid runSqliteMigrations via <newVersion>/bin/node without mutating online DB", async () => {
    const { dbFile, beforeBytes, stagingDir } = seedMigrationFixture("orca-precheck-ok-", [
      "export function runSqliteMigrations({ db }: { readonly db: { exec: (sql: string) => void } }): void {",
      "  db.exec('ALTER TABLE items ADD COLUMN v2_note TEXT DEFAULT \"ok\";');",
      "  db.exec('PRAGMA user_version = 2;');",
      "}",
    ]);
    const passed = await runBundledSqliteMigrationPrecheck({
      dbFile, stagingDir, env: process.env,
      runCommand: (b, a, t, o) => adapter.runCommand(b, a, t, o),
      exportVacuumCopy: exportReadOnlySqliteVacuum,
      fallbackCheckCopy: checkSqliteCopyInProcess,
    });
    expect(passed).toEqual({ ok: true, usedBundledMigrations: true });
    expect(Buffer.compare(readFileSync(dbFile), beforeBytes)).toBe(0);
    expect(existsSync(`${dbFile}-wal`)).toBe(false);
    expect(existsSync(`${dbFile}-shm`)).toBe(false);
  });
});

describe("upgrade-precheck real bundled Node preflight #3", () => {
  it("executes config.toml & orchestration.toml validation via <newVersion>/bin/node", async () => {
    const root = mkdtempSync(join(tmpdir(), "orca-precheck-cfg-"));
    tempRoots.push(root);
    const staging = join(root, "staging-cfg");
    stageRealNodeBinary(staging);
    mkdirSync(join(staging, "app", "apps", "cli", "src"), { recursive: true });
    symlinkSync(join(process.cwd(), "node_modules"), join(staging, "app", "node_modules"));
    symlinkSync(join(process.cwd(), "packages"), join(staging, "app", "packages"));
    symlinkSync(
      join(process.cwd(), "apps", "cli", "src", "config"),
      join(staging, "app", "apps", "cli", "src", "config"),
    );
    symlinkSync(
      join(process.cwd(), "apps", "cli", "src", "shared"),
      join(staging, "app", "apps", "cli", "src", "shared"),
    );

    const homeDir = join(root, "home");
    const orcaHome = join(root, "isolated-orca");
    const configDir = join(orcaHome, "config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.toml"), "[server]\nport = 21456\n", "utf8");
    writeFileSync(join(configDir, "orchestration.toml"), "invalid = [unclosed\n", "utf8");

    const badOrch = await runBundledConfigAndOrchPrecheck({
      stagingDir: staging, configDir, homeDir,
      env: { ...process.env, HOME: homeDir }, orcaHomeOverride: orcaHome,
      runCommand: (b, a, t, o) => adapter.runCommand(b, a, t, o),
    });
    expect(badOrch).toMatchObject({ delegated: true, ok: false, kind: "orch" });

    rmSync(join(configDir, "orchestration.toml"), { force: true });
    const goodCfg = await runBundledConfigAndOrchPrecheck({
      stagingDir: staging, configDir, homeDir,
      env: { ...process.env, HOME: homeDir }, orcaHomeOverride: orcaHome,
      runCommand: (b, a, t, o) => adapter.runCommand(b, a, t, o),
    });
    expect(goodCfg).toEqual({ ok: true, delegated: true, port: 21456 });
  });
});
