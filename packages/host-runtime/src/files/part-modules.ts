import { existsSync, readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PART_FILE_SUFFIX = ".part.ts";

/**
 * Same filter as `isExcludedFromReleaseCopy` in tools/release/packaging/staging.ts: a part the
 * release archive leaves out must not load from a checkout either.
 */
const EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules", "dist", "coverage", "testing"]);
const TEST_OR_FIXTURE_FILE_NAME = /\.test\.|-test-fixture\.|\.(?:integration|e2e)-helper\./u;

export interface LoadedPartModule {
  /** Path relative to the scanned directory, always separated by `/`. */
  readonly file: string;
  readonly module: unknown;
}

function isPartFileName(name: string): boolean {
  return name.endsWith(PART_FILE_SUFFIX) && !TEST_OR_FIXTURE_FILE_NAME.test(name);
}

/** Names of the `*.part.ts` files directly inside `dir`, sorted. A missing `dir` counts as empty. */
export function listPartFileNames(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isPartFileName(entry.name))
    .map((entry) => entry.name)
    .sort();
}

async function findPartFiles(rootDir: string, relativeDir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(rootDir, relativeDir), { withFileTypes: true })) {
    const relativePath = `${relativeDir}${entry.name}`;
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIR_NAMES.has(entry.name)) found.push(...await findPartFiles(rootDir, `${relativePath}/`));
    } else if (entry.isFile() && isPartFileName(entry.name)) {
      found.push(relativePath);
    }
  }
  return found;
}

/**
 * Finds every `*.part.ts` under `dir` and imports them one by one, ordered by relative path.
 * Rejects when `dir` does not exist, or naming the file when one fails to load.
 */
export async function loadPartModules(dir: string): Promise<readonly LoadedPartModule[]> {
  const loaded: LoadedPartModule[] = [];
  for (const file of (await findPartFiles(dir, "")).sort()) {
    try {
      const module: unknown = await import(pathToFileURL(join(dir, file)).href);
      loaded.push({ file, module });
    } catch (err: unknown) {
      throw new Error(`Failed to load part file ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }
  return loaded;
}
