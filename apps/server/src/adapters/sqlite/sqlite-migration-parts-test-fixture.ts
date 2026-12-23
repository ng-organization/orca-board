import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import * as hostRuntime from "@orca-board/host-runtime";
import { z } from "zod";
import type { SqliteMigration } from "./sqlite-migration-list.ts";

const PARTS_MODULE_PATH = join(import.meta.dirname, "sqlite-migration-parts.ts");

const MigrationListSchema = z.array(z.object({
  version: z.number().int(),
  name: z.string(),
  up: z.custom<SqliteMigration["up"]>((value) => typeof value === "function"),
}));

type UnknownFunction = (...args: readonly unknown[]) => unknown;

function isFunction(value: unknown): value is UnknownFunction {
  return typeof value === "function";
}

function readFunction(owner: object, name: string, from: string): UnknownFunction {
  const value: unknown = Reflect.get(owner, name);
  if (!isFunction(value)) throw new Error(`${from} does not export ${name}`);
  return value;
}

/** Imports a repository file by path at run time, so callers type-check and lint before it exists. */
export async function importByPath(filePath: string): Promise<object> {
  const loaded: unknown = await import(/* @vite-ignore */ filePath);
  return z.custom<object>((value) => typeof value === "object" && value !== null).parse(loaded);
}

/** The loader itself must be synchronous: a returned promise fails the list schema. */
export async function loadSqliteMigrations(options: {
  readonly legacy: readonly SqliteMigration[];
  readonly dir: string;
}): Promise<readonly SqliteMigration[]> {
  const load = readFunction(await importByPath(PARTS_MODULE_PATH), "loadSqliteMigrations", PARTS_MODULE_PATH);
  return MigrationListSchema.parse(load(options));
}

export function readLatestSqliteSchemaVersion(migrationsDir?: string): number {
  const read = readFunction(hostRuntime, "readLatestSqliteSchemaVersion", "@orca-board/host-runtime");
  return z.number().int().parse(migrationsDir === undefined ? read() : read(migrationsDir));
}

export function partFileName(version: number, name: string): string {
  return `${String(version).padStart(4, "0")}-${name}.part.ts`;
}

/** Source of one migration part; `upBody` runs with `db` in scope. */
export function partSource(name: string, upBody: string, definedIn = pathToFileURL(PARTS_MODULE_PATH).href): string {
  return [
    `import { defineSqliteMigration } from ${JSON.stringify(definedIn)};`,
    "export const part = defineSqliteMigration({",
    `  name: ${JSON.stringify(name)},`,
    `  up(db) { ${upBody} },`,
    "});",
    "",
  ].join("\n");
}

export function createTableBody(table: string): string {
  return `db.exec("CREATE TABLE ${table} (id INTEGER PRIMARY KEY) STRICT");`;
}

/** Writes a throwaway migrations folder outside the repository; the caller removes `root`. */
export function makePartsDir(files: Readonly<Record<string, string>>): { readonly root: string; readonly dir: string } {
  const root = mkdtempSync(join(tmpdir(), "orca-migration-parts-"));
  const dir = join(root, "migrations");
  mkdirSync(dir);
  writeFileSync(join(root, "package.json"), '{"type":"module"}\n', "utf8");
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), source, "utf8");
  }
  return { root, dir };
}
