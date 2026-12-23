import { resolveRoleCharterBundle } from "@orca-board/charters";
import {
  LOCAL_MACHINE_CODE, WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, isAccountBindingCompatibleWithProgram, isLocalMachineBindingKey,
  normalizeRoleAccountAliases, workGroupInboxDocName, workGroupRosterDocName, wrapCommandWithAccountBinding,
  type AccountBindingEntry, type AiProgramEntry, type ListQuotaOutput, type RoleEntry,
  type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createAccountSelectionRuntime, type AccountSelectionRuntime } from "./work-group-account-runtime.ts";
import { buildProtectedLiaisonAliases, selectAccountForRole, type SelectAccountForRoleResult } from "./work-group-account-select.ts";
import { ASK_LANES_WAIT_MS, waitForAskLanes } from "./work-group-ask-lane.ts";
import { describeAsk, isAwaitingAnswer, tagEntryToAnswer, type AskState } from "./work-group-asks.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import {
  launchReplacementLead, resolveLeadRelaunchDeps, type LaunchedReplacementLead, type LeadLaunchRequest, type LeadRelaunchDeps, type LeadRelaunchWiring,
} from "./work-group-lead-relaunch-launch.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";
import { withGroupSpawnLock } from "./work-group-spawn-lock.ts";
import { normalizeLeadRef } from "./work-group-supervisor-quota.ts";

const TAKEOVER_HEADING = "# Lead Takeover Context";
const ASK_STATE_TEXT: Readonly<Record<Exclude<AskState, "superseded">, string>> = {
  answered: "answered", waiting: "no answer yet", unrecorded: "no answer was recorded",
};
const OUTDATED_INBOX_NOTE = "The latest inbox could not be read, or an answer was still being delivered: answers given while the lead was being replaced may be missing below. Check an entry marked \"no answer yet\" before asking again.";
const MS_PER_MINUTE = 60_000;
const INBOX_TAIL_LIMIT = 30;
/** The labels a first launch writes, minus the account. Others on the old terminal, such as its pending report, stay behind. */
const PRESERVED_LEAD_LABEL_KEYS: readonly string[] = [
  "group", "orca.managed", "orca.project", "orca.role", "orca.ticket", "orca.model", "orca.provider", "orca.name", "orca.effort",
];

interface QuotaRelaunchThrottleOptions {
  readonly gapMinutes: number;
  readonly nowMs?: () => number;
}

export class QuotaRelaunchThrottle {
  private readonly gapMs: number;
  private readonly nowMs: () => number;
  private readonly lastByGroup = new Map<string, number>();

