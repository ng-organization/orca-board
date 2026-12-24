// 换负责人时给新负责人看的东西：接手说明，以及它开始读之后组里又进来的那些（补充）。
import { resolveRoleCharterBundle } from "@orca-board/charters";
import type { RoleEntry, WorkGroupInboxEntry, WorkGroupMemberRecord, WorkGroupRosterDoc } from "@orca-board/contract";
import type { HerdrListResult, HerdrTerminal } from "../adapters/herdr-types.ts";
import { describeAsk, isAwaitingAnswer, tagEntryToAnswer, type AskState } from "./work-group-asks.ts";
import { parseRoleLabelOrDefault } from "./work-group-inbox.ts";
import { normalizeLeadRef } from "./work-group-supervisor-quota.ts";

const TAKEOVER_HEADING = "# Lead Takeover Context";
const ASK_STATE_TEXT: Readonly<Record<Exclude<AskState, "superseded">, string>> = {
  answered: "answered", waiting: "no answer yet", unrecorded: "no answer was recorded",
};
const OUTDATED_INBOX_NOTE = "The latest inbox could not be read, or an answer was still being delivered: answers given while the lead was being replaced may be missing below. Check an entry marked \"no answer yet\" before asking again.";
const UPDATE_NOTE = "You now lead this group. These reached the group inbox while you were starting. Some may already have been sent to you directly: do not act on those twice.";
const CANCELLED_HEADING = "# Lead Handover Cancelled";
const CANCELLED_NOTE = "You still lead this group: replacing you was abandoned. These reached the group inbox meanwhile and may not have reached you; do not act twice on any that did.";
const UNCONFIRMED_MEMBER_NOTE = " (not confirmed: its device cannot be reached)";
const INBOX_TAIL_LIMIT = 30;

export interface TakeoverMember extends Pick<WorkGroupMemberRecord, "address" | "role" | "terminalId"> {
  /** Its device cannot be reached, so whether it still runs is unknown. */
  readonly unconfirmed?: boolean;
}

/**
 * The members that are running now: those on the roster and any other live terminal of the group. One that has exited is
 * left out; one on an unreachable device stays, marked, since that says nothing about whether it is gone.
 */
export function listRunningMembers(
  roster: WorkGroupRosterDoc, listed: Pick<HerdrListResult, "terminals" | "machines">, leads: readonly string[],
): readonly TakeoverMember[] {
  const excluded = new Set(leads.map(normalizeLeadRef));
  const live = new Map<string, HerdrTerminal>(
    listed.terminals.filter((t) => t.state === "live").map((t) => [normalizeLeadRef(t.address), t]),
  );
  const offline = new Set(listed.machines.filter((machine) => machine.state !== "connected").map((machine) => machine.name));
  const known = roster.members.filter((member) => !excluded.has(normalizeLeadRef(member.address)));
  const members: TakeoverMember[] = known.flatMap((member): TakeoverMember[] => {
    if (live.has(normalizeLeadRef(member.address))) return [member];
    const [device, local] = member.address.split("/");
    return local !== undefined && offline.has(device ?? "") ? [{ ...member, unconfirmed: true }] : [];
  });
  const listedAlready = new Set(known.map((member) => normalizeLeadRef(member.address)));
  for (const [address, terminal] of live) {
    if (terminal.labels["group"] !== roster.groupId || excluded.has(address) || listedAlready.has(address)) continue;
    members.push({ address: terminal.address, terminalId: terminal.address, role: parseRoleLabelOrDefault(terminal.labels["orca.role"]) });
  }
  return members;
}

export interface BuildLeadTakeoverPromptInput {
  readonly roster: WorkGroupRosterDoc;
  readonly inbox: readonly WorkGroupInboxEntry[];
  readonly newAccountAlias: string;
  readonly reason: string;
  readonly charterText?: string;
  /** The inbox may lack the latest answers; the prompt says so. */
  readonly inboxOutdated?: boolean;
  /** Left out, the roster's members are listed as they are. */
  readonly members?: readonly TakeoverMember[];
}

/** The old lead may have been told an answer and closed right after, so the new one gets the state of each question and the answer itself. */
function formatInboxLine(entry: WorkGroupInboxEntry, roster: WorkGroupRosterDoc): string | null {
  const state = describeAsk(entry, roster);
  if (state === "superseded") return null;
  const links = entry.links.length > 0 ? ` [${entry.links.join(", ")}]` : "";
  const line = `- #${String(entry.seq)} (${entry.kind}) from ${entry.from} (${entry.role}): ${entry.summary}${links}`;
  if (state === null) return line;
  const answer = entry.answer === undefined ? "" : `\n  Answer: ${entry.answer.text.replaceAll("\n", "\n  ")}`;
  return `${line}${tagEntryToAnswer(entry)} (${ASK_STATE_TEXT[state]})${answer}`;
}

/**
 * The latest entries, every question nobody answered, and the latest answers. An answer is noted on its question, which may be
 * far up the inbox: going by position alone, a question would drop out of the prompt the moment it is answered.
 */
