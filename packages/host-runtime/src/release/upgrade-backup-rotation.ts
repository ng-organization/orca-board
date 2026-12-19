import { randomBytes } from "node:crypto";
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
import { assertNotOwnerCopyInIsolatedRun } from "../paths/owner-copy.ts";
import { UPGRADE_STATE_FILE_NAME } from "./upgrade-lock-state.ts";

export const UPGRADE_BACKUP_KEEP_COUNT = 3;

const UPGRADE_BEFORE_NAME_RE =
  /^upgrade-before-(?!adopt-).+-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(\d+))?\.sqlite$/u;
const UPGRADE_TMP_NAME_RE = /^\.(?:upgrade-before|pre-rollback)-.*\.tmp$/u;

interface UpgradeBackupEntry {
  readonly name: string;
  readonly fullPath: string;
  readonly stamp: string;
  readonly suffix: number;
  readonly mtimeMs: number;
}

function isMissingErr(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function syncPathFd(targetPath: string, isDir: boolean): void {
  const fd = openSync(targetPath, isDir ? "r" : "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function canonicalOrResolved(filePath: string): string {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch (err: unknown) {
    if (isMissingErr(err)) return abs;
    throw err;
  }
}

export function formatSqliteBackupTimestamp(now: Date = new Date()): string {
  return now.toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

function sanitizeVersionSegment(version: string): string {
  const cleaned = version.trim().replace(/[^A-Za-z0-9._-]/gu, "_");
  return cleaned.length > 0 ? cleaned : "unknown";
}

export function pickUpgradeBeforeBackupName(
  backupsDir: string,
  fromVersion: string,
  now: Date = new Date(),
): string {
  const stamp = formatSqliteBackupTimestamp(now);
  const ver = sanitizeVersionSegment(fromVersion);
  const base = `upgrade-before-${ver}-${stamp}.sqlite`;
  if (!existsSync(join(backupsDir, base))) return base;
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `upgrade-before-${ver}-${stamp}-${String(suffix)}.sqlite`;
    if (!existsSync(join(backupsDir, candidate))) return candidate;
  }
}

export function pickPreRollbackBackupName(
  backupsDir: string,
  now: Date = new Date(),
): string {
  const stamp = formatSqliteBackupTimestamp(now);
  const base = `pre-rollback-${stamp}.sqlite`;
  if (!existsSync(join(backupsDir, base))) return base;
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `pre-rollback-${stamp}-${String(suffix)}.sqlite`;
    if (!existsSync(join(backupsDir, candidate))) return candidate;
  }
}

export function writeAtomicSqliteBackupFile(options: {
  readonly backupsDir: string;
  readonly fileName: string;
  readonly exportToTempPath: (tmpPath: string) => void;
}): string {
  const finalPath = join(options.backupsDir, options.fileName);
  assertNotOwnerCopyInIsolatedRun({ dirs: [options.backupsDir], files: [finalPath] });
  mkdirSync(options.backupsDir, { recursive: true, mode: 0o700 });
  const tmpPath = join(
    options.backupsDir,
    `.${options.fileName}.${randomBytes(4).toString("hex")}.tmp`,
  );
  rmSync(tmpPath, { force: true });
  try {
    options.exportToTempPath(tmpPath);
    syncPathFd(tmpPath, false);
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, finalPath);
    syncPathFd(options.backupsDir, true);
    return finalPath;
  } catch (err: unknown) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function moveStagedVersionIntoVersionsAtomic(
  stagingDir: string,
  installRoot: string,
  versionId: string,
): string {
  const versionsDir = join(installRoot, "versions");
  const targetDir = join(versionsDir, versionId);
  assertNotOwnerCopyInIsolatedRun({ dirs: [installRoot, versionsDir, targetDir] });
  mkdirSync(versionsDir, { recursive: true, mode: 0o755 });
  const trashDir = join(versionsDir, `.${versionId}-old-${randomBytes(4).toString("hex")}`);
  const hadExisting = existsSync(targetDir);
  if (hadExisting) renameSync(targetDir, trashDir);
  try {
    renameSync(stagingDir, targetDir);
    syncPathFd(versionsDir, true);
    if (hadExisting) rmSync(trashDir, { recursive: true, force: true });
    return targetDir;
  } catch (err: unknown) {
    if (hadExisting && !existsSync(targetDir) && existsSync(trashDir)) {
      renameSync(trashDir, targetDir);
    }
    throw err;
  }
}

