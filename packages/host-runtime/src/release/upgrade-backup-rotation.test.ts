import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  pickPreRollbackBackupName,
  pickUpgradeBeforeBackupName,
  rotateUpgradeBeforeBackups,
  writeAtomicSqliteBackupFile,
} from "./upgrade-backup-rotation.ts";
import { writeUpgradeStateAtomic } from "./upgrade-lock-state.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRoot(): { readonly backupsDir: string; readonly stateDir: string } {
  const root = mkdtempSync(join(tmpdir(), "orca-upgrade-backup-"));
  tempDirs.push(root);
  const backupsDir = join(root, "backups");
  const stateDir = join(root, "state");
  mkdirSync(backupsDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { backupsDir, stateDir };
}

it("writes 0600 upgrade-before and pre-rollback backups atomically and rotates newest 3 without touching migration-v* or upgrade-state.json protected backup", async () => {
  const { backupsDir, stateDir } = makeRoot();
  const upgradeNames = ["0.5.0", "0.6.0", "0.7.0", "0.8.0"].map(
    (ver, i) => `upgrade-before-${ver}-2026-12-0${String(i + 1)}T00-00-00-000Z.sqlite`,
  );
  const migrationNames = [13, 14, 15, 16].map(
    (ver, i) => `migration-v${String(ver)}-2026-12-0${String(i + 1)}T00-00-00-000Z.sqlite`,
  );

  for (const [idx, name] of [...upgradeNames, ...migrationNames].entries()) {
    const file = join(backupsDir, name);
    writeFileSync(file, "sqlite-stub\n", { mode: 0o600 });
    const at = new Date(Date.UTC(2026, 11, 1 + (idx % 4)));
    utimesSync(file, at, at);
  }

  writeUpgradeStateAtomic(stateDir, {
    phase: "switching",
    fromVersion: "0.5.0",
    toVersion: "0.10.0",
    backupPath: join(backupsDir, upgradeNames[0] ?? ""),
  });

  const now = new Date("2026-12-19T08:00:00.000Z");
  const freshName = pickUpgradeBeforeBackupName(backupsDir, "0.9.0", now);
  const freshPath = writeAtomicSqliteBackupFile({
    backupsDir,
    fileName: freshName,
    exportToTempPath: (tmpPath) => {
      writeFileSync(tmpPath, "fresh-sqlite-bytes", "utf8");
    },
  });
  expect(statSync(freshPath).mode & 0o777).toBe(0o600);

  const preName = pickPreRollbackBackupName(backupsDir, now);
  const prePath = writeAtomicSqliteBackupFile({
    backupsDir,
    fileName: preName,
    exportToTempPath: (tmpPath) => {
      writeFileSync(tmpPath, "pre-rollback-bytes", "utf8");
    },
  });
  expect(statSync(prePath).mode & 0o777).toBe(0o600);

  const deleted = await rotateUpgradeBeforeBackups({ backupsDir, stateDir });
  expect(deleted).toEqual([upgradeNames[1]]);

  const remaining = readdirSync(backupsDir).sort();
  expect(remaining.filter((n) => n.startsWith("migration-v"))).toEqual(migrationNames);
  expect(remaining.filter((n) => n.startsWith("pre-rollback-"))).toEqual([preName]);
  expect(remaining.filter((n) => n.startsWith("upgrade-before-"))).toEqual(
    [upgradeNames[0] ?? "", upgradeNames[2] ?? "", upgradeNames[3] ?? "", freshName].sort(),
  );
});
