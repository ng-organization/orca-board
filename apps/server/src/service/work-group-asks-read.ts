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
import { describeAsk, findAsksBlockingDisband } from "./work-group-asks.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";

/** A work group id, or `dispatch` for the dispatch inbox. */
export type InboxGroupId = string;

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

/** `ok: false`: it could not be read or has the wrong shape. A `null` value: there is no such document. */
type DocRead<T> = { readonly ok: true; readonly value: T | null } | { readonly ok: false; readonly reason: string };

async function tryRead<T>({ herdrClient }: ReadDeps, docName: string, parse: (raw: unknown) => T): Promise<DocRead<T>> {
  try {
    return { ok: true, value: (await readDocOrNull(herdrClient, docName, parse)).value };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.name : typeof err };
  }
}

async function readDispatchInbox(deps: ReadDeps): Promise<InboxRead> {
  const groupId = WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID;
  const doc = await tryRead(deps, WORK_GROUP_DISPATCH_INBOX_DOC_NAME, (raw) => DispatchInboxDocSchema.parse(raw));
  if (!doc.ok) return { status: "unreadable", missing: { groupId, doc: "inbox" } };
  return { status: "ok", inbox: { groupId, projectId: null, roster: null, entries: doc.value?.entries ?? [] } };
}

/** Reads one inbox together with its roster. A document that cannot be read is never taken for an empty one. */
export async function readInbox(deps: ReadDeps, groupId: InboxGroupId): Promise<InboxRead> {
  if (groupId === WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID) return readDispatchInbox(deps);
  const [roster, inbox] = await Promise.all([
    tryRead(deps, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
    tryRead(deps, workGroupInboxDocName(groupId), (raw) => WorkGroupInboxDocSchema.parse(raw)),
  ]);
  if (!roster.ok) return { status: "unreadable", missing: { groupId, doc: "roster" } };
  if (roster.value === null) return { status: "no_group" };
  if (!inbox.ok) return { status: "unreadable", missing: { groupId, doc: "inbox" } };
  return { status: "ok", inbox: { groupId, projectId: roster.value.projectId, roster: roster.value, entries: inbox.value?.entries ?? [] } };
}

async function listLabelledGroups({ herdrClient }: ReadDeps): Promise<{ readonly ok: true; readonly groupIds: readonly WorkGroupDocGroupId[] } | { readonly ok: false; readonly reason: string }> {
  try {
    const { terminals } = await herdrClient.listTerminals(true);
    return { ok: true, groupIds: terminals.flatMap((terminal) => {
      const parsed = WorkGroupDocGroupIdSchema.safeParse(terminal.labels["group"]);
      return parsed.success ? [parsed.data] : [];
    }) };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.name : typeof err };
  }
}

/** Groups in the index, plus those only known from a terminal's label. `complete` is false when either could not be read. */
async function listGroupIds(deps: ReadDeps): Promise<{ readonly groupIds: ReadonlySet<WorkGroupDocGroupId>; readonly complete: boolean }> {
  const [index, labelled] = await Promise.all([
    tryRead(deps, WORK_GROUPS_INDEX_DOC_NAME, (raw) => WorkGroupIndexDocSchema.parse(raw)),
    listLabelledGroups(deps),
  ]);
  const groupIds = new Set([...(index.ok ? index.value?.groups ?? [] : []), ...(labelled.ok ? labelled.groupIds : [])]);
  return { groupIds, complete: index.ok && labelled.ok };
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
export async function checkAsksBeforeDisband(deps: ReadDeps, groupId: WorkGroupDocGroupId, machineCtx: MachineLookupContext): Promise<WorkGroupServiceError | null> {
  const read = await readInbox(deps, groupId);
  if (read.status === "no_group") return null;
  if (read.status === "unreadable") {
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: `Cannot tell whether work group ${groupId} still has unanswered questions: its ${read.missing.doc} could not be read.` };
  }
  const { roster, entries } = read.inbox;
  const blocking = roster === null ? [] : findAsksBlockingDisband(entries, roster, machineCtx);
  if (blocking.length === 0) return null;
  const describe = (entry: WorkGroupInboxEntry): string => {
    const note = describeAsk(entry, roster) === "unrecorded" ? " [the issue is done, but no answer was recorded]" : "";
    return `- ${entry.id} (from ${entry.from})${note}: ${entry.ask?.question ?? entry.summary}`;
  };
  return {
    ok: false, code: "INVALID_INPUT", field: "groupId",
    message: [
      `Work group ${groupId} still has ${String(blocking.length)} question(s) without an answer from its lead (--force does not skip this):`,
      ...blocking.map(describe),
      'Answer each one with: orca work-group answer <entry id> "<answer>"',
      'Or record why it no longer needs one: orca work-group answer <entry id> "<why>" --received',
    ].join("\n"),
  };
}
