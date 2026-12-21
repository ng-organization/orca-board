import type { DatabaseSync } from "node:sqlite";
import {
  LocalProjectIdSchema,
  MachineCodeSchema,
  RemoteRepoProjectIdSchema,
  type MachineCode,
  type ProjectSummary,
} from "@orca-board/contract";
import { z } from "zod";

export type PersistedProjectSummary = Extract<
  ProjectSummary,
  { readonly kind: "remote_repo" | "local" }
>;

export interface StoredProjectResolutionEntry {
  readonly machineCode: MachineCode;
  readonly cwd: string;
  readonly project: PersistedProjectSummary;
  readonly normalizedRemote: string | null;
  readonly updatedAt: string;
}

export interface UpsertProjectResolutionEntryInput {
  readonly machineCode: MachineCode;
  readonly cwd: string;
  readonly project: PersistedProjectSummary;
  readonly normalizedRemote: string | null;
  readonly updatedAt: string;
}

const ProjectCacheRowSchema = z.object({
  machine_code: MachineCodeSchema,
  cwd: z.string().min(1),
  project_id: z.string().min(1),
  project_kind: z.enum(["remote_repo", "local"]),
  project_name: z.string().min(1).max(200),
  normalized_remote: z.string().nullable(),
  updated_at: z.string().min(1),
});

function parsePersistedProject(
  row: z.infer<typeof ProjectCacheRowSchema>,
): PersistedProjectSummary | null {
  if (row.project_kind === "remote_repo") {
    const id = RemoteRepoProjectIdSchema.safeParse(row.project_id);
    if (!id.success) return null;
    return {
      kind: "remote_repo",
      id: id.data,
      machineCode: null,
      name: row.project_name,
    };
  }
  const id = LocalProjectIdSchema.safeParse(row.project_id);
  if (!id.success) return null;
  return {
    kind: "local",
    id: id.data,
    machineCode: row.machine_code,
    name: row.project_name,
  };
}

function mapProjectCacheRow(raw: unknown): StoredProjectResolutionEntry | null {
  const parsed = ProjectCacheRowSchema.safeParse(raw);
  if (!parsed.success) return null;
  const project = parsePersistedProject(parsed.data);
  if (project === null) return null;
  return {
    machineCode: parsed.data.machine_code,
    cwd: parsed.data.cwd,
    project,
    normalizedRemote: parsed.data.normalized_remote,
    updatedAt: parsed.data.updated_at,
  };
}

export class SqliteProjectCacheRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  list(): readonly StoredProjectResolutionEntry[] {
    const rows = this.db
      .prepare(
        "SELECT machine_code, cwd, project_id, project_kind, project_name, normalized_remote, updated_at FROM project_resolution_cache ORDER BY machine_code ASC, cwd ASC",
      )
      .all();
    const entries: StoredProjectResolutionEntry[] = [];
    for (const raw of rows) {
      const mapped = mapProjectCacheRow(raw);
      if (mapped !== null) entries.push(mapped);
    }
    return entries;
  }

  upsert(input: UpsertProjectResolutionEntryInput): void {
    this.db
      .prepare(`
        INSERT INTO project_resolution_cache (
          machine_code, cwd, project_id, project_kind, project_name,
          normalized_remote, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(machine_code, cwd) DO UPDATE SET
          project_id = excluded.project_id,
          project_kind = excluded.project_kind,
          project_name = excluded.project_name,
          normalized_remote = excluded.normalized_remote,
          updated_at = excluded.updated_at
      `)
      .run(
        input.machineCode,
        input.cwd,
        input.project.id,
        input.project.kind,
        input.project.name,
        input.normalizedRemote,
        input.updatedAt,
      );
  }

  delete(machineCode: MachineCode, cwd: string): void {
    this.db
      .prepare(
        "DELETE FROM project_resolution_cache WHERE machine_code = ? AND cwd = ?",
      )
      .run(machineCode, cwd);
  }

  deleteForMachine(machineCode: MachineCode): void {
    this.db
      .prepare("DELETE FROM project_resolution_cache WHERE machine_code = ?")
      .run(machineCode);
  }
}
