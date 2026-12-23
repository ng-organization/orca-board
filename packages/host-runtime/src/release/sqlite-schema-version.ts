import { resolve } from "node:path";
import { listPartFileNames } from "../files/part-modules.ts";

/** Last version of the server's built-in migration list. That list is closed: newer versions are files. */
const LAST_BUILT_IN_SCHEMA_VERSION = 19;

/** Same relative place in a checkout and in an installed release. */
const SERVER_MIGRATIONS_DIR = resolve(
  import.meta.dirname,
  "../../../../apps/server/src/adapters/sqlite/migrations",
);

/**
 * Latest schema version the server migrates to, read from the migration file names alone.
 * Wrongly numbered files are reported by the server's own loader, not here.
 */
export function readLatestSqliteSchemaVersion(migrationsDir: string = SERVER_MIGRATIONS_DIR): number {
  const versions = listPartFileNames(migrationsDir).flatMap((file) => {
    const digits = /^(\d{4})-.+\.part\.ts$/u.exec(file)?.[1];
    return digits === undefined ? [] : [Number(digits)];
  });
  return Math.max(LAST_BUILT_IN_SCHEMA_VERSION, ...versions);
}
