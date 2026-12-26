// 换负责人的交接顺序：新的起好、接手说明送到了，名单才指向它，旧的才停。之前的任何一步没成，收掉新的，
// 旧的照旧在岗。名单指谁，答复和上报就只给谁；因此漏掉的，事后补给最后在岗的那一位。
import {
  LOCAL_MACHINE_CODE, WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, workGroupInboxDocName, workGroupRosterDocName,
  type AiProgramEntry, type TrustConfirmed, type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { ASK_LANES_WAIT_MS, waitForAskLanes } from "./work-group-ask-lane.ts";
import { buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import { deliverFirstMessage } from "./work-group-first-message.ts";
import { sendHandoverMessage } from "./work-group-lead-handover-send.ts";
import { LaunchStoppedError } from "./work-group-launch-failure.ts";
import type { LeadLaunchRequest } from "./work-group-lead-launch.ts";
import { launchReplacementLead, stopSafely, type LaunchedReplacementLead, type LeadRelaunchDeps } from "./work-group-lead-relaunch-launch.ts";
import {
  buildLeadHandoverCancelled, buildLeadTakeoverPrompt, buildLeadTakeoverUpdate, listChangedEntries, listRunningMembers,
  type BuildLeadTakeoverPromptInput, type LeadTakeoverUpdateInput,
} from "./work-group-lead-takeover-prompt.ts";
import { normalizeLeadRef } from "./work-group-supervisor-quota.ts";

export interface LeadHandover {
  readonly deps: LeadRelaunchDeps;
  readonly roster: WorkGroupRosterDoc;
  readonly inbox: readonly WorkGroupInboxEntry[];
  readonly terminals: readonly HerdrTerminal[];
  readonly previous: HerdrTerminal;
  readonly program: AiProgramEntry;
  readonly prompt: Pick<BuildLeadTakeoverPromptInput, "newAccountAlias" | "reason" | "charterText">;
  readonly buildRequest: (prompt: string) => LeadLaunchRequest;
  /** The account reservation follows the replacement's terminal, and is given back if it is abandoned. */
  readonly account: { readonly bind: (address: string) => void; readonly release: (address: string) => void };
  readonly warn: (event: string, fields: Readonly<Record<string, unknown>>) => void;
}

export type HandoverResult =
  | { readonly ok: true; readonly address: string; readonly takeoverPrompt: string; readonly trustConfirmed?: TrustConfirmed }
  | { readonly ok: false; readonly reason: string };

/** `write_failed`: the store errored, so the write may or may not have landed. */
type CasOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: "refused" | "write_failed"; readonly reason: string };
const ROSTER_RESTORE_ATTEMPTS = 3;

function changedConcurrently(currentLeadId: string): string {
  return `Lead terminal changed concurrently to "${currentLeadId}"`;
}

function isSameLead(currentLeadId: string, expected: readonly string[]): boolean {
  return expected.map(normalizeLeadRef).includes(normalizeLeadRef(currentLeadId));
}

async function pointRosterAt(input: LeadHandover, expected: readonly string[], newLeadAddress: string): Promise<CasOutcome> {
  const { groupId } = input.roster;
  const gone = { ok: false, kind: "refused", reason: `Work group "${groupId}" roster no longer exists` } as const;
  try {
    return await casUpdateDoc<WorkGroupRosterDoc, CasOutcome>({
      herdrClient: input.deps.herdrClient, herdrDispatch: input.deps.herdrDispatch,
      docName: workGroupRosterDocName(groupId),
      parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
      mutate: (current) => {
        if (current === null) return { nextDoc: null, shouldWrite: false, result: gone };
        if (!isSameLead(current.leadTerminalId, expected)) {
          return { nextDoc: null, shouldWrite: false, result: { ok: false, kind: "refused", reason: changedConcurrently(current.leadTerminalId) } };
        }
        return { nextDoc: { ...current, leadTerminalId: newLeadAddress }, shouldWrite: true, result: { ok: true } };
      },
    });
  } catch (err: unknown) {
    return { ok: false, kind: "write_failed", reason: `Failed to update the lead in the group roster (${failureCode(err)})` };
  }
}

const expectedLead = (input: LeadHandover): readonly string[] => [input.roster.leadTerminalId, input.previous.address];

/** The roster as it is now; the one the patrol read may miss a member hired since. A group that changed hands or is gone stops here. */
async function readCurrentRoster(input: LeadHandover): Promise<WorkGroupRosterDoc> {
  const { groupId } = input.roster;
  const { value } = await readDocOrNull(input.deps.herdrClient, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
  if (value === null) throw new LaunchStoppedError(`Work group "${groupId}" roster no longer exists`, "nothing");
  if (!isSameLead(value.leadTerminalId, expectedLead(input))) throw new LaunchStoppedError(changedConcurrently(value.leadTerminalId), "nothing");
  return value;
}

/** `null`: not readable. A missing document counts as that too, since every group gets its inbox when it starts. */
async function readLatestInbox(input: LeadHandover): Promise<readonly WorkGroupInboxEntry[] | null> {
  const { groupId } = input.roster;
  let error = "missing";
  try {
    const { value } = await readDocOrNull(input.deps.herdrClient, workGroupInboxDocName(groupId), (raw) => WorkGroupInboxDocSchema.parse(raw));
    if (value !== null) return value.entries;
  } catch (err: unknown) {
    error = err instanceof Error ? err.name : typeof err;
  }
  input.warn("lead_takeover_inbox_read_failed", { groupId, error });
  return null;
}

/** What is running and what the inbox holds, both as of now. */
async function takeoverPromptNow(input: LeadHandover, roster: WorkGroupRosterDoc, replacement: string) {
  const [latest, listed] = await Promise.all([readLatestInbox(input), input.deps.herdrClient.listTerminals(true)]);
  const members = listRunningMembers(roster, listed, [input.previous.address, replacement]);
  const shown = latest ?? input.inbox;
  const warned = latest === null;
  const text = buildLeadTakeoverPrompt({ ...input.prompt, roster, members, inbox: shown, inboxOutdated: warned });
  return { text, shown, warned };
}

async function abandonReplacement(input: LeadHandover, lead: LaunchedReplacementLead, err: unknown): Promise<HandoverResult> {
  input.account.release(lead.address);
  return { ok: false, reason: await lead.abandon(err) };
}

/** Whether the previous lead is known to be running still. Unknown counts as not: the replacement is known to work. */
async function stillRuns(input: LeadHandover): Promise<boolean> {
  const listed = await input.deps.herdrClient.listTerminals(true).catch((err: unknown) => ({ failed: failureCode(err) }));
  if (!("failed" in listed)) return listed.terminals.some((t) => t.address === input.previous.address && t.state === "live");
  input.warn("lead_takeover_previous_state_unknown", { groupId: input.roster.groupId, reason: listed.failed });
  return false;
}

type ShownPrompt = Awaited<ReturnType<typeof takeoverPromptNow>>;

/** Waits for answers still being sent: one on its way to a terminal needs it running, and is noted in the inbox only after. */
async function settleAnswers(input: LeadHandover): Promise<boolean> {
  const settled = await waitForAskLanes(input.deps.herdrClient, input.roster.groupId);
  if (!settled) input.warn("lead_takeover_answers_still_sending", { groupId: input.roster.groupId, waitedMs: ASK_LANES_WAIT_MS });
  return settled;
}

/** Sends the lead now in office what the inbox holds beyond what it is known to have seen. */
async function catchUp(
  input: LeadHandover, address: string, since: Omit<LeadTakeoverUpdateInput, "latest">,
  build: (update: LeadTakeoverUpdateInput) => string | null,
): Promise<void> {
  const latest = await readLatestInbox(input);
  const text = build({ ...since, latest });
  if (text === null) return;
  await sendHandoverMessage({
    deps: input.deps, groupId: input.roster.groupId, leadAddress: address, text,
    missed: listChangedEntries(since.shown, latest ?? []), warn: input.warn,
  });
}

/**
 * `false`: the roster never pointed at the replacement. A write that errored may still have landed, so after one, a roster
 * found already pointing elsewhere proves nothing. `failure` says it could not be told or put back.
 */
async function pointRosterBack(input: LeadHandover, replacement: string, previousLeadId: string) {
  let restored = await pointRosterAt(input, [replacement], previousLeadId);
  let errored = false;
  for (let attempt = 1; !restored.ok && restored.kind === "write_failed" && attempt < ROSTER_RESTORE_ATTEMPTS; attempt += 1) {
    errored = true;
    restored = await pointRosterAt(input, [replacement], previousLeadId);
  }
  if (restored.ok) return { pointedAtReplacement: true, failure: null };
  if (restored.kind === "write_failed") return { pointedAtReplacement: true, failure: restored.reason };
  return { pointedAtReplacement: errored, failure: null };
}

function toScopedLeadTerminalId(address: string, request: LeadLaunchRequest): string {
  const machineCode = request.target?.machineCode ?? LOCAL_MACHINE_CODE;
  const localId = parseHerdrAddress(address).rawLocalId;
  return machineCode === LOCAL_MACHINE_CODE ? localId : buildScopedIds(machineCode, localId).terminalId;
}

/**
 * The previous lead keeps the group: the replacement is taken back, and what may have gone to it meanwhile is sent on.
 * Counted from what the replacement was shown, so some may have reached the previous lead already; the message says so.
 */
async function giveBack(
  input: LeadHandover, lead: LaunchedReplacementLead, failure: string, prompt: ShownPrompt, replacementTerminalId: string,
): Promise<HandoverResult> {
  const back = await pointRosterBack(input, replacementTerminalId, input.roster.leadTerminalId);
  const settled = back.pointedAtReplacement ? await settleAnswers(input) : true;
  const abandoned = await abandonReplacement(input, lead, new LaunchStoppedError(failure, "nothing"));
  if (back.pointedAtReplacement) {
    const since = { roster: input.roster, shown: prompt.shown, warned: false, outdated: !settled };
    await catchUp(input, input.previous.address, since, buildLeadHandoverCancelled);
  }
  if (back.failure === null || abandoned.ok) return abandoned;
  return { ok: false, reason: `${abandoned.reason} (roster restore failed: ${back.failure})` };
}

/** The replacement has taken up its task: make it the lead, then stop the previous one. */
async function takeOver(
  input: LeadHandover, lead: LaunchedReplacementLead, roster: WorkGroupRosterDoc, prompt: ShownPrompt, request: LeadLaunchRequest,
  trustConfirmed?: TrustConfirmed,
): Promise<HandoverResult> {
  const replacementTerminalId = toScopedLeadTerminalId(lead.address, request);
  const moved = await pointRosterAt(input, expectedLead(input), replacementTerminalId);
  // A write that errored may still have landed, so a failure here goes back the same way.
  if (!moved.ok) return giveBack(input, lead, moved.reason, prompt, replacementTerminalId);
  // From here on answers go to the replacement.
  const settled = await settleAnswers(input);
  const stopFailure = await stopSafely(input.deps.herdrDispatch, input.previous.address);
  if (stopFailure !== null && await stillRuns(input)) return giveBack(input, lead, stopFailure, prompt, replacementTerminalId);
  const since = { roster, shown: prompt.shown, warned: prompt.warned, outdated: !settled };
  await catchUp(input, lead.address, since, buildLeadTakeoverUpdate);
  return { ok: true, address: lead.address, takeoverPrompt: prompt.text, ...(trustConfirmed !== undefined ? { trustConfirmed } : {}) };
}

export async function handOverLead(input: LeadHandover): Promise<HandoverResult> {
  const first = buildLeadTakeoverPrompt({
    ...input.prompt, roster: input.roster, inbox: input.inbox,
    members: listRunningMembers(input.roster, { terminals: [...input.terminals], machines: [] }, [input.previous.address]),
  });
  const request = input.buildRequest(first);
  const launched = await launchReplacementLead(input.deps, request);
  if (!launched.ok) return launched;
  const { lead } = launched;
  input.account.bind(lead.address);
  let roster: WorkGroupRosterDoc;
  let prompt: ShownPrompt;
  let trustConfirmed: TrustConfirmed | undefined;
  try {
    roster = await readCurrentRoster(input);
    prompt = await takeoverPromptNow(input, roster, lead.address);
    // The same way a first lead gets its first message: past its opening dialogs, sent once it takes input, taken up.
    ({ trustConfirmed } = await deliverFirstMessage({
      herdrClient: input.deps.herdrClient, herdrDispatch: input.deps.herdrDispatch, logger: input.deps.logger,
      ...(input.deps.projectResolver !== undefined ? { projectResolver: input.deps.projectResolver } : {}),
      address: lead.address, prompt: prompt.text, program: input.program,
      place: {
        cwd: input.previous.cwd,
        machine: request.target?.hcMachineName ?? LOCAL_MACHINE_CODE,
        machineCode: request.target?.machineCode ?? LOCAL_MACHINE_CODE,
        projectId: input.roster.projectId,
      },
    }));
  } catch (err: unknown) {
    return abandonReplacement(input, lead, err);
  }
  return takeOver(input, lead, roster, prompt, request, trustConfirmed);
}
