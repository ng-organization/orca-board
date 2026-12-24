import type { DatabaseSync } from "node:sqlite";
import { contractParts, type ContractOutputs } from "@orca-board/contract";
import { z } from "zod";
import type { StoragePort } from "../sqlite-types.ts";

export type JournalEntry = ContractOutputs["journal"]["note"]["entry"];
/** What a caller hands over to be recorded; `recordedAt` is added on writing. */
export type JournalEntryDraft = Omit<JournalEntry, "recordedAt">;
export type JournalEntryKind = JournalEntry["kind"];

/**
 * The constants and checks of the journal's contract file. Read when used, never when a module loads:
 * the backend starts without any part file, and then nothing here is called.
 */
export const journalValues = (): (typeof contractParts)["work-groups/journal"]["values"] => contractParts["work-groups/journal"].values;

export interface JournalInsertResult {
  readonly inserted: boolean;
  /** The stored entry: the given one, or the one recorded earlier under the same kind and id. */
  readonly entry: JournalEntry;
}

export interface JournalQuery {
  readonly projectId?: string | undefined;
  readonly issue?: number | undefined;
  readonly groupIds?: readonly string[] | undefined;
  readonly kinds?: readonly JournalEntryKind[] | undefined;
  /** Both ends included. Compares the recording time of entries whose own time is unknown, as the order does. */
  readonly occurred?: { readonly from: string; readonly to: string } | undefined;
}

const IssueKeyRowSchema = z.object({ project_id: z.string(), issue: z.number() });

const placeholders = (values: readonly unknown[]): string => values.map(() => "?").join(", ");

const JournalColumnsSchema = z
  .object({
    kind: z.unknown(), id: z.unknown(), occurred_at: z.unknown(), precision: z.unknown(), recorded_at: z.unknown(),
    source: z.unknown(), project_id: z.unknown(), repo: z.unknown(), group_id: z.unknown(), issue: z.unknown(),
    role: z.unknown(), is_lead: z.number().nullable(), step: z.unknown(), terminal_id: z.unknown(), agent: z.unknown(),
    model: z.unknown(), report_kind: z.unknown(), pr_number: z.unknown(), commit_sha: z.unknown(), note: z.unknown(),
  })
  .transform((row) => ({
    kind: row.kind, id: row.id, occurredAt: row.occurred_at, precision: row.precision, recordedAt: row.recorded_at,
    source: row.source, projectId: row.project_id, repo: row.repo, groupId: row.group_id, issue: row.issue,
    role: row.role, isLead: row.is_lead === null ? null : row.is_lead === 1, step: row.step, terminalId: row.terminal_id,
    agent: row.agent, model: row.model, reportKind: row.report_kind, prNumber: row.pr_number, commit: row.commit_sha,
    note: row.note,
  }));

const readRow = (row: unknown): JournalEntry => journalValues().JournalEntrySchema.parse(JournalColumnsSchema.parse(row));

/**
 * Issues that may be unfinished, of the given project and with a record of the given group. It only
 * spares reading the finished ones, whose number keeps growing. `computeIssueProgress` decides, so
 * this may select too many issues but must not miss one. It leaves out two kinds only:
 *
 * - merged or reported done by the lead, with nothing that takes the issue up again since;
 * - every group with a record of it disbanded, with nothing but traces since the first of them went.
 */
const POSSIBLY_OPEN_SQL = `
  WITH disbanded AS (
    SELECT group_id, MIN(COALESCE(occurred_at, recorded_at)) AS at
    FROM work_journal WHERE kind = 'group_disbanded' GROUP BY group_id
  )
  SELECT journal.project_id, journal.issue
  FROM work_journal AS journal LEFT JOIN disbanded ON disbanded.group_id = journal.group_id
  WHERE journal.issue IS NOT NULL
    AND (?1 IS NULL OR journal.project_id = ?1)
    AND (?2 IS NULL OR (journal.project_id, journal.issue) IN
      (SELECT project_id, issue FROM work_journal WHERE group_id = ?2 AND issue IS NOT NULL))
  GROUP BY journal.project_id, journal.issue
  HAVING COALESCE(MAX(CASE
      WHEN journal.kind IN ('group_started', 'handed_over', 'merge_requested', 'merge_ejected', 'pr_closed')
        OR (journal.kind = 'role_started' AND journal.step IS NOT NULL)
      THEN COALESCE(journal.occurred_at, journal.recorded_at) END), '')
    >= COALESCE(MAX(CASE
      WHEN journal.kind = 'merged'
        OR (journal.kind = 'reported' AND journal.report_kind = 'done' AND journal.is_lead = 1)
      THEN COALESCE(journal.occurred_at, journal.recorded_at) END), '')
    AND NOT (
      COUNT(*) = COUNT(disbanded.group_id)
      AND COALESCE(MAX(CASE
        WHEN journal.kind NOT IN ('role_ended', 'lead_relaunched', 'report_label_only', 'reported', 'rework_reason', 'mistake')
        THEN COALESCE(journal.occurred_at, journal.recorded_at) END), '') < MIN(disbanded.at)
    )
`;

