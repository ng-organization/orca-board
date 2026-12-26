import { resolve } from "node:path";
import { listPartFileNames } from "./part-modules.ts";

const LAST_BUILT_IN_SCHEMA_VERSION = 19;

const SERVER_MIGRATIONS_DIR = resolve(
  import.meta.dirname,
  "../../../../apps/server/src/adapters/sqlite/migrations",
);

export function readLatestSqliteSchemaVersion(migrationsDir: string = SERVER_MIGRATIONS_DIR): number {
  const versions = listPartFileNames(migrationsDir).flatMap((file) => {
    const digits = /^(\d{4})-.+\.part\.ts$/u.exec(file)?.[1];
    return digits === undefined ? [] : [Number(digits)];
  });
  return Math.max(LAST_BUILT_IN_SCHEMA_VERSION, ...versions);
}
