import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** Board front-end inputs: directories walked recursively, and single files, relative to the repo root. */
const FINGERPRINT_DIRS: readonly string[] = ["apps/board", "packages/contract", "packages/i18n"];
const FINGERPRINT_FILES: readonly string[] = ["pnpm-lock.yaml"];
const SKIPPED_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules", "dist", ".vite-cache"]);
export const BOARD_FINGERPRINT_FILE = ".build-fingerprint";

async function collectFiles(dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIR_NAMES.has(entry.name)) {
        await collectFiles(full, out);
      }
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

/** sha256 over each input file's relative path, size and mtime; any edit, add or delete changes it. */
export async function computeBoardInputFingerprint(repoRoot: string): Promise<string> {
  const files: string[] = [];
  for (const dir of FINGERPRINT_DIRS) {
    await collectFiles(join(repoRoot, dir), files);
  }
  for (const file of FINGERPRINT_FILES) {
    files.push(join(repoRoot, file));
  }
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    const info = await stat(file);
    hash.update(`${relative(repoRoot, file).split(sep).join("/")}\0${String(info.size)}\0${String(info.mtimeMs)}\n`);
  }
  return hash.digest("hex");
}

async function readTextOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Runs `build` unless `boardDistDir` already holds an `index.html` built from the same inputs
 * (fingerprint stored inside the dist dir, so `--clean` of the instance removes it too).
 * Returns whether a build ran.
 */
export async function buildBoardUnlessFresh(params: {
  readonly repoRoot: string;
  readonly boardDistDir: string;
  readonly build: () => Promise<void>;
}): Promise<boolean> {
  const fingerprint = await computeBoardInputFingerprint(params.repoRoot);
  const fingerprintPath = join(params.boardDistDir, BOARD_FINGERPRINT_FILE);
  const hasIndex = (await readTextOrNull(join(params.boardDistDir, "index.html"))) !== null;
  if (hasIndex && (await readTextOrNull(fingerprintPath)) === fingerprint) {
    return false;
  }
  await params.build();
  await writeFile(fingerprintPath, fingerprint, "utf8");
  return true;
}
