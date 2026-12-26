import {
  LIAISON_ROLE_ID, LOCAL_MACHINE_CODE, type AgentSummary, type MachineCode,
  type OrchestrationLimits, type TerminalId, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { KnownCommandRule } from "../adapters/config-schema.ts";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { createProcessTreeCpuProbe, type ProcessTreeCpuProbe } from "../adapters/process-cpu-probe.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { recognizeAgentProvider } from "./agent-recognition.ts";
import { buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import type { BoardService } from "./board-service.ts";
import {
  inspectTerminals, type WatchdogJudgement, type WatchdogReasonKind, type WatchdogTerminalSnapshot,
} from "./watchdog-engine.ts";
import { buildAiTerminalSnapshot } from "./watchdog-inspect.ts";
import type { WatchdogSessionEndStore } from "./watchdog-session-end.ts";

const SCRIPTED_TERMINAL_LABEL = "orca.scripted";
const MS_PER_MINUTE = 60_000;
const SCREEN_READ_BUDGET_MS = 20_000;

export interface WatchdogPushNotice {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
}

export interface WatchdogPatrolState {
  readonly wokenKeys: Set<string>;
  readonly pushedKeys: Set<string>;
  readonly liaisonWakeAtMs: Map<string, number>;
  readonly pendingConfirmByAddress: Map<string, string>;
}

export function createWatchdogPatrolState(): WatchdogPatrolState {
  return {
    wokenKeys: new Set<string>(),
    pushedKeys: new Set<string>(),
    liaisonWakeAtMs: new Map<string, number>(),
    pendingConfirmByAddress: new Map<string, string>(),
  };
}

export interface WatchdogPatrolDeps {
  readonly herdrClient: Pick<HerdrClientPort, "readTerminalScreen">;
  readonly herdrDispatch: Pick<HerdrDispatchPort, "sendToTerminal">;
  readonly boardService?: Pick<BoardService, "listMachineStates"> & Partial<Pick<BoardService, "listAgents">>;
  readonly store?: Partial<Pick<StoragePort, "getAgentRecord">>;
  readonly knownCommands?: readonly KnownCommandRule[];
  readonly cpuProbe?: ProcessTreeCpuProbe;
  readonly limits: Pick<OrchestrationLimits, "stallMinutes" | "backgroundWaitMinutes" | "liaisonWaitMinutes">;
  readonly state: WatchdogPatrolState;
  readonly sessionEndStore?: WatchdogSessionEndStore;
  readonly pushOwner?: (notice: WatchdogPushNotice) => Promise<boolean>;
  readonly logger: Pick<ServerLogger, "warn">;
  readonly nowMs: number;
}

type PatrolOwnership =
  | { readonly kind: "liaison"; readonly scripted: boolean; readonly ambiguous: boolean }
  | { readonly kind: "ignore" }
  | { readonly kind: "product" }
  | { readonly kind: "helper_of_product"; readonly parent: HerdrTerminal }
  | { readonly kind: "helper_of_owner"; readonly parent: HerdrTerminal }
  | { readonly kind: "orphan_product" }
  | { readonly kind: "orphan_unknown" }
  | { readonly kind: "self_opened" };

interface ActiveLiaisonInfo {
  readonly terminal: HerdrTerminal;
  readonly ambiguous: boolean;
}

function bareAddress(ref: string): string {
  return ref.replace(/^m1:/u, "");
}

function displayName(terminal: HerdrTerminal): string {
  return terminal.labels["orca.name"] ?? terminal.name ?? terminal.address;
}

function isScriptedTerminal(terminal: HerdrTerminal): boolean {
  return terminal.labels[SCRIPTED_TERMINAL_LABEL] === "1";
}

function isAiTerminal(terminal: HerdrTerminal, deps: WatchdogPatrolDeps): boolean {
  return recognizeAgentProvider({
    terminal,
    persistedProvider: null,
    ...(deps.knownCommands !== undefined ? { extraCommands: deps.knownCommands } : {}),
  }) !== null;
}

function liaisonProjectOf(terminal: HerdrTerminal): string | null {
  const orcaProj = terminal.labels["orca.project"];
  if (orcaProj !== undefined && orcaProj.length > 0) return orcaProj;
  const scriptProj = terminal.labels["project"];
  return scriptProj !== undefined && scriptProj.length > 0 ? scriptProj : null;
}

function buildProductRegisteredRefs(rosters: readonly WorkGroupRosterDoc[]): ReadonlySet<string> {
  const refs = new Set<string>();
  for (const roster of rosters) {
    refs.add(bareAddress(roster.leadTerminalId));
    for (const member of roster.members) {
      refs.add(bareAddress(member.terminalId));
      refs.add(bareAddress(member.address));
    }
  }
  return refs;
}

function resolveActiveLiaisons(terminals: readonly HerdrTerminal[]): ReadonlyMap<string, ActiveLiaisonInfo> {
  const candidates = terminals.filter(
    (t) => t.state === "live" && t.labels["orca.role"] === LIAISON_ROLE_ID,
  );
  const candidateAddresses = new Set(candidates.map((t) => bareAddress(t.address)));
  const active = candidates.filter((t) => {
    const replaces = t.labels["orca.replaces"];
    if (replaces === undefined || replaces.length === 0) return true;
    return !candidateAddresses.has(bareAddress(replaces));
  });
  const byProject = new Map<string, HerdrTerminal[]>();
  for (const terminal of active) {
    const key = liaisonProjectOf(terminal) ?? "__none__";
    const bucket = byProject.get(key) ?? [];
    bucket.push(terminal);
    byProject.set(key, bucket);
  }
  const result = new Map<string, ActiveLiaisonInfo>();
  for (const bucket of byProject.values()) {
    const ambiguous = bucket.length > 1;
    for (const terminal of bucket) {
      result.set(bareAddress(terminal.address), { terminal, ambiguous });
    }
  }
  return result;
}

interface ParentChainInfo {
  readonly nearestLiveAi: HerdrTerminal | null;
  readonly finishedAiAncestors: readonly HerdrTerminal[];
  readonly hasMissingLink: boolean;
}

function walkParentChain(
  terminal: HerdrTerminal,
  byAddress: ReadonlyMap<string, HerdrTerminal>,
  deps: WatchdogPatrolDeps,
): ParentChainInfo {
  const visited = new Set<string>([bareAddress(terminal.address)]);
  const finishedAiAncestors: HerdrTerminal[] = [];
  let hasMissingLink = false;
  let currentRef = terminal.parent;
  while (currentRef !== null && currentRef.length > 0) {
    const key = bareAddress(currentRef);
    if (visited.has(key)) break;
    visited.add(key);
    const parent = byAddress.get(key);
    if (parent === undefined) {
      hasMissingLink = true;
      break;
    }
    if (isAiTerminal(parent, deps)) {
      if (parent.state === "live") {
        return { nearestLiveAi: parent, finishedAiAncestors, hasMissingLink };
      }
      finishedAiAncestors.push(parent);
    }
    currentRef = parent.parent;
  }
  return { nearestLiveAi: null, finishedAiAncestors, hasMissingLink };
}

function classifyTerminal(
  terminal: HerdrTerminal,
  byAddress: ReadonlyMap<string, HerdrTerminal>,
  productRefs: ReadonlySet<string>,
  activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>,
  deps: WatchdogPatrolDeps,
): PatrolOwnership {
  const key = bareAddress(terminal.address);
  const liaisonInfo = activeLiaisons.get(key);
  if (liaisonInfo !== undefined) {
    return { kind: "liaison", scripted: isScriptedTerminal(terminal), ambiguous: liaisonInfo.ambiguous };
  }
  if (isScriptedTerminal(terminal)) return { kind: "ignore" };
  if (productRefs.has(key)) return { kind: "product" };

  const chain = walkParentChain(terminal, byAddress, deps);
  if (chain.nearestLiveAi !== null) {
    const parent = chain.nearestLiveAi;
    if (isScriptedTerminal(parent)) return { kind: "ignore" };
    if (productRefs.has(bareAddress(parent.address))) return { kind: "helper_of_product", parent };
    return { kind: "helper_of_owner", parent };
  }
  if (chain.finishedAiAncestors.length > 0 || chain.hasMissingLink) {
    if (chain.finishedAiAncestors.some((a) => productRefs.has(bareAddress(a.address)))) {
      return { kind: "orphan_product" };
    }
    if (chain.finishedAiAncestors.some((a) => isScriptedTerminal(a))) return { kind: "ignore" };
    return { kind: "orphan_unknown" };
  }
  return { kind: "self_opened" };
}

function readMachineCodes(deps: WatchdogPatrolDeps): ReadonlyMap<string, MachineCode> {
  if (deps.boardService === undefined) return new Map();
  return new Map(deps.boardService.listMachineStates().map((m) => [m.hcMachineName, m.machineCode]));
}

function readBoardAgents(deps: WatchdogPatrolDeps): ReadonlyMap<TerminalId, AgentSummary> {
  if (deps.boardService?.listAgents === undefined) return new Map();
  const { projects } = deps.boardService.listAgents({ kind: "owner" });
  return new Map(projects.flatMap((project) => project.agents.map((agent) => [agent.terminalId, agent] as const)));
}

function reasonLabel(reasonKind: WatchdogReasonKind, ownBackground: boolean): string {
  switch (reasonKind) {
    case "quota_prompt": return "quota exhausted";
    case "trust_prompt": return "waiting on trust prompt";
    case "approval_prompt": return "waiting on permission approval prompt";
    case "terminal_error": return "terminal error";
    case "unexpected_exit": return "unexpected exit";
    case "lost_background_wait": return "background command ended without waking terminal";
    case "silent_timeout": return ownBackground ? "background command timed out without new output" : "silent timeout";
  }
}

function isOwnBackgroundJudgement(judgement: WatchdogJudgement): boolean {
  return judgement.actionKind === "wake_self" || judgement.reasonKind === "lost_background_wait";
}

function formatWakeMessage(terminal: HerdrTerminal, judgement: WatchdogJudgement, reasonKind: WatchdogReasonKind): string {
  const tail = judgement.evidence.screenTailLines.slice(-5).join(" | ");
  const ownBackground = isOwnBackgroundJudgement(judgement);
  return `[orca:watchdog] ${displayName(terminal)} (${terminal.address}) ${reasonLabel(reasonKind, ownBackground)} (silent ${String(judgement.evidence.silentMinutes)}m)${tail.length > 0 ? `. Screen: ${tail}` : ""}`;
}

async function sendWakeOnce(params: {
  readonly target: HerdrTerminal;
  readonly eventKey: string;
  readonly text: string;
  readonly deps: WatchdogPatrolDeps;
}): Promise<{ readonly kind: "sent" } | { readonly kind: "failed"; readonly reason: "wake_failed" }> {
  if (params.deps.state.wokenKeys.has(params.eventKey)) return { kind: "sent" };
  try {
    await params.deps.herdrDispatch.sendToTerminal({ terminal: params.target.address, text: params.text });
    params.deps.state.wokenKeys.add(params.eventKey);
    return { kind: "sent" };
  } catch (err: unknown) {
    params.deps.logger.warn("watchdog_patrol_wake_failed", {
      terminal: params.target.address,
      eventKey: params.eventKey,
      error: err instanceof Error ? err.message : String(err),
    });
    return { kind: "failed", reason: "wake_failed" };
  }
}

async function pushOwnerOnce(params: {
  readonly eventKey: string;
  readonly body: string;
  readonly tag: string;
  readonly deps: WatchdogPatrolDeps;
}): Promise<void> {
  if (params.deps.pushOwner === undefined || params.deps.state.pushedKeys.has(params.eventKey)) return;
  try {
    const delivered = await params.deps.pushOwner({ title: "orca-board", body: params.body, tag: params.tag });
    if (delivered) {
      params.deps.state.pushedKeys.add(params.eventKey);
    }
  } catch (err: unknown) {
    params.deps.logger.warn("watchdog_patrol_push_failed", {
      eventKey: params.eventKey,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function pickEscalationTarget(
  terminal: HerdrTerminal,
  byAddress: ReadonlyMap<string, HerdrTerminal>,
  productRefs: ReadonlySet<string>,
  activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>,
  deps: WatchdogPatrolDeps,
): HerdrTerminal | null {
  const chain = walkParentChain(terminal, byAddress, deps);
  if (chain.nearestLiveAi !== null) {
    const parentKey = bareAddress(chain.nearestLiveAi.address);
    if (productRefs.has(parentKey) || activeLiaisons.has(parentKey)) return chain.nearestLiveAi;
  }
  const firstLiaison = activeLiaisons.values().next().value;
  return firstLiaison?.terminal ?? null;
}

async function handleLiaisonJudgement(params: {
  readonly terminal: HerdrTerminal;
  readonly scripted: boolean;
  readonly ambiguous: boolean;
  readonly judgement: WatchdogJudgement;
  readonly reasonKind: WatchdogReasonKind;
  readonly eventKey: string;
  readonly deps: WatchdogPatrolDeps;
}): Promise<void> {
  const { terminal, scripted, ambiguous, judgement, reasonKind, eventKey, deps } = params;
  const name = displayName(terminal);
  const tag = `watchdog:${bareAddress(terminal.address)}`;
  const ambiguousNote = ambiguous ? " (ambiguous: multiple active liaisons)" : "";
  const ownBackground = isOwnBackgroundJudgement(judgement);
  const body = `Current liaison ${name}${ambiguousNote} · ${reasonLabel(reasonKind, ownBackground)}`;

  if (!ownBackground) {
    await pushOwnerOnce({ eventKey, body, tag, deps });
    return;
  }
  const wakeAt = deps.state.liaisonWakeAtMs.get(eventKey);
  if (wakeAt === undefined) {
    if (!scripted) {
      const wake = await sendWakeOnce({
        target: terminal,
        eventKey,
        text: formatWakeMessage(terminal, judgement, reasonKind),
        deps,
      });
      if (wake.kind !== "sent") return;
    }
    deps.state.liaisonWakeAtMs.set(eventKey, deps.nowMs);
    return;
  }
  if (deps.nowMs - wakeAt >= deps.limits.liaisonWaitMinutes * MS_PER_MINUTE) {
    await pushOwnerOnce({ eventKey, body, tag, deps });
  }
}

async function routeJudgement(params: {
  readonly terminal: HerdrTerminal;
  readonly ownership: PatrolOwnership;
  readonly judgement: WatchdogJudgement;
  readonly reasonKind: WatchdogReasonKind;
  readonly eventKey: string;
  readonly byAddress: ReadonlyMap<string, HerdrTerminal>;
  readonly productRefs: ReadonlySet<string>;
  readonly activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>;
  readonly deps: WatchdogPatrolDeps;
}): Promise<void> {
  const { terminal, ownership, judgement, reasonKind, eventKey, byAddress, productRefs, activeLiaisons, deps } = params;
  if (ownership.kind === "ignore") return;
  const name = displayName(terminal);
  const tag = `watchdog:${bareAddress(terminal.address)}`;
  const reason = reasonLabel(reasonKind, isOwnBackgroundJudgement(judgement));

  switch (ownership.kind) {
    case "liaison":
      await handleLiaisonJudgement({
        terminal,
        scripted: ownership.scripted,
        ambiguous: ownership.ambiguous,
        judgement,
        reasonKind,
        eventKey,
        deps,
      });
      return;
    case "product": {
      const target = pickEscalationTarget(terminal, byAddress, productRefs, activeLiaisons, deps);
      if (target !== null) {
        await sendWakeOnce({ target, eventKey, text: formatWakeMessage(terminal, judgement, reasonKind), deps });
      } else {
        await pushOwnerOnce({ eventKey, body: `${name} · ${reason}`, tag, deps });
      }
      return;
    }
    case "helper_of_product":
      await sendWakeOnce({ target: ownership.parent, eventKey, text: formatWakeMessage(terminal, judgement, reasonKind), deps });
      return;
    case "helper_of_owner":
      await pushOwnerOnce({ eventKey, body: `${name} (helper of ${displayName(ownership.parent)}) · ${reason}`, tag, deps });
      return;
    case "orphan_product": {
      const liaison = activeLiaisons.values().next().value?.terminal ?? null;
      if (liaison !== null) {
        await sendWakeOnce({ target: liaison, eventKey, text: formatWakeMessage(terminal, judgement, reasonKind), deps });
      } else {
        await pushOwnerOnce({ eventKey, body: `${name} (parent exited) · ${reason}`, tag, deps });
      }
      return;
    }
    case "orphan_unknown":
      await pushOwnerOnce({ eventKey, body: `${name} (parent exited, unknown parent) · ${reason}`, tag, deps });
      return;
    case "self_opened":
      await pushOwnerOnce({ eventKey, body: `${name} · ${reason}`, tag, deps });
      return;
  }
}

function shouldWaitForConfirm(
  terminal: HerdrTerminal,
  judgement: WatchdogJudgement,
  eventKey: string,
  state: WatchdogPatrolState,
): boolean {
  const addrKey = bareAddress(terminal.address);
  if (!judgement.confirmNextRound) {
    state.pendingConfirmByAddress.delete(addrKey);
    return false;
  }
  if (state.pendingConfirmByAddress.get(addrKey) === eventKey) {
    return false;
  }
  state.pendingConfirmByAddress.set(addrKey, eventKey);
  return true;
}

interface PatrolCandidate {
  readonly terminal: HerdrTerminal;
  readonly ownership: PatrolOwnership;
  readonly snapshot: WatchdogTerminalSnapshot;
}

function collectPatrolCandidates(
  deps: WatchdogPatrolDeps,
  terminals: readonly HerdrTerminal[],
  byAddress: ReadonlyMap<string, HerdrTerminal>,
  productRefs: ReadonlySet<string>,
  activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>,
): readonly PatrolCandidate[] {
  const machineCodes = readMachineCodes(deps);
  const boardAgents = readBoardAgents(deps);
  const candidates: PatrolCandidate[] = [];
  for (const terminal of terminals) {
    const { hcMachineName, rawLocalId } = parseHerdrAddress(terminal.address);
    const machineCode = hcMachineName === null ? LOCAL_MACHINE_CODE : (machineCodes.get(hcMachineName) ?? null);
    const scoped = machineCode === null ? null : buildScopedIds(machineCode, rawLocalId);
    const persistedProvider = scoped === null ? null : (deps.store?.getAgentRecord?.(scoped.agentId)?.provider ?? null);
    const provider = recognizeAgentProvider({
      terminal,
      persistedProvider,
      ...(deps.knownCommands !== undefined ? { extraCommands: deps.knownCommands } : {}),
    });
    if (provider === null) continue;
    const ownership = classifyTerminal(terminal, byAddress, productRefs, activeLiaisons, deps);
    if (ownership.kind === "ignore") continue;
    const agent = scoped === null ? undefined : boardAgents.get(scoped.terminalId);
    const sessionEndReason = deps.sessionEndStore?.get(terminal.address) ?? null;
    candidates.push({
      terminal,
      ownership,
      snapshot: buildAiTerminalSnapshot({ terminal, provider, machineCode, agent, sessionEndReason }),
    });
  }
  return candidates;
}

function createPatrolScreenReader(
  deps: WatchdogPatrolDeps,
  candidates: readonly PatrolCandidate[],
): (address: string, lines: number) => Promise<string> {
  const finishedAddresses = new Set(
    candidates.filter(({ terminal }) => terminal.state === "finished").map(({ terminal }) => terminal.address),
  );
  return async (address, lines) => {
    if (finishedAddresses.has(address)) throw new Error("not read: the terminal has finished");
    if (deps.herdrClient.readTerminalScreen === undefined) throw new Error("this herdr-core client cannot read screens");
    try {
      return (await deps.herdrClient.readTerminalScreen({ terminal: address, lines })).text;
    } catch (err: unknown) {
      if (extractHerdrRpcErrorKind(err) === "not_found") return "";
      throw err;
    }
  };
}

export async function runWholeMachinePatrol(
  deps: WatchdogPatrolDeps,
  terminals: readonly HerdrTerminal[],
  rosters: readonly WorkGroupRosterDoc[],
): Promise<number> {
  const byAddress = new Map<string, HerdrTerminal>(terminals.map((t) => [bareAddress(t.address), t]));
  const productRefs = buildProductRegisteredRefs(rosters);
  const activeLiaisons = resolveActiveLiaisons(terminals);
  const candidates = collectPatrolCandidates(deps, terminals, byAddress, productRefs, activeLiaisons);
  if (candidates.length === 0) return 0;

  const judgements = await inspectTerminals({
    snapshots: candidates.map(({ snapshot }) => snapshot),
    probes: {
      readScreen: createPatrolScreenReader(deps, candidates),
      cpu: deps.cpuProbe ?? createProcessTreeCpuProbe(),
      screenDeadline: AbortSignal.timeout(SCREEN_READ_BUDGET_MS),
    },
    stallMinutes: deps.limits.stallMinutes,
    backgroundWaitMinutes: deps.limits.backgroundWaitMinutes,
    nowMs: deps.nowMs,
  });

  for (let idx = 0; idx < candidates.length; idx += 1) {
    const candidate = candidates[idx];
    const judgement = judgements[idx];
    if (candidate === undefined || judgement === undefined) continue;
    if (judgement.verdict !== "stuck" || judgement.reasonKind === null || judgement.eventKey === null) {
      deps.state.pendingConfirmByAddress.delete(bareAddress(candidate.terminal.address));
      continue;
    }
    const eventKey = `${bareAddress(candidate.terminal.address)}|${judgement.eventKey}`;
    if (shouldWaitForConfirm(candidate.terminal, judgement, eventKey, deps.state)) {
      continue;
    }
    await routeJudgement({
      terminal: candidate.terminal,
      ownership: candidate.ownership,
      judgement,
      reasonKind: judgement.reasonKind,
      eventKey,
      byAddress,
      productRefs,
      activeLiaisons,
      deps,
    });
  }

  return candidates.length;
}
