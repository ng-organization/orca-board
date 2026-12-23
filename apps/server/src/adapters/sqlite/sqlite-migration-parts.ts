import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { listPartFileNames } from "@orca-board/host-runtime";
import { z } from "zod";
import type { SqliteMigration } from "./sqlite-migration-list.ts";

interface SqliteMigrationPart {
  readonly name: string;
  readonly up: (db: DatabaseSync) => void;
}

/** `<four-digit version>-<name>.part.ts`; `readLatestSqliteSchemaVersion` in host-runtime reads the same names. */
const MIGRATION_FILE_NAME = /^(\d{4})-.+\.part\.ts$/u;

const MigrationModuleSchema = z.object({
  part: z.object({
    name: z.string().min(1),
    up: z.custom<SqliteMigrationPart["up"]>((value) => typeof value === "function", "expected a function"),
  }),
});

/** Synchronous, so that `SQLITE_MIGRATIONS` stays a plain constant. */
const requirePart = createRequire(import.meta.url);

/**
 * Defines one migration. Its version is the number in the file name, never written in the file.
 * @public Only migration files import it, and those are found by name.
 */
export function defineSqliteMigration(part: SqliteMigrationPart): SqliteMigrationPart {
  return part;
}

function readFileVersion(file: string): number | null {
  const digits = MIGRATION_FILE_NAME.exec(file)?.[1];
  return digits === undefined ? null : Number(digits);
}

function describeWrongVersion(
  file: string,
  version: number | null,
  expected: number,
  lastLegacy: number,
  previousFile: string | undefined,
): string {
  if (version === null) return `${file} does not start with a four-digit version`;
  if (version > expected) return `${file} skips a version`;
  if (version <= lastLegacy || previousFile === undefined) return `${file} reuses a version of the built-in list`;
  return `${file} has the same version as ${previousFile}`;
}

/** Pairs every file with its version, or throws unless the versions continue `lastLegacy` one by one. */
function numberMigrationFiles(
  files: readonly string[],
  lastLegacy: number,
  dir: string,
): readonly { readonly file: string; readonly version: number }[] {
  const used = new Set(files.map(readFileVersion));
  let free = lastLegacy + 1;
  while (used.has(free)) free += 1;

  return files.map((file, index) => {
    const version = readFileVersion(file);
    const expected = lastLegacy + 1 + index;
    if (version === expected) return { file, version };
    const problem = describeWrongVersion(file, version, expected, lastLegacy, files[index - 1]);
    throw new Error(
      `Invalid SQLite migration file: ${problem}. Rename the one that is not merged yet to version ${String(free).padStart(4, "0")} (in ${dir})`,
    );
  });
}

function loadMigrationPart(dir: string, file: string): SqliteMigrationPart {
  try {
    const loaded: unknown = requirePart(join(dir, file));
    return MigrationModuleSchema.parse(loaded).part;
  } catch (err: unknown) {
    throw new Error(
      `Failed to load SQLite migration file ${file}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/**
 * Appends the migration files directly inside `dir` to `legacy`, ordered by version.
 * A missing `dir` counts as empty. Throws, naming the file, when a version or a file's `part` is wrong.
 */
export function loadSqliteMigrations(options: {
  readonly legacy: readonly SqliteMigration[];
  readonly dir: string;
}): readonly SqliteMigration[] {
  const { legacy, dir } = options;
  const files = numberMigrationFiles(listPartFileNames(dir), legacy.at(-1)?.version ?? 0, dir);
  return [...legacy, ...files.map(({ file, version }) => ({ version, ...loadMigrationPart(dir, file) }))];
}
