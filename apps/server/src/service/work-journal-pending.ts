import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { JournalEntry, JournalEntryDraft } from "../adapters/sqlite/sqlite-work-journal.ts";

export type JournalListener = (entry: JournalEntry) => void;

interface JournalMemory {
  /** Entries that could not be written yet, by kind and id. They may hold real machine names: never log them. */
  readonly pending: Map<string, JournalEntryDraft>;
  readonly listeners: Set<JournalListener>;
}

const memories = new WeakMap<StoragePort, JournalMemory>();

/** One per store, so that every caller sees the same entries waiting. */
export function getJournalMemory(store: StoragePort): JournalMemory {
  const existing = memories.get(store);
  if (existing !== undefined) return existing;
  const created: JournalMemory = { pending: new Map(), listeners: new Set() };
  memories.set(store, created);
  return created;
}

export function countUnrecorded(store: StoragePort): number {
  return getJournalMemory(store).pending.size;
}
