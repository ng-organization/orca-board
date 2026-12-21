import {
  LOCAL_MACHINE_CODE, buildAccountIdentityKey, resolveQuotaProviderForAiProgram, resolveQuotaProviderForBindingAdapter,
  type AccountBindingEntry, type AccountLoadMetrics, type AiProgramEntry, type QuotaProvider, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { parseHerdrAddress } from "./board-helpers.ts";
import type { AccountReservationRegistry, AccountSnapshot } from "./work-group-account-reservations.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

interface LoadEntry {
  readonly identityKey: string;
  readonly machineKey: string;
}

export interface OfflineMemberLoad {
  readonly accountAlias: string;
  readonly identityDomain: string;
  readonly machineKey: string;
}

export interface ManualProcessLoad {
  readonly accountAlias: string;
  readonly identityDomain: string;
  readonly count: number;
}

export function identityDomainOfProgram(program: Pick<AiProgramEntry, "adapter">): string {
  return resolveQuotaProviderForAiProgram(program) ?? program.adapter;
}

function terminalMachineKey(terminal: Pick<HerdrTerminal, "address">): string {
  return parseHerdrAddress(terminal.address).hcMachineName ?? LOCAL_MACHINE_CODE;
}

/** Live account-labelled terminals of a snapshot as load entries (a terminal without a provider label counts for the target domain). */
function snapshotEntries(
  snapshot: AccountSnapshot, aiPrograms: readonly AiProgramEntry[], fallbackDomain: string,
): LoadEntry[] {
  const entries: LoadEntry[] = [];
  for (const terminal of snapshot.terminals) {
    const alias = terminal.labels["orca.account"];
    if (terminal.state !== "live" || alias === undefined || alias.length === 0) continue;
    const provider = terminal.labels["orca.provider"];
    const program = provider !== undefined ? aiPrograms.find((candidate) => candidate.id === provider) : undefined;
    const domain = program !== undefined ? identityDomainOfProgram(program) : fallbackDomain;
    entries.push({ identityKey: buildAccountIdentityKey(domain, alias), machineKey: terminalMachineKey(terminal) });
  }
  return entries;
}

export interface BuildAccountLoadsInput {
  readonly snapshot: AccountSnapshot;
  readonly registry: AccountReservationRegistry;
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly targetDomain: string;
  readonly targetMachineKey: string;
  readonly offlineMembers: readonly OfflineMemberLoad[];
  readonly manualProcesses: readonly ManualProcessLoad[];
}

/**
 * Full account load union: live terminals of the snapshot, active roster members on offline devices,
 * manually started local processes, and in-flight reservations not yet visible in this snapshot.
 */
export function buildAccountLoads(input: BuildAccountLoadsInput): Record<string, AccountLoadMetrics> {
  const entries: LoadEntry[] = [
    ...snapshotEntries(input.snapshot, input.aiPrograms, input.targetDomain),
    ...input.registry.countedAgainst(input.snapshot),
    ...input.offlineMembers.map((member) => ({
      identityKey: buildAccountIdentityKey(member.identityDomain, member.accountAlias), machineKey: member.machineKey,
    })),
  ];
  for (const manual of input.manualProcesses) {
    for (let i = 0; i < manual.count; i += 1) {
      entries.push({ identityKey: buildAccountIdentityKey(manual.identityDomain, manual.accountAlias), machineKey: LOCAL_MACHINE_CODE });
    }
  }
  const loads = new Map<string, { global: number; target: number }>();
  for (const entry of entries) {
    const current = loads.get(entry.identityKey) ?? { global: 0, target: 0 };
    current.global += 1;
    if (entry.machineKey === input.targetMachineKey) current.target += 1;
    loads.set(entry.identityKey, current);
  }
  const result: Record<string, AccountLoadMetrics> = {};
  for (const [key, value] of loads) {
    result[key] = { effectiveGlobalLoad: value.global, effectiveTargetMachineLoad: value.target };
  }
  return result;
}

/** Active roster members whose terminal is on an offline device and therefore absent from the live snapshot. */
export function collectOfflineMemberLoads(
  rosters: readonly WorkGroupRosterDoc[], machineCtx: MachineLookupContext,
  snapshot: AccountSnapshot, aiPrograms: readonly AiProgramEntry[],
): OfflineMemberLoad[] {
  const present = new Set(snapshot.terminals.map((terminal) => terminal.address));
  const loads: OfflineMemberLoad[] = [];
  for (const roster of rosters) {
    for (const member of roster.members) {
      const alias = member.accountSelection?.selectedAlias;
      if (alias === undefined || alias === null || present.has(member.address)) continue;
      const ref = resolveTerminalRef(member.terminalId, machineCtx);
      if (!ref.isOffline) continue;
      const program = aiPrograms.find((candidate) => candidate.id === member.aiProgram);
      if (program === undefined) continue;
      loads.push({
        accountAlias: alias, identityDomain: identityDomainOfProgram(program),
        machineKey: parseHerdrAddress(ref.address).hcMachineName ?? LOCAL_MACHINE_CODE,
      });
    }
  }
  return loads;
}

/**
 * Local processes started by hand (no `orca.account` label): per account, the processes reported by the quota
 * tool minus the live local terminals already counted through their labels.
 */
export function collectManualProcessLoads(params: {
  readonly runningCounts: ReadonlyMap<string, number>;
  readonly bindings: readonly AccountBindingEntry[];
  readonly snapshot: AccountSnapshot;
  readonly identityDomain: string;
  readonly quotaProvider: QuotaProvider;
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly isLocalBinding: (binding: AccountBindingEntry) => boolean;
}): ManualProcessLoad[] {
  const labelled = new Map<string, number>();
  for (const terminal of params.snapshot.terminals) {
    const alias = terminal.labels["orca.account"];
    const program = params.aiPrograms.find((candidate) => candidate.id === terminal.labels["orca.provider"]);
    const sameDomain = program === undefined || identityDomainOfProgram(program) === params.identityDomain;
    if (terminal.state === "live" && sameDomain && alias !== undefined && terminalMachineKey(terminal) === LOCAL_MACHINE_CODE) {
      labelled.set(alias, (labelled.get(alias) ?? 0) + 1);
    }
  }
  const loads: ManualProcessLoad[] = [];
  for (const binding of params.bindings) {
    if (binding.accountRef === undefined || !params.isLocalBinding(binding)) continue;
    if (resolveQuotaProviderForBindingAdapter(binding.adapter) !== params.quotaProvider) continue;
    const running = params.runningCounts.get(binding.accountRef) ?? 0;
    const manual = running - (labelled.get(binding.accountAlias) ?? 0);
    if (manual > 0) loads.push({ accountAlias: binding.accountAlias, identityDomain: params.identityDomain, count: manual });
  }
  return loads;
}