const INSERT_SQL = `
  INSERT INTO work_journal (
    kind, id, occurred_at, precision, recorded_at, source, project_id, repo, group_id, issue,
    role, is_lead, step, terminal_id, agent, model, report_kind, pr_number, commit_sha, note
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (kind, id) DO NOTHING
`;

/** Appends to and reads the `work_journal` table; entries are never changed or deleted. */
export class SqliteWorkJournal {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Throws when the database cannot be written. */
  insert(entry: JournalEntry): JournalInsertResult {
    const { changes } = this.db.prepare(INSERT_SQL).run(
      entry.kind, entry.id, entry.occurredAt, entry.precision, entry.recordedAt, entry.source, entry.projectId,
      entry.repo, entry.groupId, entry.issue, entry.role, entry.isLead === null ? null : Number(entry.isLead), entry.step,
      entry.terminalId, entry.agent, entry.model, entry.reportKind, entry.prNumber, entry.commit, entry.note,
    );
    if (Number(changes) > 0) return { inserted: true, entry };
    const stored = this.db.prepare("SELECT * FROM work_journal WHERE kind = ? AND id = ?").get(entry.kind, entry.id);
    return { inserted: false, entry: readRow(stored) };
  }

  /** Ordered by when it happened, using the recording time where that is unknown. */
  list(query: JournalQuery): readonly JournalEntry[] {
    const conditions: string[] = [];
    const values: (string | number)[] = [];
    const where = (condition: string, ...bound: readonly (string | number)[]): void => {
      conditions.push(condition);
      values.push(...bound);
    };
    if (query.projectId !== undefined) where("project_id = ?", query.projectId);
    if (query.issue !== undefined) where("issue = ?", query.issue);
    if (query.groupIds !== undefined) where(`group_id IN (${placeholders(query.groupIds)})`, ...query.groupIds);
    if (query.kinds !== undefined) where(`kind IN (${placeholders(query.kinds)})`, ...query.kinds);
    if (query.occurred !== undefined) where("COALESCE(occurred_at, recorded_at) BETWEEN ? AND ?", query.occurred.from, query.occurred.to);
    const filter = conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;
    return this.db
      .prepare(`SELECT * FROM work_journal ${filter} ORDER BY COALESCE(occurred_at, recorded_at), recorded_at, seq`)
      .all(...values)
      .map(readRow);
  }

  /**
   * Every entry, of every group, of each issue that may be unfinished, one list per issue. Finished
   * issues are mostly left out. A group filter picks the issues it has a record of.
   */
  listPossiblyOpen(filter: { readonly projectId?: string | undefined; readonly groupId?: string | undefined }): readonly (readonly JournalEntry[])[] {
    return this.db
      .prepare(POSSIBLY_OPEN_SQL)
      .all(filter.projectId ?? null, filter.groupId ?? null)
      .map((row) => {
        const { project_id: projectId, issue } = IssueKeyRowSchema.parse(row);
        return this.list({ projectId, issue });
      });
  }
}

/**
 * Journals by store. Kept beside `StoragePort` instead of on it, because that interface is handed to
 * the code that decides what happens next, which must not read the journal.
 */
const journals = new WeakMap<StoragePort, SqliteWorkJournal>();

export function attachWorkJournal(store: StoragePort, db: DatabaseSync): void {
  journals.set(store, new SqliteWorkJournal(db));
}

export function getWorkJournal(store: StoragePort): SqliteWorkJournal {
  const journal = journals.get(store);
  if (journal === undefined) throw new Error("this store has no work journal");
  return journal;
}
