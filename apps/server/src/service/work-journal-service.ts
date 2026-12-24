import {
  WorkGroupRosterDocSchema,
  contractParts,
  workGroupRosterDocName,
  type AgentId,
  type Identity,
  type ProjectId,
  type WorkGroupDocGroupId,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { parseGithubRemote } from "../adapters/github-cli-rules.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { getWorkJournal, type JournalEntry, type JournalEntryDraft } from "../adapters/sqlite/sqlite-work-journal.ts";
import type { BoardService } from "./board-service.ts";
import {
  checkGroupAccess,
  extractCallerDocGroupId,
  type WorkGroupResult,
  type WorkGroupServiceError,
} from "./work-group-access.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { buildMachineLookupFromViews, resolveTerminalRef } from "./work-group-terminal-address.ts";
import { listByIssue, listByTime, listOpen, type JournalInputs, type JournalOutputs } from "./work-journal-read.ts";
import { createTerminalScoper, tryRecordEntry } from "./work-journal-write.ts";

const {
  JOURNAL_NO_COMMIT,
  isJournalVerdictKind,
  journalVerdictStep,
  mistakeJournalId,
  parseRoleStartedJournalId,
  reworkReasonJournalId,
  verdictJournalId,
} = contractParts["work-groups/journal"].values;

export interface WorkJournalServiceDeps {
  readonly store: StoragePort;
  readonly herdrClient: HerdrClientPort;
  readonly boardService: Pick<BoardService, "listMachineStates"> & {
    getAgentRuntime(agentId: AgentId): { readonly summary: { readonly terminalId: string } } | null;
  };
  readonly now: () => Date;
  readonly projectResolver: Pick<ProjectResolverPort, "lookupRemoteRepo">;
  readonly logger: Pick<ServerLogger, "warn">;
}

export interface WorkJournalService {
  /** `callerAgentId` is the agent the credential is bound to; it tells which terminal a note comes from. */
  note(identity: Identity, input: JournalInputs["note"], callerAgentId?: AgentId | null): Promise<WorkGroupResult<JournalOutputs["note"]>>;
  listByIssue(identity: Identity, input: JournalInputs["listByIssue"]): WorkGroupResult<JournalOutputs["listByIssue"]>;
  listByTime(identity: Identity, input: JournalInputs["listByTime"]): WorkGroupResult<JournalOutputs["listByTime"]>;
  listOpen(identity: Identity, input: JournalInputs["listOpen"]): WorkGroupResult<JournalOutputs["listOpen"]>;
}

type EntrySubject = Pick<JournalEntryDraft, "id" | "role" | "isLead" | "step" | "terminalId" | "agent" | "model" | "commit">;

function unavailable(message: string): WorkGroupServiceError {
  return { ok: false, code: "BACKEND_UNAVAILABLE", message };
}

/** A role is always held to its own group, whether it names one or not. */
function resolveGroupId(
  identity: Identity, asked: WorkGroupDocGroupId | undefined, procedure: string,
): WorkGroupResult<WorkGroupDocGroupId | undefined> {
  const groupId = asked ?? extractCallerDocGroupId(identity) ?? undefined;
  if (groupId === undefined) {
    return identity.kind === "owner"
      ? { ok: true, output: undefined }
      : { ok: false, code: "FORBIDDEN", identity: identity.kind, procedure };
  }
  return checkGroupAccess(identity, groupId, procedure) ?? { ok: true, output: groupId };
}

function readScoped<Input extends { readonly groupId?: WorkGroupDocGroupId | undefined }, Output>(
  identity: Identity, input: Input, procedure: string, read: (filter: Input) => Output,
): WorkGroupResult<Output> {
  const group = resolveGroupId(identity, input.groupId, procedure);
  return group.ok ? { ok: true, output: read({ ...input, groupId: group.output }) } : group;
}

function readRoster(deps: WorkJournalServiceDeps, groupId: WorkGroupDocGroupId): Promise<WorkGroupRosterDoc | null> {
  return readDocOrNull(deps.herdrClient, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw))
    .then((doc) => doc.value);
}

async function readProjectId(
  deps: WorkJournalServiceDeps, identity: Identity, groupId: WorkGroupDocGroupId,
): Promise<WorkGroupResult<ProjectId>> {
  if (identity.kind === "role") return { ok: true, output: identity.projectId };
  const roster = await readRoster(deps, groupId);
  return roster === null
    ? { ok: false, code: "INVALID_INPUT", field: "groupId", message: `Work group "${groupId}" does not exist.` }
    : { ok: true, output: roster.projectId };
}

/** `owner/repository`, or `null` when the project is not on GitHub or cannot be looked up right now: the note is recorded all the same. */
async function lookupRepo(deps: WorkJournalServiceDeps, projectId: ProjectId): Promise<string | null> {
  let remote: string | null = null;
  try {
    remote = await deps.projectResolver.lookupRemoteRepo(projectId);
  } catch (err: unknown) {
    deps.logger.warn("work_journal_repo_lookup_failed", { error: err });
  }
  return remote === null ? null : parseGithubRemote(remote)?.slug ?? null;
}

async function readLiveCreatedMs(deps: WorkJournalServiceDeps, terminalId: string): Promise<number | null> {
  const listed = await deps.herdrClient.listTerminals(true);
  const machines = buildMachineLookupFromViews({
    boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.now().toISOString(),
  });
  return listed.terminals.find((terminal) => resolveTerminalRef(terminal.address, machines).terminalId === terminalId)?.created_ms ?? null;
}