  constructor(options: QuotaRelaunchThrottleOptions) {
    this.gapMs = Math.max(0, options.gapMinutes) * MS_PER_MINUTE;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  lastRelaunchAt(groupId: string): number | null {
    return this.lastByGroup.get(groupId) ?? null;
  }

  tryAcquire(groupId: string, nowMs?: number): boolean {
    const current = nowMs ?? this.nowMs();
    const last = this.lastByGroup.get(groupId);
    if (last !== undefined && current - last < this.gapMs) return false;
    this.lastByGroup.set(groupId, current);
    return true;
  }
}

interface BuildLeadTakeoverPromptInput {
  readonly roster: WorkGroupRosterDoc;
  readonly inbox: readonly WorkGroupInboxEntry[];
  readonly newAccountAlias: string;
  readonly reason: string;
  readonly charterText?: string;
  /** The inbox may lack the latest answers; the prompt says so. */
  readonly inboxOutdated?: boolean;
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

/** The takeover prompt holds answers, which must not reach a log: whatever an error quotes of it is cut off. */
function describeLaunchError(err: unknown): string {
  const [message = ""] = (err instanceof Error ? err.message : String(err)).split(TAKEOVER_HEADING);
  return message;
}

function buildLeadCharterText(role?: Pick<RoleEntry, "id" | "charter" | "rootRoleId">): string {
  const bundle = resolveRoleCharterBundle(role?.id ?? "lead", role?.charter, undefined, role?.rootRoleId);
  return `${bundle.commonRules}\n\n${bundle.roleCharter}`;
}

function resolveTakeoverCharter(charterText: string | undefined): string {
  return charterText !== undefined && charterText.trim().length > 0 ? charterText.trim() : buildLeadCharterText();
}

export function buildLeadTakeoverPrompt(input: BuildLeadTakeoverPromptInput): string {
  const { roster } = input;
  const membersText = roster.members.length === 0
    ? "- (none)"
    : roster.members.map((m) => `- ${m.address} (role: ${m.role}, id: ${m.terminalId})`).join("\n");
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

interface RelaunchQuotaExhaustedLeadInput {
  readonly roster: WorkGroupRosterDoc;
  readonly inbox: readonly WorkGroupInboxEntry[];
  readonly leadTerminal: HerdrTerminal;
  readonly leadRole: RoleEntry;
  readonly aiProgram: AiProgramEntry;
  readonly machineId: string;
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly terminals: readonly HerdrTerminal[];
  readonly quotaOutput?: ListQuotaOutput;
  readonly accountRuntime?: AccountSelectionRuntime;
  readonly aiPrograms?: readonly AiProgramEntry[];
  readonly allRoles?: readonly RoleEntry[];
  readonly localCoreId?: string | null;
  readonly throttle: QuotaRelaunchThrottle;
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly reason: string;
  readonly nowMs?: number;
  /** Without all of it the relaunch is refused: a lead never starts without its own settings. */
  readonly launchWiring?: LeadRelaunchWiring;
}

type RelaunchQuotaExhaustedLeadResult =
  | { readonly ok: true; readonly newTerminalAddress: string; readonly newAccountAlias: string; readonly takeoverPrompt: string }
  | { readonly ok: false; readonly code: "throttled" | "no_alternate_account" | "launch_failed"; readonly reason: string };

type CasLeadUpdateOutcome =
  | { readonly ok: true; readonly previousLeadId: string }
  | { readonly ok: false; readonly reason: string };

function buildReplacementLabels(oldLabels: Readonly<Record<string, string>>, roster: WorkGroupRosterDoc, newAccountAlias: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const key of PRESERVED_LEAD_LABEL_KEYS) {
    const value = oldLabels[key];
    if (value !== undefined) labels[key] = value;
  }
  labels["group"] = oldLabels["group"] ?? roster.groupId;
  labels["orca.role"] = oldLabels["orca.role"] ?? "lead";
  labels["orca.account"] = newAccountAlias;
  return labels;
}

function matchesExpectedLead(currentLeadId: string, expectedLeadId: string, terminalAddress?: string): boolean {
  const currentNorm = normalizeLeadRef(currentLeadId);
  return currentNorm === normalizeLeadRef(expectedLeadId) || (terminalAddress !== undefined && currentNorm === normalizeLeadRef(terminalAddress));
}

async function stopSafely(dispatch: HerdrDispatchPort, address: string): Promise<string | null> {
  try {
    await stopMemberTerminal(dispatch, address);
    return null;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function updateRosterLeadTerminal(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: string;
  readonly expectedLeadId: string;
  readonly expectedTerminalAddress?: string;
  readonly newLeadAddress: string;
}): Promise<CasLeadUpdateOutcome> {
  try {
    return await casUpdateDoc<WorkGroupRosterDoc, CasLeadUpdateOutcome>({
      herdrClient: params.herdrClient, herdrDispatch: params.herdrDispatch,
      docName: workGroupRosterDocName(params.groupId),
      parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
      mutate: (current) => {
        if (current === null) return { nextDoc: null, shouldWrite: false, result: { ok: false, reason: `Work group "${params.groupId}" roster no longer exists` } };
        if (!matchesExpectedLead(current.leadTerminalId, params.expectedLeadId, params.expectedTerminalAddress)) {
          return { nextDoc: null, shouldWrite: false, result: { ok: false, reason: `Lead terminal changed concurrently to "${current.leadTerminalId}"` } };
        }
        return { nextDoc: { ...current, leadTerminalId: params.newLeadAddress }, shouldWrite: true, result: { ok: true, previousLeadId: current.leadTerminalId } };
      },
    });
  } catch (err: unknown) {
    return { ok: false, reason: `Failed to update the lead in the group roster (${failureCode(err)})` };
  }
}

async function failAndRollback(
  input: RelaunchQuotaExhaustedLeadInput, lead: LaunchedReplacementLead, reason: string, restoreLeadId?: string,
): Promise<RelaunchQuotaExhaustedLeadResult> {
  const notes: string[] = [];
  input.accountRuntime?.registry.releaseAddress(lead.address);
  const leftover = await lead.rollback();
  if (leftover !== null) notes.push(leftover);
  if (restoreLeadId !== undefined) {
    const restored = await updateRosterLeadTerminal({
      herdrClient: input.herdrClient, herdrDispatch: input.herdrDispatch,
      groupId: input.roster.groupId, expectedLeadId: lead.address, newLeadAddress: restoreLeadId,
    });
    if (!restored.ok) notes.push(`roster restore failed: ${restored.reason}`);
  }
  return { ok: false, code: "launch_failed", reason: notes.length > 0 ? `${reason} (${notes.join("; ")})` : reason };
}

/** Puts the chosen account in front of a complete launch command, resolving the binding the way the account was picked. */
export function resolveLaunchArgv(
  input: Pick<RelaunchQuotaExhaustedLeadInput, "accountBindings" | "machineId" | "localCoreId">, accountAlias: string, command: readonly string[],
): readonly string[] {
  const [innerCommand, ...innerArgs] = command;
  if (innerCommand === undefined) throw new Error("the lead launch command is empty");
  return wrapCommandWithAccountBinding({
    bindings: [...input.accountBindings], machineId: input.machineId, localCoreId: input.localCoreId, accountAlias, innerCommand, innerArgs,
  }).argv;
}

/** herdr-core names an unnamed terminal after its address; that is not a name to hand on. */
function replacementName({ leadTerminal, leadRole, roster }: RelaunchQuotaExhaustedLeadInput): string {
  const { name, address, labels } = leadTerminal;
  return typeof name === "string" && name.length > 0 && name !== address ? name : (labels["orca.name"] ?? `${leadRole.id}-${String(roster.issueNumber)}`);
}

function buildLaunchRequest(input: RelaunchQuotaExhaustedLeadInput, accountAlias: string, prompt: string): LeadLaunchRequest {
  const { roster, leadRole, leadTerminal } = input;
  return {
    groupId: roster.groupId, projectId: roster.projectId, issueNumber: roster.issueNumber,
    role: { ...leadRole, accountAlias }, program: input.aiProgram,
    wrapCommand: (command) => resolveLaunchArgv(input, accountAlias, command),
    cwd: leadTerminal.cwd, prompt, labels: buildReplacementLabels(leadTerminal.labels, roster, accountAlias),
    name: replacementName(input), parent: input.terminals.some((t) => t.address === leadTerminal.parent) ? leadTerminal.parent : null,
  };
}

const NOOP_ACCOUNT_LOG = { warn: (): void => undefined, info: (): void => undefined };

/**
 * Replacement pool for a quota relaunch: the lead role's own pool first, then every other compatible account
 * bound on its machine (a lead may always move to any usable bound account, as before the shared ranking).
 */
export function resolveRelaunchPool(input: RelaunchQuotaExhaustedLeadInput): readonly string[] {
  const own = normalizeRoleAccountAliases(input.leadRole.accountAlias);
  const reserved = buildProtectedLiaisonAliases(
    { allRoles: input.allRoles ?? [input.leadRole], aiPrograms: input.aiPrograms ?? [input.aiProgram], bindings: input.accountBindings, localCoreId: input.localCoreId ?? null },
    { capturedAtMs: input.nowMs ?? Date.now(), terminals: input.terminals }, input.quotaOutput ?? null,
  );
  const bound = input.accountBindings
    .filter((entry) => !reserved.has(entry.accountAlias))
    .filter((entry) => isLocalMachineBindingKey(entry.machineId, input.localCoreId) || entry.machineId === input.machineId)
    .filter((entry) => isAccountBindingCompatibleWithProgram(entry, input.aiProgram))
    .map((entry) => entry.accountAlias);
  return [...new Set([...own, ...bound])];
}

export async function selectReplacementAccount(input: RelaunchQuotaExhaustedLeadInput): Promise<SelectAccountForRoleResult> {
  const nowMs = input.nowMs ?? Date.now();
  const runtime = input.accountRuntime ?? createAccountSelectionRuntime({ logger: NOOP_ACCOUNT_LOG, now: () => nowMs });
  const quotaRead = input.quotaOutput === undefined ? await runtime.readQuota(false) : undefined;
  const quotaOutput = input.quotaOutput ?? (quotaRead?.ok === true ? quotaRead.output : undefined);
  const withQuota = quotaOutput !== undefined ? { ...input, quotaOutput } : input;
  const currentAlias = input.leadTerminal.labels["orca.account"] ?? normalizeRoleAccountAliases(input.leadRole.accountAlias)[0];
  return selectAccountForRole({
    runtime, role: { ...input.leadRole, accountAlias: [...resolveRelaunchPool(withQuota)] }, aiProgram: input.aiProgram,
    model: input.leadRole.model, targetMachineId: input.machineId, targetMachineKey: LOCAL_MACHINE_CODE,
    localCoreId: input.localCoreId ?? null, bindings: input.accountBindings, aiPrograms: input.aiPrograms ?? [input.aiProgram],
    allRoles: input.allRoles ?? [input.leadRole], snapshot: { capturedAtMs: nowMs, terminals: input.terminals },
    ...(quotaOutput !== undefined ? { quotaOutput } : {}),
    excludeAccountAliases: currentAlias !== undefined ? [currentAlias] : [],
  });
}

export function relaunchQuotaExhaustedLead(input: RelaunchQuotaExhaustedLeadInput): Promise<RelaunchQuotaExhaustedLeadResult> {
  return withGroupSpawnLock(input.roster.groupId, async () => {
    const selected = await selectReplacementAccount(input);
    if (!selected.ok) return { ok: false, code: "no_alternate_account", reason: selected.message } as const;
    try {
      return await relaunchOnAccount(input, selected.accountAlias, (address) => { selected.reservation.bind(address); });
    } finally {
      selected.reservation.release();
    }
  });
}

/**
 * The patrol read `input.inbox` before the old lead was stopped, and whatever was answered since then went to the old lead or the liaison.
 * `null`: not readable. A missing document counts as that too, since every group gets its inbox when it starts.
 */
async function readLatestInbox(input: RelaunchQuotaExhaustedLeadInput): Promise<readonly WorkGroupInboxEntry[] | null> {
  const { groupId } = input.roster;
  let error = "missing";
  try {
    const { value } = await readDocOrNull(input.herdrClient, workGroupInboxDocName(groupId), (raw) => WorkGroupInboxDocSchema.parse(raw));
    if (value !== null) return value.entries;
  } catch (err: unknown) {
    error = err instanceof Error ? err.name : typeof err;
  }
  input.accountRuntime?.logger.warn("lead_takeover_inbox_read_failed", { groupId, error });
  return null;
}

async function relaunchOnAccount(
  input: RelaunchQuotaExhaustedLeadInput, accountAlias: string, bindReservation: (address: string) => void,
): Promise<RelaunchQuotaExhaustedLeadResult> {
  const resolved = resolveLeadRelaunchDeps(input.launchWiring ?? {}, { herdrClient: input.herdrClient, herdrDispatch: input.herdrDispatch });
  if (!resolved.ok) return { ok: false, code: "launch_failed", reason: resolved.reason };
  if (!input.throttle.tryAcquire(input.roster.groupId, input.nowMs)) {
    return { ok: false, code: "throttled", reason: `Quota relaunch for group "${input.roster.groupId}" is within minimum cooldown interval` };
  }
  let charterText: string;
  try {
    charterText = buildLeadCharterText(input.leadRole);
  } catch (err: unknown) {
    return { ok: false, code: "launch_failed", reason: `The charter configured for role "${input.leadRole.id}" cannot be used (${failureCode(err)})` };
  }
  const promptInput = { roster: input.roster, inbox: input.inbox, newAccountAlias: accountAlias, reason: input.reason, charterText };
  return startAndHandOver(input, resolved.deps, { promptInput, bindReservation });
}

async function startAndHandOver(
  input: RelaunchQuotaExhaustedLeadInput, deps: LeadRelaunchDeps,
  next: { readonly promptInput: BuildLeadTakeoverPromptInput; readonly bindReservation: (address: string) => void },
): Promise<RelaunchQuotaExhaustedLeadResult> {
  const { promptInput } = next;
  const accountAlias = promptInput.newAccountAlias;
  const launched = await launchReplacementLead(
    deps, buildLaunchRequest(input, accountAlias, buildLeadTakeoverPrompt(promptInput)), () => stopSafely(input.herdrDispatch, input.leadTerminal.address),
  );
  if (!launched.ok) return { ok: false, code: "launch_failed", reason: launched.reason };
  const { lead } = launched;
  next.bindReservation(lead.address);
  const casOutcome = await updateRosterLeadTerminal({
    herdrClient: input.herdrClient, herdrDispatch: input.herdrDispatch, groupId: input.roster.groupId,
    expectedLeadId: input.roster.leadTerminalId, expectedTerminalAddress: input.leadTerminal.address, newLeadAddress: lead.address,
  });
  if (!casOutcome.ok) return failAndRollback(input, lead, casOutcome.reason);
  // Only now: from here on answers go straight to the new lead. One already on its way to the old lead is recorded after it was sent, so wait for that.
  const settled = await waitForAskLanes(input.herdrClient, input.roster.groupId);
  if (!settled) input.accountRuntime?.logger.warn("lead_takeover_answers_still_sending", { groupId: input.roster.groupId, waitedMs: ASK_LANES_WAIT_MS });
  const latestInbox = await readLatestInbox(input);
  const takeoverPrompt = buildLeadTakeoverPrompt({ ...promptInput, inbox: latestInbox ?? input.inbox, inboxOutdated: latestInbox === null || !settled });
  try {
    await input.herdrDispatch.sendToTerminal({ terminal: lead.address, text: takeoverPrompt });
  } catch (err: unknown) {
    return failAndRollback(input, lead, describeLaunchError(err), casOutcome.previousLeadId);
  }
  return { ok: true, newTerminalAddress: lead.address, newAccountAlias: accountAlias, takeoverPrompt };
}