async function collectStateProtectedPaths(
  stateDir: string | undefined,
  extraProtectedPaths: readonly string[],
): Promise<ReadonlySet<string> | null> {
  const paths = new Set<string>();
  for (const extra of extraProtectedPaths) {
    if (extra.trim().length > 0) {
      paths.add(resolve(extra));
      paths.add(canonicalOrResolved(extra));
    }
  }
  if (stateDir === undefined || stateDir.trim().length === 0) return paths;
  const statePath = join(stateDir, UPGRADE_STATE_FILE_NAME);
  let raw: string;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (err: unknown) {
    return isMissingErr(err) ? paths : null;
  }
  const [{ parseJson }, { z }] = await Promise.all([
    import("@orca-board/contract"),
    import("zod"),
  ]);
  const StateBackupSchema = z.looseObject({ backupPath: z.string().nullable().optional() });
  try {
    const parsed = parseJson(raw, StateBackupSchema);
    if (parsed.backupPath !== undefined && parsed.backupPath !== null) {
      if (!isAbsolute(parsed.backupPath)) return null;
      paths.add(resolve(parsed.backupPath));
      paths.add(canonicalOrResolved(parsed.backupPath));
    }
    return paths;
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function compareUpgradeBackupsNewestFirst(a: UpgradeBackupEntry, b: UpgradeBackupEntry): number {
  if (a.stamp !== b.stamp) return a.stamp > b.stamp ? -1 : 1;
  if (a.suffix !== b.suffix) return b.suffix - a.suffix;
  if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
  return a.name > b.name ? -1 : 1;
}

function listUpgradeBeforeEntries(backupsDir: string, names: readonly string[]): UpgradeBackupEntry[] {
  const entries: UpgradeBackupEntry[] = [];
  for (const name of names) {
    const match = UPGRADE_BEFORE_NAME_RE.exec(name);
    if (match?.[1] === undefined) continue;
    const fullPath = join(backupsDir, name);
    try {
      const mtimeMs = statSync(fullPath).mtimeMs;
      entries.push({
        name,
        fullPath,
        stamp: match[1],
        suffix: match[2] !== undefined ? Number.parseInt(match[2], 10) : 0,
        mtimeMs,
      });
    } catch (err: unknown) {
      if (!isMissingErr(err)) throw err;
    }
  }
  return entries.sort(compareUpgradeBackupsNewestFirst);
}

export async function rotateUpgradeBeforeBackups(options: {
  readonly backupsDir: string;
  readonly stateDir?: string;
  readonly extraProtectedPaths?: readonly string[];
  readonly keepCount?: number;
}): Promise<readonly string[]> {
  if (!existsSync(options.backupsDir)) return [];
  assertNotOwnerCopyInIsolatedRun({ dirs: [options.backupsDir] });
  const names = readdirSync(options.backupsDir);
  for (const name of names) {
    if (UPGRADE_TMP_NAME_RE.test(name)) {
      rmSync(join(options.backupsDir, name), { force: true });
    }
  }
  const protectedPaths = await collectStateProtectedPaths(
    options.stateDir,
    options.extraProtectedPaths ?? [],
  );
  if (protectedPaths === null) return [];

  const keepCount = options.keepCount ?? UPGRADE_BACKUP_KEEP_COUNT;
  const entries = listUpgradeBeforeEntries(options.backupsDir, names);
  const deleted: string[] = [];
  for (const entry of entries.slice(keepCount)) {
    const abs = resolve(entry.fullPath);
    const canonical = canonicalOrResolved(entry.fullPath);
    if (protectedPaths.has(abs) || protectedPaths.has(canonical)) continue;
    rmSync(entry.fullPath, { force: true });
    deleted.push(entry.name);
  }
  return deleted;
}
