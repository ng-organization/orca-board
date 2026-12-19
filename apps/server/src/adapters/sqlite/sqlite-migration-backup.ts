import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

const MIGRATION_BACKUP_KEEP_COUNT = 3;
const MIGRATION_BACKUP_NAME_RE =
  /^migration-v\d+-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(\d+))?\.sqlite$/u;
const MIGRATION_TMP_NAME_RE = /^\.migration-.*\.tmp$/u;
const UPGRADE_STATE_FILE_NAME = "upgrade-state.json";

const UpgradeStateSchema = z
  .object({
    backupPath: z.string().min(1).nullish(),
  })
  .loose();

interface MigrationBackupEntry {
  readonly name: string;
  readonly fullPath: string;
  readonly stamp: string;
  readonly suffix: number;
  readonly mtimeMs: number;
}

function escapeSqlLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

function fsyncFile(filePath: string): void {
  const fd = openSync(filePath, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function fsyncDir(dirPath: string): void {
  const fd = openSync(dirPath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function isMissingError(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function resolveCanonicalSafe(filePath: string): string {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch (err: unknown) {
    if (isMissingError(err)) {
      return abs;
    }
    throw err;
  }
}

function pickBackupFileName(backupsDir: string, fromVersion: number, now: Date): string {
  const stamp = now.toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const baseName = `migration-v${String(fromVersion)}-${stamp}.sqlite`;
  if (!existsSync(join(backupsDir, baseName))) {
    return baseName;
  }
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `migration-v${String(fromVersion)}-${stamp}-${String(suffix)}.sqlite`;
    if (!existsSync(join(backupsDir, candidate))) {
      return candidate;
    }
  }
}

/**
 * Writes a pre-migration backup atomically via `VACUUM INTO` into a hidden
 * `.migration-*.tmp` file, fsyncs the file, sets mode 0600, renames it into
 * place as `migration-v<fromVersion>-<timestamp>.sqlite`, and fsyncs the
 * backup directory.
 */
export function writeAtomicMigrationBackup(
  db: DatabaseSync,
  backupsDir: string,
  fromVersion: number,
  now: Date,
): string {
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const fileName = pickBackupFileName(backupsDir, fromVersion, now);
  const backupPath = join(backupsDir, fileName);
  const tmpPath = join(backupsDir, `.${fileName}.tmp`);

  rmSync(tmpPath, { force: true });
  try {
    db.exec(`VACUUM INTO '${escapeSqlLiteral(tmpPath)}'`);
    fsyncFile(tmpPath);
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, backupPath);
    fsyncDir(backupsDir);
  } catch (err: unknown) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  return backupPath;
}

type ProtectedBackupResult =
  | { readonly ok: true; readonly paths: ReadonlySet<string> }
  | { readonly ok: false };

function readProtectedBackupPaths(stateDir: string | undefined): ProtectedBackupResult {
  if (stateDir === undefined || stateDir.trim().length === 0) {
    return { ok: true, paths: new Set() };
  }
  const stateFile = join(stateDir, UPGRADE_STATE_FILE_NAME);
  let raw: string;
  try {
    raw = readFileSync(stateFile, "utf8");
  } catch (err: unknown) {
    if (isMissingError(err)) {
      return { ok: true, paths: new Set() };
    }
    return { ok: false };
  }
  try {
    const parsed = parseJson(raw, UpgradeStateSchema);
    const paths = new Set<string>();
    if (typeof parsed.backupPath === "string") {
      if (!isAbsolute(parsed.backupPath)) {
        // Fail-safe: relative backupPath in upgrade-state.json is invalid; skip pruning.
        return { ok: false };
      }
      paths.add(resolve(parsed.backupPath));
      paths.add(resolveCanonicalSafe(parsed.backupPath));
    }
    return { ok: true, paths };
  } catch (err: unknown) {
    if (!(err instanceof Error)) {
      throw err;
    }
    // Fail-safe: unreadable/malformed upgrade-state.json prevents pruning any backup.
    return { ok: false };
  }
}

function compareNewestFirst(a: MigrationBackupEntry, b: MigrationBackupEntry): number {
  if (a.stamp !== b.stamp) {
    return a.stamp > b.stamp ? -1 : 1;
  }
  if (a.suffix !== b.suffix) {
    return b.suffix - a.suffix;
  }
  if (a.mtimeMs !== b.mtimeMs) {
    return b.mtimeMs - a.mtimeMs;
  }
  return a.name > b.name ? -1 : 1;
}

function listMigrationBackups(backupsDir: string, names: readonly string[]): MigrationBackupEntry[] {
  const entries: MigrationBackupEntry[] = [];
  for (const name of names) {
    const match = MIGRATION_BACKUP_NAME_RE.exec(name);
    if (match?.[1] === undefined) {
      continue;
    }
    const fullPath = join(backupsDir, name);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(fullPath).mtimeMs;
    } catch (err: unknown) {
      if (isMissingError(err)) {
        continue;
      }
      throw err;
    }
    entries.push({
      name,
      fullPath,
      stamp: match[1],
      suffix: match[2] !== undefined ? Number.parseInt(match[2], 10) : 0,
      mtimeMs,
    });
  }
  return entries.sort(compareNewestFirst);
}

/**
 * Cleans stale `.migration-*.tmp` files and keeps only the newest 3
 * `migration-v*.sqlite` files. Never touches `upgrade-before-*.sqlite` and
 * never deletes any backup referenced by `<stateDir>/upgrade-state.json`.
 */
export function rotateMigrationBackups(
  backupsDir: string,
  stateDir: string | undefined,
): void {
  if (!existsSync(backupsDir)) {
    return;
  }
  const names = readdirSync(backupsDir);
  for (const name of names) {
    if (MIGRATION_TMP_NAME_RE.test(name)) {
      rmSync(join(backupsDir, name), { force: true });
    }
  }
  const protectedResult = readProtectedBackupPaths(stateDir);
  if (!protectedResult.ok) {
    return;
  }
  const entries = listMigrationBackups(backupsDir, names);
  const toDelete = entries.slice(MIGRATION_BACKUP_KEEP_COUNT);
  for (const entry of toDelete) {
    const absPath = resolve(entry.fullPath);
    const canonicalPath = resolveCanonicalSafe(entry.fullPath);
    if (protectedResult.paths.has(absPath) || protectedResult.paths.has(canonicalPath)) {
      continue;
    }
    rmSync(entry.fullPath, { force: true });
  }
}