function formatInboxLines(inbox: readonly WorkGroupInboxEntry[], roster: WorkGroupRosterDoc): string {
  const latestAnswered = inbox.flatMap((entry) => (entry.answer === undefined ? [] : [{ entry, at: Date.parse(entry.answer.at) }]))
    .sort((a, b) => a.at - b.at).slice(-INBOX_TAIL_LIMIT).map(({ entry }) => entry);
  const recent = new Set([...inbox.slice(-INBOX_TAIL_LIMIT), ...latestAnswered]);
  const lines = inbox.filter((entry) => recent.has(entry) || isAwaitingAnswer(entry)).flatMap((entry) => formatInboxLine(entry, roster) ?? []);
  return lines.length === 0 ? "- (empty)" : lines.join("\n");
}

export function buildLeadCharterText(role?: Pick<RoleEntry, "id" | "charter" | "rootRoleId">): string {
  const bundle = resolveRoleCharterBundle(role?.id ?? "lead", role?.charter, undefined, role?.rootRoleId);
  return `${bundle.commonRules}\n\n${bundle.roleCharter}`;
}

function resolveTakeoverCharter(charterText: string | undefined): string {
  return charterText !== undefined && charterText.trim().length > 0 ? charterText.trim() : buildLeadCharterText();
}

export function buildLeadTakeoverPrompt(input: BuildLeadTakeoverPromptInput): string {
  const { roster } = input;
  const members: readonly TakeoverMember[] = input.members ?? roster.members;
  const membersText = members.length === 0
    ? "- (none)"
    : members.map((m) => `- ${m.address} (role: ${m.role}, id: ${m.terminalId})${m.unconfirmed === true ? UNCONFIRMED_MEMBER_NOTE : ""}`).join("\n");
  const worktreesText = roster.worktrees.length === 0
    ? "- (none)"
    : roster.worktrees.map((wt) => `- ${wt.branch}: ${wt.worktreePath ?? wt.repoPath ?? "(unknown path)"}`).join("\n");
  return [
    TAKEOVER_HEADING,
    `- Group: ${roster.groupId}`, `- Issue: #${String(roster.issueNumber)}`,
    `- Previous Lead: ${roster.leadTerminalId}`, `- New Account: ${input.newAccountAlias}`,
    `- Switch Reason: ${input.reason}`, "", "## Worktrees", worktreesText, "", "## Members", membersText, "",
    `## Recent Inbox (last ${String(INBOX_TAIL_LIMIT)})`, ...(input.inboxOutdated === true ? [OUTDATED_INBOX_NOTE] : []), formatInboxLines(input.inbox, roster), "",
    "## Charter", resolveTakeoverCharter(input.charterText),
  ].join("\n");
}

function changedSince(shown: ReadonlyMap<string, WorkGroupInboxEntry>, entry: WorkGroupInboxEntry): boolean {
  const before = shown.get(entry.id);
  if (before === undefined) return true;
  // A placeholder taken from the label gives way to the report itself under the same id.
  if (before.recoveredFromLabel === true && entry.recoveredFromLabel !== true) return true;
  return before.answer === undefined && entry.answer !== undefined;
}

/** The entries that are new, answered or filled in since `shown`; superseded questions are left out. */
export function listChangedEntries(
  shown: readonly WorkGroupInboxEntry[], latest: readonly WorkGroupInboxEntry[],
): readonly WorkGroupInboxEntry[] {
  const before = new Map(shown.map((entry) => [entry.id, entry]));
  return latest.filter((entry) => entry.supersededBy === undefined && changedSince(before, entry));
}

export interface LeadTakeoverUpdateInput {
  readonly roster: WorkGroupRosterDoc;
  readonly shown: readonly WorkGroupInboxEntry[];
  /** `null` when the inbox could not be read. */
  readonly latest: readonly WorkGroupInboxEntry[] | null;
  /** An answer was still on its way. */
  readonly outdated: boolean;
  /** The reader was already told it may lack some. */
  readonly warned: boolean;
}

function buildUpdate(input: LeadTakeoverUpdateInput, heading: string, note: string): string | null {
  const lines = listChangedEntries(input.shown, input.latest ?? []).flatMap((entry) => formatInboxLine(entry, input.roster) ?? []);
  const incomplete = !input.warned && (input.latest === null || input.outdated);
  if (lines.length === 0 && !incomplete) return null;
  return [heading, ...(incomplete ? [OUTDATED_INBOX_NOTE] : []), ...(lines.length > 0 ? [note, ...lines] : [])].join("\n");
}

/** What the takeover prompt could not carry, or `null` when there is nothing to add. */
export function buildLeadTakeoverUpdate(input: LeadTakeoverUpdateInput): string | null {
  return buildUpdate(input, `${TAKEOVER_HEADING} Update`, UPDATE_NOTE);
}

/** For the previous lead, taking the group back: what may have gone to the abandoned replacement instead. */
export function buildLeadHandoverCancelled(input: LeadTakeoverUpdateInput): string | null {
  return buildUpdate(input, CANCELLED_HEADING, CANCELLED_NOTE);
}
