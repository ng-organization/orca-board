// 换负责人的交接顺序：新的起好、接手说明送到了，名单才指向它，旧的才停。之前的任何一步没成，收掉新的，
// 旧的照旧在岗。名单指谁，答复和上报就只给谁；新负责人开始读之后进组收件箱的，停掉旧的以后补给它。
import {
  LOCAL_MACHINE_CODE, WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, workGroupInboxDocName, workGroupRosterDocName,
  type AiProgramEntry, type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { ASK_LANES_WAIT_MS, waitForAskLanes } from "./work-group-ask-lane.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import { deliverFirstMessage } from "./work-group-first-message.ts";
import { LaunchStoppedError } from "./work-group-launch-failure.ts";
import type { LeadLaunchRequest } from "./work-group-lead-launch.ts";
import { launchReplacementLead, stopSafely, type LaunchedReplacementLead, type LeadRelaunchDeps } from "./work-group-lead-relaunch-launch.ts";
import {
  buildLeadTakeoverPrompt, buildLeadTakeoverUpdate, listRunningMembers, type BuildLeadTakeoverPromptInput,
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
  | { readonly ok: true; readonly address: string; readonly takeoverPrompt: string }
  | { readonly ok: false; readonly reason: string };

type CasOutcome = { readonly ok: true; readonly previousLeadId: string } | { readonly ok: false; readonly reason: string };

function changedConcurrently(currentLeadId: string): string {
  return `Lead terminal changed concurrently to "${currentLeadId}"`;
}

function isSameLead(currentLeadId: string, expected: readonly string[]): boolean {
  return expected.map(normalizeLeadRef).includes(normalizeLeadRef(currentLeadId));
}

async function pointRosterAt(input: LeadHandover, expected: readonly string[], newLeadAddress: string): Promise<CasOutcome> {
  const { groupId } = input.roster;
  const gone = { ok: false, reason: `Work group "${groupId}" roster no longer exists` } as const;
  try {
    return await casUpdateDoc<WorkGroupRosterDoc, CasOutcome>({
      herdrClient: input.deps.herdrClient, herdrDispatch: input.deps.herdrDispatch,
      docName: workGroupRosterDocName(groupId),
      parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
      mutate: (current) => {
        if (current === null) return { nextDoc: null, shouldWrite: false, result: gone };
        if (!isSameLead(current.leadTerminalId, expected)) {
          return { nextDoc: null, shouldWrite: false, result: { ok: false, reason: changedConcurrently(current.leadTerminalId) } };
        }
        return { nextDoc: { ...current, leadTerminalId: newLeadAddress }, shouldWrite: true, result: { ok: true, previousLeadId: current.leadTerminalId } };
      },
    });
  } catch (err: unknown) {
    return { ok: false, reason: `Failed to update the lead in the group roster (${failureCode(err)})` };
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

/** A previous lead that cannot be stopped takes the group back: two leads must not both be working. */
async function giveBack(input: LeadHandover, lead: LaunchedReplacementLead, previousLeadId: string, failure: string): Promise<HandoverResult> {
  const restored = await pointRosterAt(input, [lead.address], previousLeadId);
  const abandoned = await abandonReplacement(input, lead, new LaunchStoppedError(failure, "nothing"));
  if (restored.ok || abandoned.ok) return abandoned;
  return { ok: false, reason: `${abandoned.reason} (roster restore failed: ${restored.reason})` };
}

type ShownPrompt = Awaited<ReturnType<typeof takeoverPromptNow>>;

async function sendUpdate(input: LeadHandover, roster: WorkGroupRosterDoc, address: string, prompt: ShownPrompt, settled: boolean): Promise<void> {
  const text = buildLeadTakeoverUpdate({ roster, shown: prompt.shown, warned: prompt.warned, latest: await readLatestInbox(input), outdated: !settled });
  if (text === null) return;
  try {
    await input.deps.herdrDispatch.sendToTerminal({ terminal: address, text });
  } catch (err: unknown) {
    // The entries stay in the group inbox, and the replacement already leads: nothing to take back.
    input.warn("lead_takeover_update_send_failed", { groupId: input.roster.groupId, reason: failureCode(err) });
  }
}

/** The replacement has taken up its task: make it the lead, then stop the previous one. */
async function takeOver(
  input: LeadHandover, lead: LaunchedReplacementLead, roster: WorkGroupRosterDoc, prompt: ShownPrompt,
): Promise<HandoverResult> {
  const moved = await pointRosterAt(input, expectedLead(input), lead.address);
  if (!moved.ok) return abandonReplacement(input, lead, new LaunchStoppedError(moved.reason, "nothing"));
  // From here on answers go to the replacement. One already on its way to the previous lead still needs it running.
  const settled = await waitForAskLanes(input.deps.herdrClient, input.roster.groupId);
  if (!settled) input.warn("lead_takeover_answers_still_sending", { groupId: input.roster.groupId, waitedMs: ASK_LANES_WAIT_MS });
  const stopFailure = await stopSafely(input.deps.herdrDispatch, input.previous.address);
  if (stopFailure !== null && await stillRuns(input)) return giveBack(input, lead, moved.previousLeadId, stopFailure);
  await sendUpdate(input, roster, lead.address, prompt, settled);
  return { ok: true, address: lead.address, takeoverPrompt: prompt.text };
}

export async function handOverLead(input: LeadHandover): Promise<HandoverResult> {
  const first = buildLeadTakeoverPrompt({
    ...input.prompt, roster: input.roster, inbox: input.inbox,
    members: listRunningMembers(input.roster, { terminals: [...input.terminals], machines: [] }, [input.previous.address]),
  });
  const launched = await launchReplacementLead(input.deps, input.buildRequest(first));
  if (!launched.ok) return launched;
  const { lead } = launched;
  input.account.bind(lead.address);
  let roster: WorkGroupRosterDoc;
  let prompt: ShownPrompt;
  try {
    roster = await readCurrentRoster(input);
    prompt = await takeoverPromptNow(input, roster, lead.address);
    // The same way a first lead gets its first message: past its opening dialogs, sent once it takes input, taken up.
    await deliverFirstMessage({
      herdrClient: input.deps.herdrClient, herdrDispatch: input.deps.herdrDispatch, logger: input.deps.logger, address: lead.address,
      prompt: prompt.text, program: input.program, place: { cwd: input.previous.cwd, machine: LOCAL_MACHINE_CODE },
    });
  } catch (err: unknown) {
    return abandonReplacement(input, lead, err);
  }
  return takeOver(input, lead, roster, prompt);
}
