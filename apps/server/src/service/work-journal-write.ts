import { contractParts, LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { scrubHomePaths, truncateUtf16Safe } from "../adapters/path-scrubber.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import {
  getWorkJournal,
  type JournalEntry,
  type JournalEntryDraft,
  type JournalEntryKind,
} from "../adapters/sqlite/sqlite-work-journal.ts";
import { getJournalMemory, type JournalListener } from "./work-journal-pending.ts";

const { JOURNAL_NOTE_MAX_LENGTH, JournalEntrySchema, isValidJournalId, mergedJournalId } =
  contractParts["work-groups/journal"].values;

type RecordEntryResult =
  | { readonly status: "recorded" | "duplicate"; readonly entry: JournalEntry }
  | { readonly status: "pending"; readonly entry: null };

export type TryRecordResult =
  | { readonly ok: true; readonly status: "recorded" | "duplicate"; readonly entry: JournalEntry }
  /** Never quotes the entry, which may hold a real machine name. */
  | { readonly ok: false; readonly reason: "invalid_entry" }
  | { readonly ok: false; readonly reason: "storage_failed"; readonly error: unknown };

/** What stands before the terminals in an id, for the kinds whose id has any. */
const ID_PREFIX = /^(?:wg-[0-9]+-[a-z0-9]{6}\/|(?:review|judge)\/(?:wg-[0-9]+-[a-z0-9]{6}\/)?)?/u;
const KINDS_WITHOUT_TERMINAL_IN_ID: ReadonlySet<JournalEntryKind> = new Set([
  "group_started", "merge_requested", "merge_ejected", "merge_timed_out", "merged", "pr_closed",
  "rework_reason", "mistake", "group_disbanded",
]);

type TerminalScoper = (text: string) => string;

/** Already carries a machine code, or is a request id, which stands where a terminal would in some ids. */
const SCOPED_OR_REQUEST_ID = /^(?:m[1-9][0-9]{0,5}:|[0-9a-f]{8}-[0-9a-f]{4}-)/u;

/**
 * Turns a leading `<machine name>/<terminal>` into `m2:<terminal>`, and a terminal without a machine,
 * which `herdr-core` gives for this one, into `m1:<terminal>`. An unknown name gets the local code in
 * front of it and keeps its slash, so the id and terminal patterns reject it.
 */
export function createTerminalScoper(store: StoragePort): TerminalScoper {
  // A machine that was set up again keeps its name but gets a new code: the latest one counts.
  const machines = store.listMachines().toSorted((left, right) =>
    Number(right.machineCode.slice(1)) - Number(left.machineCode.slice(1)));
  return (text) => {
    const machine = machines.find(({ lastHcName }) => lastHcName.length > 0 && text.startsWith(`${lastHcName}/`));
    if (machine !== undefined) return `${machine.machineCode}:${text.slice(machine.lastHcName.length + 1)}`;
    return SCOPED_OR_REQUEST_ID.test(text) ? text : `${LOCAL_MACHINE_CODE}:${text}`;
  };
}

function scopeJournalId(kind: JournalEntryKind, id: string, scope: TerminalScoper): string {
  if (KINDS_WITHOUT_TERMINAL_IN_ID.has(kind)) return id;
  if (kind === "lead_relaunched") return id.split("->").map(scope).join("->");
  const prefix = ID_PREFIX.exec(id)?.[0] ?? "";
  return `${prefix}${scope(id.slice(prefix.length))}`;
}

function cleanNote(note: string | null): string | null {
  const cleaned = truncateUtf16Safe(scrubHomePaths(note ?? ""), JOURNAL_NOTE_MAX_LENGTH);
  return cleaned.trim().length === 0 ? null : cleaned;
}

/** Stored times share one format, because SQLite compares them as text. */
function toUtc(iso: string | null): string | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : new Date(ms).toISOString();
}

function isConsistent(entry: JournalEntry): boolean {
  if (!isValidJournalId(entry.kind, entry.id)) return false;
  if ((entry.occurredAt === null) !== (entry.precision === "unknown")) return false;
  const isReport = entry.kind === "reported" || entry.kind === "report_label_only";
  if (isReport !== (entry.reportKind !== null)) return false;
  if (entry.kind !== "merged" && entry.kind !== "pr_closed") return true;
  return entry.repo !== null && entry.prNumber !== null && entry.id === mergedJournalId(entry.repo, entry.prNumber);
}

/** The entry as it will be stored, or `null` when it must not be. */
function prepareEntry(store: StoragePort, draft: JournalEntryDraft): JournalEntry | null {
  const scope = createTerminalScoper(store);
  const parsed = JournalEntrySchema.safeParse({
    ...draft,
    id: scopeJournalId(draft.kind, draft.id, scope),
    terminalId: draft.terminalId === null ? null : scope(draft.terminalId),
    occurredAt: toUtc(draft.occurredAt),
    recordedAt: new Date().toISOString(),
    note: cleanNote(draft.note),
  });
  return parsed.success && isConsistent(parsed.data) ? parsed.data : null;
}

const pendingKey = (draft: JournalEntryDraft): string => `${draft.kind} ${draft.id}`;

/** Records one entry, or says why not. Unlike `recordEntry` it does not keep the entry for later. */
export function tryRecordEntry(store: StoragePort, draft: JournalEntryDraft): TryRecordResult {
  const memory = getJournalMemory(store);
  let status: "recorded" | "duplicate";
  let entry: JournalEntry;
  try {
    const prepared = prepareEntry(store, draft);
    if (prepared === null) return { ok: false, reason: "invalid_entry" };
    const result = getWorkJournal(store).insert(prepared);
    status = result.inserted ? "recorded" : "duplicate";
    entry = result.entry;
  } catch (error: unknown) {
    return { ok: false, reason: "storage_failed", error };
  }
  memory.pending.delete(pendingKey(draft));
  if (status === "recorded") {
    for (const listener of memory.listeners) listener(entry);
  }
  return { ok: true, status, entry };
}

/**
 * Records something that has already happened. Never throws and never holds the caller up: an entry
 * that cannot be written now is kept with the store, counted in `unrecordedCount`, and tried again by
 * `retryPending`. Entries still waiting when the backend stops are left to the backfill.
 *
 * The id comes from the functions in `journal-schemas.ts`. The id and `terminalId` may name a terminal
 * as `<machine name>/<terminal>`; it is stored with the machine code.
 *
 * @public Later sub-issues of #1201 call it; the first one that does removes this line.
 */
export function recordEntry(store: StoragePort, entry: JournalEntryDraft): RecordEntryResult {
  const result = tryRecordEntry(store, entry);
  if (result.ok) return { status: result.status, entry: result.entry };
  getJournalMemory(store).pending.set(pendingKey(entry), entry);
  return { status: "pending", entry: null };
}

/** Tries every waiting entry once more; returns how many are no longer waiting. */
export function retryPending(store: StoragePort): number {
  const waiting = [...getJournalMemory(store).pending.values()];
  return waiting.filter((draft) => tryRecordEntry(store, draft).ok).length;
}

/** Calls `listener` for every newly stored entry, not for duplicates. It must not throw. Returns how to stop. */
export function onRecorded(store: StoragePort, listener: JournalListener): () => void {
  const { listeners } = getJournalMemory(store);
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
