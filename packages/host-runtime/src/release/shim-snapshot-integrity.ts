import { createHash } from "node:crypto";
import { chmod, lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const REQUIRED_SNAPSHOT_FILES: readonly string[] = [
  "check-git-push.mjs",
  "check-outbound-github.mjs",
  "git-push-hooks/pre-push",
  "manifest.json",
];

const EXECUTABLE_SNAPSHOT_FILES: ReadonlySet<string> = new Set([
  "git-push-hooks/pre-push",
]);

export type SnapshotDigestResult =
  | { readonly ok: true; readonly digest: string; readonly files: readonly string[] }
  | { readonly ok: false; readonly reason: string };

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isEnoent(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

async function collectSnapshotEntries(
  rootDir: string,
  relPrefix: string,
  files: string[],
  dirs: string[],
): Promise<string | null> {
  const currentDir = relPrefix.length > 0 ? join(rootDir, relPrefix) : rootDir;
  const entries = await readdir(currentDir);
  for (const name of entries.sort(compareCodeUnits)) {
    const rel = relPrefix.length > 0 ? `${relPrefix}/${name}` : name;
    const fullPath = join(rootDir, rel);
    const info = await lstat(fullPath);
    if (info.isSymbolicLink()) return `snapshot directory contains disallowed symlink: ${rel}`;
    if (info.isDirectory()) {
      dirs.push(rel);
      const err = await collectSnapshotEntries(rootDir, rel, files, dirs);
      if (err !== null) return err;
    } else if (info.isFile()) {
      files.push(rel);
    } else {
      return `snapshot directory contains disallowed file type: ${rel}`;
    }
  }
  return null;
}

export async function computeSnapshotDigest(
  releaseDir: string,
  options?: { readonly requireManifest?: boolean },
): Promise<SnapshotDigestResult> {
  const files: string[] = [];
  const dirs: string[] = [];
  try {
    const rootInfo = await lstat(releaseDir);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      return { ok: false, reason: "snapshot path is not a regular directory" };
    }
    const walkErr = await collectSnapshotEntries(releaseDir, "", files, dirs);
    if (walkErr !== null) return { ok: false, reason: walkErr };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `failed to read snapshot directory (${detail})` };
  }

  const fileSet = new Set(files);
  const required =
    options?.requireManifest === false
      ? REQUIRED_SNAPSHOT_FILES.filter((item) => item !== "manifest.json")
      : REQUIRED_SNAPSHOT_FILES;
  for (const req of required) {
    if (!fileSet.has(req)) {
      return { ok: false, reason: `snapshot missing required file: ${req}` };
    }
  }

  const sortedFiles = [...files].sort(compareCodeUnits);
  const hash = createHash("sha256");
  for (const rel of sortedFiles) {
    hash.update(rel);
    hash.update("\0");
    hash.update(await readFile(join(releaseDir, rel)));
    hash.update("\0");
  }
  return { ok: true, digest: hash.digest("hex"), files: sortedFiles };
}

export async function lockSnapshotReadonly(releaseDir: string): Promise<void> {
  const files: string[] = [];
  const dirs: string[] = [];
  const walkErr = await collectSnapshotEntries(releaseDir, "", files, dirs);
  if (walkErr !== null) throw new Error(walkErr);
  for (const rel of files) {
    const mode = EXECUTABLE_SNAPSHOT_FILES.has(rel) ? 0o555 : 0o444;
    await chmod(join(releaseDir, rel), mode);
  }
  const deepestFirst = [...dirs].sort((a, b) => b.split("/").length - a.split("/").length);
  for (const rel of deepestFirst) {
    await chmod(join(releaseDir, rel), 0o555);
  }
  await chmod(releaseDir, 0o555);
}

export async function verifySnapshotReadonlyPermissions(releaseDir: string): Promise<boolean> {
  const files: string[] = [];
  const dirs: string[] = [];
  try {
    const rootInfo = await lstat(releaseDir);
    if (!rootInfo.isDirectory() || (rootInfo.mode & 0o222) !== 0) return false;
    const walkErr = await collectSnapshotEntries(releaseDir, "", files, dirs);
    if (walkErr !== null) return false;
    for (const rel of dirs) {
      if (((await lstat(join(releaseDir, rel))).mode & 0o222) !== 0) return false;
    }
    for (const rel of files) {
      if (((await lstat(join(releaseDir, rel))).mode & 0o222) !== 0) return false;
    }
    return true;
  } catch (err: unknown) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

export async function unlockTreeWritable(rootDir: string): Promise<void> {
  let rootInfo;
  try {
    rootInfo = await lstat(rootDir);
  } catch (err: unknown) {
    if (isEnoent(err)) return;
    throw err;
  }
  if (rootInfo.isSymbolicLink()) return;
  if (!rootInfo.isDirectory()) {
    await chmod(rootDir, 0o600);
    return;
  }
  await chmod(rootDir, 0o700);
  for (const name of await readdir(rootDir)) {
    await unlockTreeWritable(join(rootDir, name));
  }
}
