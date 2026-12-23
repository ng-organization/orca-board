import {
  DispatchInboxDocSchema,
  WORK_GROUPS_INDEX_DOC_NAME,
  WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID,
  WORK_GROUP_DISPATCH_INBOX_DOC_NAME,
  WorkGroupDocGroupIdSchema,
  WorkGroupInboxDocSchema,
  WorkGroupIndexDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type ProjectId,
  type WorkGroupDocGroupId,
  type WorkGroupInboxEntry,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import { findAsksBlockingDisband } from "./work-group-asks.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";

export type InboxGroupId = WorkGroupDocGroupId | typeof WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID;

export interface InboxView {
  readonly groupId: InboxGroupId;
  /** `null` for the dispatch inbox, whose entries name their project one by one. */
  readonly projectId: ProjectId | null;
  readonly roster: WorkGroupRosterDoc | null;
  readonly entries: readonly WorkGroupInboxEntry[];
}

export interface UnreadableInboxDoc {
  readonly groupId: InboxGroupId | null;
  readonly doc: "index" | "roster" | "inbox";
}

export interface AllInboxes {
  readonly inboxes: readonly InboxView[];
  readonly unreadable: readonly UnreadableInboxDoc[];
}

interface ReadDeps {
  readonly herdrClient: HerdrClientPort;
}

type InboxRead =
  | { readonly status: "ok"; readonly inbox: InboxView }
  | { readonly status: "no_group" }
  | { readonly status: "unreadable"; readonly missing: UnreadableInboxDoc };

/** `undefined`: it could not be read or has the wrong shape. `null`: there is no such document. */
async function tryRead<T>({ herdrClient }: ReadDeps, docName: string, parse: (raw: unknown) => T): Promise<T | null | undefined> {
  try {
    return (await readDocOrNull(herdrClient, docName, parse)).value;
  } catch {
    return undefined;
  }
}

async function readDispatchInbox(deps: ReadDeps): Promise<InboxRead> {
  const groupId = WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID;
  const doc = await tryRead(deps, WORK_GROUP_DISPATCH_INBOX_DOC_NAME, (raw) => DispatchInboxDocSchema.parse(raw));
  if (doc === undefined) return { status: "unreadable", missing: { groupId, doc: "inbox" } };
  return { status: "ok", inbox: { groupId, projectId: null, roster: null, entries: doc?.entries ?? [] } };
}

/** Reads one inbox together with its roster. A document that cannot be read is never taken for an empty one. */
export async function readInbox(deps: ReadDeps, groupId: InboxGroupId): Promise<InboxRead> {
  if (groupId === WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID) return readDispatchInbox(deps);
  const [roster, inbox] = await Promise.all([
    tryRead(deps, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
    tryRead(deps, workGroupInboxDocName(groupId), (raw) => WorkGroupInboxDocSchema.parse(raw)),
  ]);
  if (roster === undefined) return { status: "unreadable", missing: { groupId, doc: "roster" } };
  if (roster === null) return { status: "no_group" };
  if (inbox === undefined) return { status: "unreadable", missing: { groupId, doc: "inbox" } };
  return { status: "ok", inbox: { groupId, projectId: roster.projectId, roster, entries: inbox?.entries ?? [] } };
}

/** Groups in the index, plus those only known from a terminal's label. `complete` is false when either could not be read. */
async function listGroupIds(deps: ReadDeps): Promise<{ readonly groupIds: ReadonlySet<WorkGroupDocGroupId>; readonly complete: boolean }> {
  const [index, terminals] = await Promise.all([
    tryRead(deps, WORK_GROUPS_INDEX_DOC_NAME, (raw) => WorkGroupIndexDocSchema.parse(raw)),
    deps.herdrClient.listTerminals(true).then((listed) => listed.terminals, () => undefined),
  ]);
  const labelled = (terminals ?? []).flatMap((terminal) => {
    const parsed = WorkGroupDocGroupIdSchema.safeParse(terminal.labels["group"]);
    return parsed.success ? [parsed.data] : [];
  });
  return { groupIds: new Set([...(index?.groups ?? []), ...labelled]), complete: index !== undefined && terminals !== undefined };
}

/** Every inbox there is: one per group that was not disbanded, then the dispatch inbox. Never throws; says what is missing. */
export async function readAllInboxes(deps: ReadDeps): Promise<AllInboxes> {
  const { groupIds, complete } = await listGroupIds(deps);
  const inboxes: InboxView[] = [];
  const unreadable: UnreadableInboxDoc[] = complete ? [] : [{ groupId: null, doc: "index" }];
  for (const read of await Promise.all([...groupIds, WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID].map((groupId) => readInbox(deps, groupId)))) {
    if (read.status === "ok") inboxes.push(read.inbox);
    if (read.status === "unreadable") unreadable.push(read.missing);
  }
  return { inboxes, unreadable };
}

/** Why the group must not be disbanded yet, or `null`. Call it before anything is stopped or cleaned up. */
export async function checkAsksBeforeDisband(deps: ReadDeps, groupId: WorkGroupDocGroupId): Promise<WorkGroupServiceError | null> {
  const read = await readInbox(deps, groupId);
  if (read.status === "no_group") return null;
  if (read.status === "unreadable") {
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: `Cannot tell whether work group ${groupId} still has unanswered questions: its ${read.missing.doc} could not be read.` };
  }
  const { roster, entries } = read.inbox;
  const waiting = roster === null ? [] : findAsksBlockingDisband(entries, roster);
  if (waiting.length === 0) return null;
  return {
    ok: false, code: "INVALID_INPUT", field: "groupId",
    message: [
      `Work group ${groupId} still has ${String(waiting.length)} unanswered question(s) from its lead (--force does not skip this):`,
      ...waiting.map((entry) => `- ${entry.id} (from ${entry.from}): ${entry.ask?.question ?? entry.summary}`),
      'Answer each one with: orca work-group answer <entry id> "<answer>"',
      'Or record why it no longer needs one: orca work-group answer <entry id> "<why>" --received',
    ].join("\n"),
  };
}
