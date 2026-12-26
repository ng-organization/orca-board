import {
  LOCAL_MACHINE_CODE, isAccountBindingCompatibleWithProgram, isLocalMachineBindingKey, normalizeRoleAccountAliases, wrapCommandWithAccountBinding,
  type AccountBindingEntry, type AiProgramEntry, type ListQuotaOutput, type RoleEntry, type TrustConfirmed, type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createAccountSelectionRuntime, type AccountSelectionRuntime } from "./work-group-account-runtime.ts";
import { buildProtectedLiaisonAliases, selectAccountForRole, type SelectAccountForRoleResult } from "./work-group-account-select.ts";
import { handOverLead, type LeadHandover } from "./work-group-lead-handover.ts";
import type { LeadLaunchRequest } from "./work-group-lead-launch.ts";
import {
  buildReplacementLabels, resolveLeadRelaunchDeps, resolveReplacementPlacement, type LeadRelaunchDeps, type LeadRelaunchWiring,
} from "./work-group-lead-relaunch-launch.ts";
import { buildLeadCharterText } from "./work-group-lead-takeover-prompt.ts";
import type { ResolvedSpawnTargetMachine } from "./work-group-spawn-checks.ts";
import { withGroupSpawnLock } from "./work-group-spawn-lock.ts";
import { checkRoleAccountCommands } from "./work-group-spawn-wiring.ts";

export { buildLeadTakeoverPrompt } from "./work-group-lead-takeover-prompt.ts";

const MS_PER_MINUTE = 60_000;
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

interface RelaunchQuotaExhaustedLeadInput {
  readonly roster: WorkGroupRosterDoc;
  readonly inbox: readonly WorkGroupInboxEntry[];
  readonly leadTerminal: HerdrTerminal;
  readonly leadRole: RoleEntry;
  readonly aiProgram: AiProgramEntry;
  readonly machineId: string;
  readonly target?: ResolvedSpawnTargetMachine;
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
  /** Runs after account selection and cooldown, before staging anything on the target machine. */
  readonly beforeLaunch?: () => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  /** Without all of it the relaunch is refused: a lead never starts without its own settings. */
  readonly launchWiring?: LeadRelaunchWiring;
}

type RelaunchQuotaExhaustedLeadResult =
  | { readonly ok: true; readonly newTerminalAddress: string; readonly newAccountAlias: string; readonly takeoverPrompt: string; readonly trustConfirmed?: TrustConfirmed }
  | { readonly ok: false; readonly code: "throttled" | "no_alternate_account" | "launch_failed"; readonly reason: string };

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

function buildLaunchRequest(input: RelaunchQuotaExhaustedLeadInput, accountAlias: string, prompt: string): LeadLaunchRequest {
  const { roster, leadRole, leadTerminal } = input;
  return {
    groupId: roster.groupId, projectId: roster.projectId, issueNumber: roster.issueNumber,
    role: { ...leadRole, accountAlias }, program: input.aiProgram,
    ...(input.target !== undefined ? { target: input.target } : {}),
    wrapCommand: (command) => resolveLaunchArgv(input, accountAlias, command),
    cwd: leadTerminal.cwd, prompt, labels: buildReplacementLabels(leadTerminal.labels, roster, accountAlias),
    ...resolveReplacementPlacement({ previous: leadTerminal, terminals: input.terminals, roleId: leadRole.id, issueNumber: roster.issueNumber }),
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
  const isLocalTarget = input.target?.isLocal ?? true;
  const bound = input.accountBindings
    .filter((entry) => !reserved.has(entry.accountAlias))
    .filter((entry) => (isLocalTarget && isLocalMachineBindingKey(entry.machineId, input.localCoreId)) || entry.machineId === input.machineId)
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
    model: input.leadRole.model, targetMachineId: input.machineId, targetMachineKey: input.target?.machineCode ?? LOCAL_MACHINE_CODE,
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
      const refused = checkRoleAccountCommands({ ...input, role: { accountAlias: selected.accountAlias }, program: input.aiProgram });
      if (refused !== null) return { ok: false, code: "launch_failed", reason: refused.message } as const;
      return await relaunchOnAccount(input, selected.accountAlias, (address) => { selected.reservation.bind(address); });
    } finally {
      selected.reservation.release();
    }
  });
}

async function relaunchOnAccount(
  input: RelaunchQuotaExhaustedLeadInput, accountAlias: string, bindReservation: (address: string) => void,
): Promise<RelaunchQuotaExhaustedLeadResult> {
  const resolved = resolveLeadRelaunchDeps(
    input.launchWiring ?? {},
    { herdrClient: input.herdrClient, herdrDispatch: input.herdrDispatch },
    input.target?.isLocal ?? true,
  );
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
  if (input.beforeLaunch !== undefined) {
    const ready = await input.beforeLaunch();
    if (!ready.ok) return { ok: false, code: "launch_failed", reason: ready.reason };
  }
  return startAndHandOver(input, resolved.deps, { newAccountAlias: accountAlias, reason: input.reason, charterText }, bindReservation);
}

async function startAndHandOver(
  input: RelaunchQuotaExhaustedLeadInput, deps: LeadRelaunchDeps, prompt: LeadHandover["prompt"], bindReservation: (address: string) => void,
): Promise<RelaunchQuotaExhaustedLeadResult> {
  const accountAlias = prompt.newAccountAlias;
  const done = await handOverLead({
    deps, roster: input.roster, inbox: input.inbox, terminals: input.terminals, previous: input.leadTerminal, program: input.aiProgram, prompt,
    buildRequest: (text) => buildLaunchRequest(input, accountAlias, text),
    account: { bind: bindReservation, release: (address) => { input.accountRuntime?.registry.releaseAddress(address); } },
    warn: (event, fields) => { input.accountRuntime?.logger.warn(event, fields); },
  });
  if (!done.ok) return { ok: false, code: "launch_failed", reason: done.reason };
  return {
    ok: true,
    newTerminalAddress: done.address,
    newAccountAlias: accountAlias,
    takeoverPrompt: done.takeoverPrompt,
    ...(done.trustConfirmed !== undefined ? { trustConfirmed: done.trustConfirmed } : {}),
  };
}