function findRoleStarted(store: StoragePort, groupId: string, terminalId: string): JournalEntry | undefined {
  return getWorkJournal(store).list({ groupIds: [groupId], kinds: ["role_started"] }).findLast((entry) => entry.terminalId === terminalId);
}

interface NoteCall {
  readonly identity: Identity;
  readonly callerAgentId: AgentId | null;
  readonly groupId: WorkGroupDocGroupId;
  readonly input: JournalInputs["note"];
}

/** A rework reason or a mistake is about the caller. */
async function describeCaller(deps: WorkJournalServiceDeps, call: NoteCall): Promise<EntrySubject> {
  const { identity, callerAgentId, groupId, input } = call;
  const terminalId = callerAgentId === null ? null : deps.boardService.getAgentRuntime(callerAgentId)?.summary.terminalId ?? null;
  const started = terminalId === null ? undefined : findRoleStarted(deps.store, groupId, terminalId);
  const lead = terminalId === null ? undefined : (await readRoster(deps, groupId))?.leadTerminalId;
  return {
    id: input.kind === "rework_reason" ? reworkReasonJournalId(input.requestId) : mistakeJournalId(input.requestId),
    role: identity.kind === "role" ? identity.role : null,
    // The lead always runs on this machine, so its reference resolves without a machine list.
    isLead: lead === undefined ? null : resolveTerminalRef(lead, { byCode: new Map(), byName: new Map() }).terminalId === terminalId,
    step: started?.step ?? null,
    terminalId,
    agent: started?.agent ?? null,
    model: started?.model ?? null,
    commit: null,
  };
}

/** A verdict is about the role that reviewed, not about whoever records it. */
async function describeReviewer(
  deps: WorkJournalServiceDeps, call: NoteCall, kind: Parameters<typeof journalVerdictStep>[0], commit: string,
): Promise<EntrySubject> {
  const asked = call.input.reviewTerminalId;
  const terminalId = asked === undefined ? null : createTerminalScoper(deps.store)(asked);
  // A verdict this group already has on the same terminal and commit keeps its id: the terminal may be
  // gone by the time the same request is sent again, and its creation time with it.
  const recorded = terminalId === null || commit === JOURNAL_NO_COMMIT ? undefined : getWorkJournal(deps.store)
    .list({ groupIds: [call.groupId], kinds: [kind] })
    .find((entry) => entry.terminalId === terminalId && entry.commit === commit);
  const started = terminalId === null ? undefined : findRoleStarted(deps.store, call.groupId, terminalId);
  const known = started === undefined ? null : parseRoleStartedJournalId(started.id);
  const terminal = terminalId === null || recorded !== undefined
    ? null
    : known ?? { terminalId, createdMs: await readLiveCreatedMs(deps, terminalId) };
  return {
    id: recorded?.id ?? verdictJournalId({ kind, groupId: call.groupId, terminal, commit, fallbackId: call.input.requestId }),
    role: started?.role ?? null,
    isLead: started?.isLead ?? null,
    step: journalVerdictStep(kind),
    terminalId,
    agent: started?.agent ?? null,
    model: started?.model ?? null,
    commit,
  };
}

function describeSubject(deps: WorkJournalServiceDeps, call: NoteCall): Promise<EntrySubject> {
  const { kind, commit } = call.input;
  return isJournalVerdictKind(kind) && commit !== undefined ? describeReviewer(deps, call, kind, commit) : describeCaller(deps, call);
}

async function recordNote(
  deps: WorkJournalServiceDeps, identity: Identity, input: JournalInputs["note"], callerAgentId: AgentId | null,
): Promise<WorkGroupResult<JournalOutputs["note"]>> {
  const group = resolveGroupId(identity, input.groupId, "journal.note");
  if (!group.ok) return group;
  const groupId = group.output;
  if (groupId === undefined) {
    return { ok: false, code: "INVALID_INPUT", field: "groupId", message: "groupId is required with the owner credential" };
  }
  const occurredAt = deps.now().toISOString();
  const project = await readProjectId(deps, identity, groupId);
  if (!project.ok) return project;
  const [repo, subject] = await Promise.all([
    lookupRepo(deps, project.output),
    describeSubject(deps, { identity, callerAgentId, groupId, input: { ...input, requestId: input.requestId.toLowerCase() } }),
  ]);
  const result = tryRecordEntry(deps.store, {
    ...subject, kind: input.kind, occurredAt, precision: "exact", source: "ai", projectId: project.output, repo,
    groupId, issue: input.issue, reportKind: null, prNumber: null, note: input.note,
  });
  if (!result.ok) return unavailable("The entry was not recorded. Send it again with the same requestId.");
  if (result.entry.groupId !== groupId) {
    return { ok: false, code: "INVALID_INPUT", field: "requestId", message: "This requestId is taken by an entry of another work group." };
  }
  return { ok: true, output: { entry: result.entry, duplicate: result.status === "duplicate" } };
}

export function createWorkJournalService(deps: WorkJournalServiceDeps): WorkJournalService {
  return {
    async note(identity, input, callerAgentId = null) {
      try {
        return await recordNote(deps, identity, input, callerAgentId);
      } catch (err: unknown) {
        return unavailable(err instanceof Error ? err.message : String(err));
      }
    },
    listByIssue: (identity, input) =>
      readScoped(identity, input, "journal.listByIssue", (filter) => listByIssue(deps.store, filter)),
    listByTime: (identity, input) =>
      readScoped(identity, input, "journal.listByTime", (filter) => listByTime(deps.store, filter)),
    listOpen: (identity, input) =>
      readScoped(identity, input, "journal.listOpen", (filter) => listOpen(deps.store, filter)),
  };
}
