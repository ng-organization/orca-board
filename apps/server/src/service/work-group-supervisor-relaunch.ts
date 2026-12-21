import { resolveRoleCharterBundle } from "@orca-board/charters";
import {
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  wrapCommandWithAccountBinding,
  type AccountBindingEntry,
  type AiProgramEntry,
  type ListQuotaOutput,
  type RoleEntry,
  type WorkGroupInboxEntry,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { casUpdateDoc } from "./work-group-doc-cas.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";
import {
  accountMaxUsedPct,
  aiProgramToQuotaProvider,
  findQuotaAccountByAlias,
  isAccountQuotaExhausted,
  isCompatibleBindingAdapter,
} from "./work-group-supervisor-quota.ts";

const MS_PER_MINUTE = 60_000;
const INBOX_TAIL_LIMIT = 30;
const PRESERVED_LEAD_LABEL_KEYS: readonly string[] = ["group", "orca.role", "orca.name", "orca.ticket", "orca.model"];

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

interface SelectAlternateLeadAccountInput {
  readonly currentAccountAlias: string | undefined;
  readonly aiProgram: AiProgramEntry;
  readonly machineId: string;
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly terminals: readonly HerdrTerminal[];
  readonly quotaOutput?: ListQuotaOutput;
}

type SelectAlternateLeadAccountResult =
  | { readonly ok: true; readonly accountAlias: string; readonly binding: AccountBindingEntry }
  | { readonly ok: false; readonly reason: string };

interface RankedCandidate {
  readonly binding: AccountBindingEntry;
  readonly order: number;
  readonly liveCount: number;
  readonly usedPct: number;
}

function compareCandidates(a: RankedCandidate, b: RankedCandidate): number {
  if (a.liveCount !== b.liveCount) return a.liveCount - b.liveCount;
  if (a.usedPct !== b.usedPct) return a.usedPct - b.usedPct;
  return a.order - b.order;
}

function countLiveTerminalsByAccount(terminals: readonly HerdrTerminal[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const terminal of terminals) {
    if (terminal.state !== "live") continue;
    const alias = terminal.labels["orca.account"];
    if (alias !== undefined && alias.length > 0) {
      counts.set(alias, (counts.get(alias) ?? 0) + 1);
    }
  }
  return counts;
}

export function selectAlternateLeadAccount(input: SelectAlternateLeadAccountInput): SelectAlternateLeadAccountResult {
  const provider = aiProgramToQuotaProvider(input.aiProgram);
  const liveCounts = countLiveTerminalsByAccount(input.terminals);
  const candidates: RankedCandidate[] = [];
  for (let i = 0; i < input.accountBindings.length; i += 1) {
    const binding = input.accountBindings[i];
    if (binding === undefined || binding.machineId !== input.machineId) continue;
    if (binding.accountAlias === input.currentAccountAlias) continue;
    if (!isCompatibleBindingAdapter(binding, input.aiProgram)) continue;
    const account = findQuotaAccountByAlias(input.quotaOutput, binding.accountAlias, provider);
    if (account !== null && isAccountQuotaExhausted(account)) continue;
    candidates.push({
      binding,
      order: i,
      liveCount: liveCounts.get(binding.accountAlias) ?? 0,
      usedPct: accountMaxUsedPct(account),
    });
  }
  if (input.quotaOutput !== undefined) candidates.sort(compareCandidates);
  const chosen = candidates[0];
  if (chosen === undefined) {
    return { ok: false, reason: `No available alternate account binding for "${input.aiProgram.id}" on machine "${input.machineId}"` };
  }
  return { ok: true, accountAlias: chosen.binding.accountAlias, binding: chosen.binding };
}

interface BuildLeadTakeoverPromptInput {
  readonly roster: WorkGroupRosterDoc;
  readonly inbox: readonly WorkGroupInboxEntry[];
  readonly newAccountAlias: string;
  readonly reason: string;
  readonly charterText?: string;
}

function formatInboxLines(inbox: readonly WorkGroupInboxEntry[]): string {
  const recent = inbox.slice(-INBOX_TAIL_LIMIT);
  if (recent.length === 0) return "- (empty)";
  return recent
    .map((entry) => {
      const links = entry.links.length > 0 ? ` [${entry.links.join(", ")}]` : "";
      return `- #${String(entry.seq)} (${entry.kind}) from ${entry.from} (${entry.role}): ${entry.summary}${links}`;
    })
    .join("\n");
}

function resolveTakeoverCharter(charterText: string | undefined): string {
  if (charterText !== undefined && charterText.trim().length > 0) return charterText.trim();
  const bundle = resolveRoleCharterBundle("lead");
  return `${bundle.commonRules}\n\n${bundle.roleCharter}`;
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
    "# Lead Takeover Context",
    `- Group: ${roster.groupId}`,
    `- Issue: #${String(roster.issueNumber)}`,
    `- Previous Lead: ${roster.leadTerminalId}`,
    `- New Account: ${input.newAccountAlias}`,
    `- Switch Reason: ${input.reason}`,
    "",
    "## Worktrees",
    worktreesText,
    "",
    "## Members",
    membersText,
    "",
    `## Recent Inbox (last ${String(INBOX_TAIL_LIMIT)})`,
    formatInboxLines(input.inbox),
    "",
    "## Charter",
    resolveTakeoverCharter(input.charterText),
  ].join("\n");
}

