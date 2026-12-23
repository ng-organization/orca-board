import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { IsoTimestampSchema, parseJson } from "@orca-board/contract";
import { z } from "zod";

const FileSchema = z.object({
  originalName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  sha256: z.string(),
});

const PlacedBySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["work_group", "coordinator", "standalone_agent"]), id: z.string() }),
  z.object({ kind: z.literal("local_command") }),
]);

const ClearReasonSchema = z.enum(["expired", "deleted", "missing"]);

const RowSchema = z.object({
  artifact_id: z.string(),
  project_id: z.string(),
  issue: z.number().int(),
  title: z.string(),
  note: z.string().nullable(),
  kind: z.enum(["images", "html"]),
  placed_by_kind: z.string(),
  placed_by_id: z.string(),
  placed_by_agent_id: z.string().nullable(),
  placed_at: IsoTimestampSchema,
  files_json: z.string(),
  cleared_at: IsoTimestampSchema.nullable(),
  cleared_reason: ClearReasonSchema.nullable(),
});

const SumRowSchema = z.object({ total: z.number().int().nonnegative() });

export type ArtifactFile = z.infer<typeof FileSchema>;
export type ArtifactClearReason = z.infer<typeof ClearReasonSchema>;

interface ArtifactCleared {
  readonly at: string;
  readonly reason: ArtifactClearReason;
}

export interface ArtifactRecord {
  readonly id: string;
  readonly projectId: string;
  readonly issue: number;
  readonly title: string;
  readonly note: string | null;
  readonly kind: "images" | "html";
  /** Part of the duplicate key; a restarted role of the same work group places as the same one. */
  readonly placedBy: z.infer<typeof PlacedBySchema>;
  /** The one agent that placed it; recorded only. */
  readonly placedByAgentId: string | null;
  readonly placedAt: string;
  readonly files: readonly ArtifactFile[];
  readonly cleared: ArtifactCleared | null;
}

const COLUMNS =
  "artifact_id, project_id, issue, title, note, kind, placed_by_kind, placed_by_id, placed_by_agent_id, placed_at, files_json, cleared_at, cleared_reason";

function mapRow(raw: unknown): ArtifactRecord {
  const row = RowSchema.parse(raw);
  return {
    id: row.artifact_id,
    projectId: row.project_id,
    issue: row.issue,
    title: row.title,
    note: row.note,
    kind: row.kind,
    placedBy: PlacedBySchema.parse({ kind: row.placed_by_kind, id: row.placed_by_id }),
    placedByAgentId: row.placed_by_agent_id,
    placedAt: row.placed_at,
    files: parseJson(row.files_json, z.array(FileSchema)),
    cleared: row.cleared_at === null || row.cleared_reason === null ? null : { at: row.cleared_at, reason: row.cleared_reason },
  };
}

/** The columns of the unique index. */
function duplicateKey(record: ArtifactRecord): Record<string, SQLInputValue> {
  return {
    projectId: record.projectId,
    issue: record.issue,
    placedByKind: record.placedBy.kind,
    placedById: record.placedBy.kind === "local_command" ? "" : record.placedBy.id,
    title: record.title,
    note: record.note,
    contentKey: JSON.stringify(record.files.map((file) => file.sha256)),
  };
}

export class SqliteArtifactRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** A live record with the same duplicate key wins: nothing is written and that record is returned. */
  insert(record: ArtifactRecord): { readonly inserted: boolean; readonly record: ArtifactRecord } {
    const key = duplicateKey(record);
    const { changes } = this.db
      .prepare(
        `INSERT INTO artifacts (artifact_id, project_id, issue, title, note, kind, placed_by_kind, placed_by_id, placed_by_agent_id, placed_at, files_json, content_key, size_bytes, cleared_at, cleared_reason)
         VALUES (:id, :projectId, :issue, :title, :note, :kind, :placedByKind, :placedById, :placedByAgentId, :placedAt, :filesJson, :contentKey, :sizeBytes, :clearedAt, :clearedReason)
         ON CONFLICT DO NOTHING`,
      )
      .run({
        ...key,
        id: record.id,
        kind: record.kind,
        placedByAgentId: record.placedByAgentId,
        placedAt: record.placedAt,
        filesJson: JSON.stringify(record.files),
        sizeBytes: record.files.reduce((sum, file) => sum + file.sizeBytes, 0),
        clearedAt: record.cleared?.at ?? null,
        clearedReason: record.cleared?.reason ?? null,
      });
    if (Number(changes) > 0) return { inserted: true, record };
    const existing = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM artifacts WHERE cleared_at IS NULL AND project_id = :projectId AND issue = :issue
         AND placed_by_kind = :placedByKind AND placed_by_id = :placedById AND title = :title
         AND IFNULL(note, '') = IFNULL(:note, '') AND content_key = :contentKey`,
      )
      .get(key);
    if (existing === undefined) throw new Error(`artifact ${record.id} was not inserted and has no live duplicate`);
    return { inserted: false, record: mapRow(existing) };
  }

  get(id: string): ArtifactRecord | null {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM artifacts WHERE artifact_id = ?`).get(id);
    return row === undefined ? null : mapRow(row);
  }

  /** Newest first, cleared records included. */
  list(filter: { readonly projectId: string; readonly issue?: number }): readonly ArtifactRecord[] {
    const issue = filter.issue ?? null;
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM artifacts WHERE project_id = ? AND (? IS NULL OR issue = ?) ORDER BY placed_at DESC, artifact_id`,
      )
      .all(filter.projectId, issue, issue)
      .map(mapRow);
  }

  /** False when there is no such record or it is already cleared; the first reason stays. */
  markCleared(id: string, cleared: ArtifactCleared): boolean {
    const { changes } = this.db
      .prepare("UPDATE artifacts SET cleared_at = ?, cleared_reason = ? WHERE artifact_id = ? AND cleared_at IS NULL")
      .run(cleared.at, cleared.reason, id);
    return Number(changes) > 0;
  }

  /** Live records placed at or before the given ISO time. */
  listPlacedBefore(placedAtIso: string): readonly ArtifactRecord[] {
    return this.db
      .prepare(`SELECT ${COLUMNS} FROM artifacts WHERE cleared_at IS NULL AND placed_at <= ? ORDER BY placed_at, artifact_id`)
      .all(placedAtIso)
      .map(mapRow);
  }

  sumLiveBytes(): number {
    const row = this.db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM artifacts WHERE cleared_at IS NULL").get();
    return SumRowSchema.parse(row).total;
  }
}

/** Kept here and not on the storage itself, so that holding a `StoragePort` does not hand out artifact records. */
const repos = new WeakMap<object, SqliteArtifactRepo>();

/** Called once by the storage as it opens, so artifacts share its connection. */
export function attachArtifacts(storage: object, db: DatabaseSync): void {
  repos.set(storage, new SqliteArtifactRepo(db));
}

export function artifactRepoOf(storage: object): SqliteArtifactRepo {
  const repo = repos.get(storage);
  if (repo === undefined) throw new Error("this storage was not opened with artifact records");
  return repo;
}
