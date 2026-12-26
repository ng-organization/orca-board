import {
  DispatchInboxDocSchema,
  WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID,
  WORK_GROUP_DISPATCH_INBOX_DOC_NAME,
  WorkGroupInboxDocSchema,
  workGroupInboxDocName,
  type WorkGroupInboxEntry,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { InboxGroupId } from "./work-group-asks-read.ts";
import { casUpdateDoc } from "./work-group-doc-cas.ts";

export interface AnswerStoreDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
}

export type InboxAnswer = NonNullable<WorkGroupInboxEntry["answer"]>;
export type InboxPending = NonNullable<WorkGroupInboxEntry["pending"]>;
export type InboxUnsent = NonNullable<WorkGroupInboxEntry["unsent"]>;
export type InboxCheck = NonNullable<WorkGroupInboxEntry["check"]>;

function stripEntryFields(
  entry: WorkGroupInboxEntry,
  keys: readonly ("pending" | "unsent" | "check")[],
): WorkGroupInboxEntry {
  const copy = { ...entry };
  for (const key of keys) {
    if (key === "pending") delete copy.pending;
    else if (key === "unsent") delete copy.unsent;
    else delete copy.check;
  }
  return copy;
}

function mutateInboxEntries<Result>(
  deps: AnswerStoreDeps,
  groupId: InboxGroupId,
  transform: (entries: readonly WorkGroupInboxEntry[]) => {
    readonly entries: WorkGroupInboxEntry[];
    readonly shouldWrite: boolean;
    readonly result: Result;
  },
): Promise<Result> {
  const { herdrClient, herdrDispatch } = deps;
  const run = <Doc extends { readonly entries: readonly WorkGroupInboxEntry[] }>(
    current: Doc | null,
    withEntries: (doc: Doc, entries: WorkGroupInboxEntry[]) => Doc,
  ) => {
    if (current === null) {
      const empty = transform([]);
      return { nextDoc: current, shouldWrite: false, result: empty.result };
    }
    const next = transform(current.entries);
    return {
      nextDoc: next.shouldWrite ? withEntries(current, next.entries) : current,
      shouldWrite: next.shouldWrite,
      result: next.result,
    };
  };
  if (groupId === WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID) {
    return casUpdateDoc({
      herdrClient,
      herdrDispatch,
      docName: WORK_GROUP_DISPATCH_INBOX_DOC_NAME,
      parseDoc: (raw) => DispatchInboxDocSchema.parse(raw),
      mutate: (current) => run(current, (doc, entries) => ({ ...doc, entries })),
    });
  }
  return casUpdateDoc({
    herdrClient,
    herdrDispatch,
    docName: workGroupInboxDocName(groupId),
    parseDoc: (raw) => WorkGroupInboxDocSchema.parse(raw),
    mutate: (current) => run(current, (doc, entries) => ({ ...doc, entries })),
  });
}

function mutateOneEntry(
  deps: AnswerStoreDeps,
  groupId: InboxGroupId,
  entryId: string,
  update: (entry: WorkGroupInboxEntry) => WorkGroupInboxEntry,
): Promise<WorkGroupInboxEntry | null> {
  return mutateInboxEntries<WorkGroupInboxEntry | null>(deps, groupId, (entries) => {
    const target = entries.find((item) => item.id === entryId);
    if (target === undefined) return { entries: [...entries], shouldWrite: false, result: null };
    const nextEntry = update(target);
    return {
      entries: entries.map((item) => (item === target ? nextEntry : item)),
      shouldWrite: true,
      result: nextEntry,
    };
  });
}

/** Records the final answer and clears `pending`, `unsent`, and `check`. Returns `null` when the entry is gone. */
export function recordAnswer(
  deps: AnswerStoreDeps,
  groupId: InboxGroupId,
  entryId: string,
  answer: InboxAnswer,
): Promise<WorkGroupInboxEntry | null> {
  return mutateOneEntry(deps, groupId, entryId, (entry) => ({
    ...stripEntryFields(entry, ["pending", "unsent", "check"]),
    answer,
  }));
}

/** Stores `pending` and drops any previous `unsent`. */
export function writePending(
  deps: AnswerStoreDeps,
  groupId: InboxGroupId,
  entryId: string,
  pending: InboxPending,
): Promise<WorkGroupInboxEntry | null> {
  return mutateOneEntry(deps, groupId, entryId, (entry) => ({
    ...stripEntryFields(entry, ["unsent"]),
    pending,
  }));
}

/** Removes `pending` from the entry without recording an answer. */
export function clearPending(
  deps: AnswerStoreDeps,
  groupId: InboxGroupId,
  entryId: string,
): Promise<WorkGroupInboxEntry | null> {
  return mutateOneEntry(deps, groupId, entryId, (entry) => stripEntryFields(entry, ["pending"]));
}

/** Replaces `pending` with `unsent` when delivery fails at the deadline. */
export function replacePendingWithUnsent(
  deps: AnswerStoreDeps,
  groupId: InboxGroupId,
  entryId: string,
  unsent: InboxUnsent,
): Promise<WorkGroupInboxEntry | null> {
  return mutateOneEntry(deps, groupId, entryId, (entry) => ({
    ...stripEntryFields(entry, ["pending"]),
    unsent,
  }));
}

/**
 * Clears `pending` on a superseded entry and, if `latestEntryId` is a different unanswered entry,
 * stores `unsent` (`question_changed`) on that latest entry in the same write.
 */
export function movePendingToSupersededUnsent(
  deps: AnswerStoreDeps,
  groupId: InboxGroupId,
  entryId: string,
  latestEntryId: string,
  unsent: InboxUnsent,
): Promise<{ readonly wroteUnsent: boolean }> {
  return mutateInboxEntries(deps, groupId, (entries) => {
    const oldEntry = entries.find((item) => item.id === entryId);
    if (oldEntry === undefined || oldEntry.pending === undefined) {
      return { entries: [...entries], shouldWrite: false, result: { wroteUnsent: false } };
    }
    const latestEntry = latestEntryId === entryId ? undefined : entries.find((item) => item.id === latestEntryId);
    const shouldWriteUnsent = latestEntry !== undefined && latestEntry.answer === undefined;
    const nextEntries = entries.map((item) => {
      if (item === oldEntry) return stripEntryFields(item, ["pending"]);
      if (shouldWriteUnsent && item === latestEntry) return { ...item, unsent };
      return item;
    });
    return { entries: nextEntries, shouldWrite: true, result: { wroteUnsent: shouldWriteUnsent } };
  });
}

/** Records a new check request, resetting `notFoundAt` and `notFoundText`. */
export function writeCheck(
  deps: AnswerStoreDeps,
  groupId: InboxGroupId,
  entryId: string,
  check: InboxCheck,
): Promise<WorkGroupInboxEntry | null> {
  return mutateOneEntry(deps, groupId, entryId, (entry) => ({ ...entry, check }));
}

/** Records `notFoundAt` and `notFoundText` on an existing check while keeping `pending` untouched. */
export function writeNotFound(
  deps: AnswerStoreDeps,
  groupId: InboxGroupId,
  entryId: string,
  notFoundAt: string,
  notFoundText: string,
): Promise<WorkGroupInboxEntry | null> {
  return mutateOneEntry(deps, groupId, entryId, (entry) => ({
    ...entry,
    check: {
      askedAt: entry.check?.askedAt ?? notFoundAt,
      notFoundAt,
      notFoundText,
    },
  }));
}
