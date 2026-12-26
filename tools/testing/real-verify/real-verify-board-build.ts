import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const FINGERPRINT_DIRS: readonly string[] = ["apps/board", "packages/contract", "packages/i18n"];
const FINGERPRINT_FILES: readonly string[] = ["pnpm-lock.yaml"];
const SKIPPED_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules", "dist", ".vite-cache"]);
const BOARD_FINGERPRINT_FILE = ".build-fingerprint";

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
