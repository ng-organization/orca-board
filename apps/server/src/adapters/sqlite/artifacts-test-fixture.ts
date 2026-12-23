import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { openMigratedSqliteDb } from "../sqlite-storage-core.ts";
import { importByPath } from "./sqlite-migration-parts-test-fixture.ts";

const REPO_MODULE_PATH = join(import.meta.dirname, "sqlite-artifacts.ts");

const PlacedBySchema = z.union([
  z.strictObject({ kind: z.enum(["work_group", "coordinator", "standalone_agent"]), id: z.string() }),
  z.strictObject({ kind: z.literal("local_command") }),
]);

/** Strict on purpose: a record that comes back with a missing or an extra key fails here. */
export const ArtifactRecordSchema = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{32}$/u),
  projectId: z.string(),
  issue: z.number().int(),
  title: z.string(),
  note: z.string().nullable(),
  kind: z.enum(["images", "html"]),
  placedBy: PlacedBySchema,
  placedByAgentId: z.string().nullable(),
  placedAt: z.iso.datetime(),
  files: z.array(z.strictObject({
    originalName: z.string(), mimeType: z.string(), sizeBytes: z.number().int(),
    width: z.number().int().nullable(), height: z.number().int().nullable(), sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  })),
  cleared: z.strictObject({ at: z.iso.datetime(), reason: z.enum(["expired", "deleted", "missing"]) }).nullable(),
});
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;
type Cleared = NonNullable<ArtifactRecord["cleared"]>;

export interface ArtifactRepo {
  insert(record: ArtifactRecord): { readonly inserted: boolean; readonly record: ArtifactRecord };
  get(id: string): ArtifactRecord | null;
  list(filter: { readonly projectId: string; readonly issue?: number }): readonly ArtifactRecord[];
  markCleared(id: string, cleared: Cleared): boolean;
  listPlacedBefore(placedAtIso: string): readonly ArtifactRecord[];
  sumLiveBytes(): number;
}

const RepoModuleSchema = z.object({
  SqliteArtifactRepo: z.custom<new (db: DatabaseSync) => ArtifactRepo>((value) => typeof value === "function", "expected a class"),
});

export const PROJECT_ID = "repo:0123456789abcdef";
export const PLACED_AT = "2026-12-01T08:00:00.000Z";

export function newArtifactId(): string {
  return randomBytes(16).toString("hex");
}

export function sampleFile(overrides: Partial<ArtifactRecord["files"][number]> = {}): ArtifactRecord["files"][number] {
  return { originalName: "one.png", mimeType: "image/png", sizeBytes: 100, width: 1290, height: 2796, sha256: "a".repeat(64), ...overrides };
}

export function sampleRecord(overrides: Partial<ArtifactRecord> = {}): ArtifactRecord {
  return {
    id: newArtifactId(), projectId: PROJECT_ID, issue: 1205, title: "Sample", note: null, kind: "images",
    placedBy: { kind: "work_group", id: "m1:wg-1205-a1b2c3" }, placedByAgentId: "m1:agent-1",
    placedAt: PLACED_AT, files: [sampleFile()], cleared: null, ...overrides,
  };
}

/** Opens a database with the server's own migrations, so the table under test is the one that ships. */
export async function openArtifactRepo(dbFile = ":memory:"): Promise<{ readonly db: DatabaseSync; readonly repo: ArtifactRepo }> {
  const { SqliteArtifactRepo } = RepoModuleSchema.parse({ ...(await importByPath(REPO_MODULE_PATH)) });
  const { db } = openMigratedSqliteDb({ dbFile, backupsDir: join(dirname(dbFile), "backups") });
  return { db, repo: new SqliteArtifactRepo(db) };
}