interface LeadCommandBuilderInput {
  readonly roster: WorkGroupRosterDoc;
  readonly leadRole: RoleEntry;
  readonly aiProgram: AiProgramEntry;
  readonly accountAlias: string;
  readonly takeoverPrompt: string;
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
  readonly throttle: QuotaRelaunchThrottle;
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly reason: string;
  readonly nowMs?: number;
  readonly charterText?: string;
  readonly buildLeadCommand?: (input: LeadCommandBuilderInput) => readonly string[];
}

type RelaunchQuotaExhaustedLeadResult =
  | { readonly ok: true; readonly newTerminalAddress: string; readonly newAccountAlias: string; readonly takeoverPrompt: string }
  | { readonly ok: false; readonly code: "throttled" | "no_alternate_account" | "launch_failed"; readonly reason: string };

function buildReplacementLabels(
  oldLabels: Readonly<Record<string, string>>,
  roster: WorkGroupRosterDoc,
  newAccountAlias: string,
): Record<string, string> {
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

async function updateRosterLeadTerminal(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: string;
  readonly newLeadAddress: string;
}): Promise<void> {
  await casUpdateDoc<WorkGroupRosterDoc, boolean>({
    herdrClient: params.herdrClient,
    herdrDispatch: params.herdrDispatch,
    docName: workGroupRosterDocName(params.groupId),
    parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) =>
      current === null
        ? { nextDoc: null, shouldWrite: false, result: false }
        : { nextDoc: { ...current, leadTerminalId: params.newLeadAddress }, shouldWrite: true, result: true },
  });
}

function resolveLaunchArgv(input: RelaunchQuotaExhaustedLeadInput, accountAlias: string, takeoverPrompt: string): readonly string[] {
  const rawCommand = input.buildLeadCommand !== undefined
    ? input.buildLeadCommand({ roster: input.roster, leadRole: input.leadRole, aiProgram: input.aiProgram, accountAlias, takeoverPrompt })
    : (input.aiProgram.command ?? [input.aiProgram.id]);
  return wrapCommandWithAccountBinding({
    bindings: [...input.accountBindings],
    machineId: input.machineId,
    accountAlias,
    innerCommand: rawCommand[0] ?? input.aiProgram.id,
    innerArgs: rawCommand.slice(1),
  }).argv;
}

export async function relaunchQuotaExhaustedLead(input: RelaunchQuotaExhaustedLeadInput): Promise<RelaunchQuotaExhaustedLeadResult> {
  if (!input.throttle.tryAcquire(input.roster.groupId, input.nowMs)) {
    return { ok: false, code: "throttled", reason: `Quota relaunch for group "${input.roster.groupId}" is within minimum cooldown interval` };
  }
  const selected = selectAlternateLeadAccount({
    currentAccountAlias: input.leadTerminal.labels["orca.account"] ?? input.leadRole.accountAlias,
    aiProgram: input.aiProgram,
    machineId: input.machineId,
    accountBindings: input.accountBindings,
    terminals: input.terminals,
    ...(input.quotaOutput !== undefined ? { quotaOutput: input.quotaOutput } : {}),
  });
  if (!selected.ok) return { ok: false, code: "no_alternate_account", reason: selected.reason };
  const takeoverPrompt = buildLeadTakeoverPrompt({
    roster: input.roster,
    inbox: input.inbox,
    newAccountAlias: selected.accountAlias,
    reason: input.reason,
    ...(input.charterText !== undefined ? { charterText: input.charterText } : {}),
  });
  const argv = resolveLaunchArgv(input, selected.accountAlias, takeoverPrompt);
  await stopMemberTerminal(input.herdrDispatch, input.leadTerminal.address);
  let launched: HerdrTerminal;
  try {
    launched = await input.herdrDispatch.runTerminal({
      argv,
      cwd: input.leadTerminal.cwd,
      labels: buildReplacementLabels(input.leadTerminal.labels, input.roster, selected.accountAlias),
    });
  } catch (err: unknown) {
    return { ok: false, code: "launch_failed", reason: err instanceof Error ? err.message : String(err) };
  }
  await input.herdrDispatch.sendToTerminal({ terminal: launched.address, text: takeoverPrompt });
  await updateRosterLeadTerminal({
    herdrClient: input.herdrClient,
    herdrDispatch: input.herdrDispatch,
    groupId: input.roster.groupId,
    newLeadAddress: launched.address,
  });
  return { ok: true, newTerminalAddress: launched.address, newAccountAlias: selected.accountAlias, takeoverPrompt };
}
