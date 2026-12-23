import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import type { ContractPartModule } from "./contract-part.ts";

const PART_FILE_SUFFIX = ".part.ts";

/**
 * Same filter as `isExcludedFromReleaseCopy` in tools/release/packaging/staging.ts: a part the release
 * archive leaves out must not load from a checkout either. part-modules.bundled.ts repeats it as globs.
 */
const EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules", "dist", "coverage", "testing"]);
const TEST_OR_FIXTURE_FILE_NAME = /\.test\.|-test-fixture\.|\.(?:integration|e2e)-helper\./u;

const requireModule = createRequire(join(import.meta.dirname, "part-modules.node.ts"));

function findPartFiles(srcDir: string): readonly string[] {
  const featureDirs = readdirSync(srcDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !EXCLUDED_DIR_NAMES.has(entry.name));
  return featureDirs
    .flatMap((dir) =>
      readdirSync(join(srcDir, dir.name), { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(PART_FILE_SUFFIX) && !TEST_OR_FIXTURE_FILE_NAME.test(entry.name))
        .map((entry) => `${dir.name}/${entry.name}`),
    )
    .sort();
}

function loadPartModule(srcDir: string, file: string): ContractPartModule {
  try {
    const module: unknown = requireModule(join(srcDir, file));
    return { file, module };
  } catch (err: unknown) {
    throw new Error(`Failed to load contract part ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/**
 * Loads every `<feature>/<name>.part.ts` under `srcDir`, ordered by relative path; other depths are not looked at.
 * Synchronous on purpose: this package is also loaded through `require()`, which rejects top-level await.
 */
export function loadContractPartModules(srcDir: string): readonly ContractPartModule[] {
  const absoluteDir = resolve(srcDir);
  return findPartFiles(absoluteDir).map((file) => loadPartModule(absoluteDir, file));
}

export const contractPartModules: readonly ContractPartModule[] = loadContractPartModules(resolve(import.meta.dirname, ".."));
