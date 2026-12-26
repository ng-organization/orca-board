import {
  LIAISON_ROLE_ID, LOCAL_MACHINE_CODE, type AgentSummary, type MachineCode,
  type OrchestrationLimits, type TerminalId, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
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
import { classifyTerminalExit } from "./status-calculator.ts";
import {
  inspectTerminals, type WatchdogJudgement, type WatchdogReasonKind, type WatchdogTerminalSnapshot,
} from "./watchdog-engine.ts";
import { buildAiTerminalSnapshot, recognizeWatchdogProvider } from "./watchdog-inspect.ts";
import type { WatchdogSessionEndStore } from "./watchdog-session-end.ts";

const SCRIPTED_TERMINAL_LABEL = "orca.scripted";
const MS_PER_MINUTE = 60_000;
const SCREEN_READ_BUDGET_MS = 20_000;
const DEFAULT_PARENT_WAIT_MINUTES = 5;
const MAX_PATROL_ENTRIES = 5_000;

export interface WatchdogPushNotice {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly agentId?: string;
  readonly agentName?: string;
  readonly parentName?: string;
  readonly reasonKind?: WatchdogReasonKind;
  readonly formatBody?: (filteredAgentName: string, locale: Locale, filteredParentName?: string) => string;
}

export interface WatchdogPatrolState {
  readonly wokenKeys: Set<string>;
  readonly pushedKeys: Set<string>;
  readonly liaisonWakeAtMs: Map<string, number>;
  readonly helperParentWakeAtMs: Map<string, number>;
  readonly pendingConfirmByAddress: Map<string, string>;
  readonly pendingWakeEvidenceByKey: Map<string, WatchdogJudgement["evidence"]["waitingOn"]>;
  readonly suppressedHelperTerminalIds: Set<string>;
}

export function createWatchdogPatrolState(): WatchdogPatrolState {
  return {
    wokenKeys: new Set<string>(),
    pushedKeys: new Set<string>(),
    liaisonWakeAtMs: new Map<string, number>(),
    helperParentWakeAtMs: new Map<string, number>(),
    pendingConfirmByAddress: new Map<string, string>(),
    pendingWakeEvidenceByKey: new Map<string, WatchdogJudgement["evidence"]["waitingOn"]>(),
    suppressedHelperTerminalIds: new Set<string>(),
  };
}

export interface WatchdogPatrolDeps {
  readonly herdrClient: Pick<HerdrClientPort, "readTerminalScreen">;
  readonly herdrDispatch: Pick<HerdrDispatchPort, "sendToTerminal">;
  readonly boardService?: Pick<BoardService, "listMachineStates"> & Partial<Pick<BoardService, "listAgents" | "pollMachinesOnce">>;
  readonly store?: Partial<Pick<StoragePort, "getAgentRecord">>;
  readonly knownCommands?: readonly KnownCommandRule[];
  readonly cpuProbe?: ProcessTreeCpuProbe;
  readonly limits: Pick<OrchestrationLimits, "stallMinutes" | "backgroundWaitMinutes" | "liaisonWaitMinutes"> & { readonly parentWaitMinutes?: number };
  readonly state: WatchdogPatrolState;
  readonly sessionEndStore?: WatchdogSessionEndStore;
  readonly legacyCoveredLeadEvents?: ReadonlySet<string>;
  readonly locale?: Locale;
  readonly pushOwner?: (notice: WatchdogPushNotice) => Promise<boolean>;
  readonly logger: Pick<ServerLogger, "warn">;
  readonly nowMs: number;
}

type PatrolOwnership =
  | { readonly kind: "liaison"; readonly scripted: boolean; readonly ambiguous: boolean }
  | { readonly kind: "ignore" }
  | { readonly kind: "product"; readonly project: string | null }
  | { readonly kind: "helper_of_product"; readonly parent: HerdrTerminal; readonly project: string | null }
  | { readonly kind: "helper_of_owner"; readonly parent: HerdrTerminal }
  | { readonly kind: "orphan_product"; readonly project: string | null }
  | { readonly kind: "orphan_unknown" }
  | { readonly kind: "self_opened" };

interface ActiveLiaisonInfo {
  readonly terminal: HerdrTerminal;
  readonly project: string | null;
  readonly ambiguous: boolean;
}

interface MachineMaps {
  readonly nameByCode: ReadonlyMap<string, string>;
  readonly codeByName: ReadonlyMap<string, MachineCode>;
}

function trimSet(set: Set<string>, limit = MAX_PATROL_ENTRIES): void {
  while (set.size > limit) {
    const first = set.values().next().value;
    if (first === undefined) break;
    set.delete(first);
  }
}

function trimMap<V>(map: Map<string, V>, limit = MAX_PATROL_ENTRIES): void {
  while (map.size > limit) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

function buildMachineMaps(deps: WatchdogPatrolDeps): MachineMaps {
  const nameByCode = new Map<string, string>();
  const codeByName = new Map<string, MachineCode>();
  for (const m of deps.boardService?.listMachineStates() ?? []) {
    nameByCode.set(m.machineCode, m.hcMachineName);
    codeByName.set(m.hcMachineName, m.machineCode);
  }
  return { nameByCode, codeByName };
}

function canonicalAddress(ref: string, maps?: MachineMaps): string {
  const withoutLocal = ref.replace(/^m1:/u, "");
  const colonIdx = withoutLocal.indexOf(":");
  if (colonIdx > 0 && maps !== undefined) {
    const code = withoutLocal.slice(0, colonIdx);
    const localId = withoutLocal.slice(colonIdx + 1);
    const name = maps.nameByCode.get(code);
    if (name !== undefined) return `${name}/${localId}`;
  }
  return withoutLocal;
}

function scopedAgentIdOf(terminal: HerdrTerminal, maps: MachineMaps): string {
  const { hcMachineName, rawLocalId } = parseHerdrAddress(terminal.address);
  if (hcMachineName === null) return `${LOCAL_MACHINE_CODE}:${rawLocalId}`;
  const code = maps.codeByName.get(hcMachineName);
  return code !== undefined ? `${code}:${rawLocalId}` : terminal.address;
}

function displayName(terminal: HerdrTerminal): string {
  return terminal.labels["orca.name"] ?? terminal.name ?? terminal.address;
}

function isScriptedTerminal(terminal: HerdrTerminal): boolean {
  return terminal.labels[SCRIPTED_TERMINAL_LABEL] === "1";
}

function isSideTaskTerminal(terminal: HerdrTerminal): boolean {
  return terminal.labels["orca.side"] === "1" || (terminal.labels["group"] === "side" && terminal.labels["orca.managed"] === "1");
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

interface ProductRegistry {
  readonly refs: ReadonlySet<string>;
  readonly projectByRef: ReadonlyMap<string, string>;
}

function buildProductRegistry(
  rosters: readonly WorkGroupRosterDoc[],
  terminals: readonly HerdrTerminal[],
  maps: MachineMaps,
): ProductRegistry {
  const refs = new Set<string>();
  const projectByRef = new Map<string, string>();
  const register = (rawRef: string, project: string | null): void => {
    const key = canonicalAddress(rawRef, maps);
    refs.add(key);
    if (project !== null && project.length > 0) projectByRef.set(key, project);
  };
  for (const roster of rosters) {
    register(roster.leadTerminalId, roster.projectId);
    for (const member of roster.members) {
      register(member.terminalId, roster.projectId);
      register(member.address, roster.projectId);
    }
  }
  for (const terminal of terminals) {
    if (isSideTaskTerminal(terminal)) {
      register(terminal.address, liaisonProjectOf(terminal));
    }
  }
  return { refs, projectByRef };
}

function resolveActiveLiaisons(terminals: readonly HerdrTerminal[], maps: MachineMaps): ReadonlyMap<string, ActiveLiaisonInfo> {
  const liveCandidates = terminals.filter(
    (term) => term.state === "live" && term.labels["orca.role"] === LIAISON_ROLE_ID,
  );
  const liveAddresses = new Set(liveCandidates.map((term) => canonicalAddress(term.address, maps)));
  const activeLive = liveCandidates.filter((term) => {
    const replaces = term.labels["orca.replaces"];
    if (replaces === undefined || replaces.length === 0) return true;
    return !liveAddresses.has(canonicalAddress(replaces, maps));
  });
  const byProject = new Map<string, HerdrTerminal[]>();
  for (const terminal of activeLive) {
    const key = liaisonProjectOf(terminal) ?? "__none__";
    const bucket = byProject.get(key) ?? [];
    bucket.push(terminal);
    byProject.set(key, bucket);
  }
  const result = new Map<string, ActiveLiaisonInfo>();
  for (const bucket of byProject.values()) {
    const ambiguous = bucket.length > 1;
    for (const terminal of bucket) {
      result.set(canonicalAddress(terminal.address, maps), {
        terminal,
        project: liaisonProjectOf(terminal),
        ambiguous,
      });
    }
  }
  for (const terminal of terminals) {
    if (terminal.state !== "finished" || terminal.labels["orca.role"] !== LIAISON_ROLE_ID) continue;
    if (classifyTerminalExit(terminal) !== "crashed") continue;
    const project = liaisonProjectOf(terminal);
    const projectKey = project ?? "__none__";
    if (byProject.has(projectKey)) continue;
    result.set(canonicalAddress(terminal.address, maps), { terminal, project, ambiguous: false });
  }
  return result;
}

interface ParentChainInfo {
  readonly nearestLiveAi: HerdrTerminal | null;
  readonly allAiAncestors: readonly HerdrTerminal[];
  readonly finishedAiAncestors: readonly HerdrTerminal[];
  readonly hasMissingLink: boolean;
}

function walkParentChain(
  terminal: HerdrTerminal,
  byAddress: ReadonlyMap<string, HerdrTerminal>,
  deps: WatchdogPatrolDeps,
  maps: MachineMaps,
): ParentChainInfo {
  const visited = new Set<string>([canonicalAddress(terminal.address, maps)]);
  const allAiAncestors: HerdrTerminal[] = [];
  const finishedAiAncestors: HerdrTerminal[] = [];
  let nearestLiveAi: HerdrTerminal | null = null;
  let hasMissingLink = false;
  let currentRef = terminal.parent;
  while (currentRef !== null && currentRef.length > 0) {
    const key = canonicalAddress(currentRef, maps);
    if (visited.has(key)) break;
    visited.add(key);
    const parent = byAddress.get(key);
    if (parent === undefined) {
      hasMissingLink = true;
      break;
    }
    if (isAiTerminal(parent, deps)) {
      allAiAncestors.push(parent);
      if (parent.state === "live") nearestLiveAi ??= parent;
      else finishedAiAncestors.push(parent);
    }
    currentRef = parent.parent;
  }
  return { nearestLiveAi, allAiAncestors, finishedAiAncestors, hasMissingLink };
}

function findProductProjectInAncestors(
  ancestors: readonly HerdrTerminal[],
  productRegistry: ProductRegistry,
  activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>,
  maps: MachineMaps,
): { readonly isProduct: boolean; readonly project: string | null } {
  for (const anc of ancestors) {
    const key = canonicalAddress(anc.address, maps);
    if (productRegistry.refs.has(key)) {
      return { isProduct: true, project: productRegistry.projectByRef.get(key) ?? liaisonProjectOf(anc) };
    }
    const liaison = activeLiaisons.get(key);
    if (liaison !== undefined) {
      return { isProduct: true, project: liaison.project };
    }
  }
  return { isProduct: false, project: null };
}

function classifyTerminal(
  terminal: HerdrTerminal,
  byAddress: ReadonlyMap<string, HerdrTerminal>,
  productRegistry: ProductRegistry,
  activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>,
  deps: WatchdogPatrolDeps,
  maps: MachineMaps,
): PatrolOwnership {
  const key = canonicalAddress(terminal.address, maps);
  const liaisonInfo = activeLiaisons.get(key);
  if (liaisonInfo !== undefined) {
    return { kind: "liaison", scripted: isScriptedTerminal(terminal), ambiguous: liaisonInfo.ambiguous };
  }
  if (isScriptedTerminal(terminal)) return { kind: "ignore" };
  const chain = walkParentChain(terminal, byAddress, deps, maps);
  if (productRegistry.refs.has(key)) {
    const project = productRegistry.projectByRef.get(key) ?? liaisonProjectOf(terminal);
    return chain.nearestLiveAi !== null
      ? { kind: "helper_of_product", parent: chain.nearestLiveAi, project }
      : { kind: "product", project };
  }
  const productAncestor = findProductProjectInAncestors(chain.allAiAncestors, productRegistry, activeLiaisons, maps);
  if (productAncestor.isProduct) {
    return chain.nearestLiveAi !== null
      ? { kind: "helper_of_product", parent: chain.nearestLiveAi, project: productAncestor.project }
      : { kind: "orphan_product", project: productAncestor.project };
  }
  if (chain.allAiAncestors.some((anc) => isScriptedTerminal(anc))) return { kind: "ignore" };
  if (chain.nearestLiveAi !== null) return { kind: "helper_of_owner", parent: chain.nearestLiveAi };
  if (chain.finishedAiAncestors.length > 0 || chain.hasMissingLink) return { kind: "orphan_unknown" };
  return { kind: "self_opened" };
}

async function resolveMachineCodes(deps: WatchdogPatrolDeps, terminals: readonly HerdrTerminal[]): Promise<MachineMaps> {
  let maps = buildMachineMaps(deps);
  const hasUnknown = terminals.some((terminal) => {
    const { hcMachineName } = parseHerdrAddress(terminal.address);
    return hcMachineName !== null && !maps.codeByName.has(hcMachineName);
  });
  if (hasUnknown && deps.boardService?.pollMachinesOnce !== undefined) {
    try {
      await deps.boardService.pollMachinesOnce();
      maps = buildMachineMaps(deps);
    } catch (err: unknown) {
      deps.logger.warn("watchdog_patrol_machine_refresh_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }
  return maps;
}

function readBoardAgents(deps: WatchdogPatrolDeps): ReadonlyMap<TerminalId, AgentSummary> {
  if (deps.boardService?.listAgents === undefined) return new Map();
  const { projects } = deps.boardService.listAgents({ kind: "owner" });
  return new Map(projects.flatMap((project) => project.agents.map((agent) => [agent.terminalId, agent] as const)));
}

function reasonI18nKey(reasonKind: WatchdogReasonKind, ownBackground: boolean) {
  if (reasonKind === "silent_timeout" && ownBackground) return "alerts.push.watchdog_reason_background_timeout" as const;
  switch (reasonKind) {
    case "quota_prompt": return "alerts.push.watchdog_reason_quota_prompt" as const;
    case "trust_prompt": return "alerts.push.watchdog_reason_trust_prompt" as const;
    case "approval_prompt": return "alerts.push.watchdog_reason_approval_prompt" as const;
    case "terminal_error": return "alerts.push.watchdog_reason_terminal_error" as const;
    case "unexpected_exit": return "alerts.push.watchdog_reason_unexpected_exit" as const;
    case "lost_background_wait": return "alerts.push.watchdog_reason_lost_background_wait" as const;
    case "silent_timeout": return "alerts.push.watchdog_reason_silent_timeout" as const;
  }
}

function formatWaitingSummary(waitingOn: WatchdogJudgement["evidence"]["waitingOn"]): string {
  if (waitingOn === null) return "";
  switch (waitingOn.kind) {
    case "command": return `, waiting: ${waitingOn.command}`;
    case "background": return `, waiting: ${waitingOn.tasks.join(", ")}`;
    case "children": return `, waiting: children(${String(waitingOn.count)})`;
    case "merge_queue": return `, waiting: merge_queue#${String(waitingOn.prNumber)}`;
    case "own_background": return ", waiting: own_background";
    case "owner": return ", waiting: owner";
  }
}

function isOwnBackgroundJudgement(judgement: WatchdogJudgement): boolean {
  return judgement.actionKind === "wake_self" || judgement.reasonKind === "lost_background_wait";
}

function formatWakeMessage(
  terminal: HerdrTerminal,
  judgement: WatchdogJudgement,
  reasonKind: WatchdogReasonKind,
  fallbackWaitingOn?: WatchdogJudgement["evidence"]["waitingOn"],
): string {
  const { evidence } = judgement;
  const tail = evidence.screenTailLines.slice(-5).join(" | ");
  const reason = t("en", reasonI18nKey(reasonKind, isOwnBackgroundJudgement(judgement)));
  const waitingText = formatWaitingSummary(evidence.waitingOn ?? fallbackWaitingOn ?? null);
  return `[orca:watchdog] ${displayName(terminal)} (${terminal.address}) ${reason} (silent ${String(evidence.silentMinutes)}m, cpu: ${evidence.cpuSummary}${waitingText})${tail.length > 0 ? `. Screen: ${tail}` : ""}`;
}

function buildPatrolEventKey(terminal: HerdrTerminal, judgement: WatchdogJudgement, maps: MachineMaps): string {
  const rawKey = judgement.eventKey ?? "";
  const atIdx = rawKey.indexOf("@");
  const atPart = atIdx >= 0 ? rawKey.slice(atIdx) : "";
  return `${canonicalAddress(terminal.address, maps)}|${judgement.reasonKind ?? "unknown"}${atPart}`;
}

function buildLiaisonWaitKey(terminal: HerdrTerminal, judgement: WatchdogJudgement, maps: MachineMaps): string {
  const rawKey = judgement.eventKey ?? "";
  const atIdx = rawKey.indexOf("@");
  const atPart = atIdx >= 0 ? rawKey.slice(atIdx) : "";
  return `${canonicalAddress(terminal.address, maps)}${atPart}`;
}

async function sendWakeOnce(params: {
  readonly target: HerdrTerminal;
  readonly eventKey: string;
  readonly text: string;
  readonly waitingOn?: WatchdogJudgement["evidence"]["waitingOn"];
  readonly deps: WatchdogPatrolDeps;
}): Promise<{ readonly kind: "sent" } | { readonly kind: "failed"; readonly reason: "wake_failed" }> {
  if (params.deps.state.wokenKeys.has(params.eventKey)) return { kind: "sent" };
  try {
    await params.deps.herdrDispatch.sendToTerminal({ terminal: params.target.address, text: params.text });
    params.deps.state.wokenKeys.add(params.eventKey);
    params.deps.state.pendingWakeEvidenceByKey.delete(params.eventKey);
    trimSet(params.deps.state.wokenKeys);
    return { kind: "sent" };
  } catch (err: unknown) {
    if (params.waitingOn !== undefined && params.waitingOn !== null) {
      params.deps.state.pendingWakeEvidenceByKey.set(params.eventKey, params.waitingOn);
      trimMap(params.deps.state.pendingWakeEvidenceByKey);
    }
    params.deps.logger.warn("watchdog_patrol_wake_failed", {
      terminal: params.target.address,
      eventKey: params.eventKey,
      error: err instanceof Error ? err.message : String(err),
    });
    return { kind: "failed", reason: "wake_failed" };
  }
}

async function pushOwnerOnce(params: {
  readonly terminal: HerdrTerminal;
  readonly eventKey: string;
  readonly reasonKind: WatchdogReasonKind;
  readonly ownBackground: boolean;
  readonly subjectKind: "liaison" | "helper" | "orphan" | "orphan_unknown" | "plain";
  readonly ambiguous?: boolean;
  readonly parentName?: string;
  readonly deps: WatchdogPatrolDeps;
  readonly maps: MachineMaps;
}): Promise<void> {
  const { terminal, eventKey, reasonKind, ownBackground, subjectKind, ambiguous, parentName, deps, maps } = params;
  if (deps.pushOwner === undefined || deps.state.pushedKeys.has(eventKey)) return;
  const locale: Locale = deps.locale ?? "zh-CN";
  const agentName = displayName(terminal);
  const formatBody = (filteredName: string, loc: Locale, filteredParent?: string): string => {
    const reason = t(loc, reasonI18nKey(reasonKind, ownBackground));
    let subject = filteredName;
    if (subjectKind === "liaison") {
      subject = `${t(loc, "alerts.push.watchdog_liaison", { name: filteredName })}${ambiguous === true ? t(loc, "alerts.push.watchdog_ambiguous") : ""}`;
    } else if (subjectKind === "helper" && parentName !== undefined) {
      subject = t(loc, "alerts.push.watchdog_helper", { name: filteredName, parent: filteredParent ?? parentName });
    } else if (subjectKind === "orphan") {
      subject = t(loc, "alerts.push.watchdog_orphan", { name: filteredName });
    } else if (subjectKind === "orphan_unknown") {
      subject = t(loc, "alerts.push.watchdog_orphan_unknown", { name: filteredName });
    }
    return t(loc, "alerts.push.watchdog_body", { subject, reason });
  };
  try {
    const delivered = await deps.pushOwner({
      title: t(locale, "alerts.push.brand_title"),
      body: formatBody(agentName, locale, parentName),
      tag: `watchdog:${canonicalAddress(terminal.address, maps)}`,
      agentId: scopedAgentIdOf(terminal, maps),
      agentName,
      ...(parentName !== undefined ? { parentName } : {}),
      reasonKind,
      formatBody,
    });
    if (delivered) {
      deps.state.pushedKeys.add(eventKey);
      trimSet(deps.state.pushedKeys);
    }
  } catch (err: unknown) {
    deps.logger.warn("watchdog_patrol_push_failed", {
      eventKey,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function findWakeableLiaisonForProject(
  project: string | null,
  activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>,
): HerdrTerminal | null {
  let unscoped: HerdrTerminal | null = null;
  for (const info of activeLiaisons.values()) {
    if (info.terminal.state !== "live" || isScriptedTerminal(info.terminal)) continue;
    if (project !== null && info.project === project) return info.terminal;
    if (info.project === null) unscoped ??= info.terminal;
  }
  return unscoped;
}

function isLoginDialog(terminal: HerdrTerminal): boolean {
  return terminal.status?.state === "blocked" && terminal.status.kind === "auth";
}

async function handleLiaisonJudgement(params: {
  readonly terminal: HerdrTerminal;
  readonly scripted: boolean;
  readonly ambiguous: boolean;
  readonly judgement: WatchdogJudgement;
  readonly reasonKind: WatchdogReasonKind;
  readonly eventKey: string;
  readonly deps: WatchdogPatrolDeps;
  readonly maps: MachineMaps;
}): Promise<void> {
  const { terminal, scripted, ambiguous, judgement, reasonKind, eventKey, deps, maps } = params;
  const ownBackground = isOwnBackgroundJudgement(judgement);
  const waitKey = buildLiaisonWaitKey(terminal, judgement, maps);
  const wakeAt = deps.state.liaisonWakeAtMs.get(waitKey);
  if (wakeAt !== undefined) {
    if (deps.nowMs - wakeAt >= deps.limits.liaisonWaitMinutes * MS_PER_MINUTE) {
      await pushOwnerOnce({ terminal, eventKey, reasonKind, ownBackground: true, subjectKind: "liaison", ambiguous, deps, maps });
    }
    return;
  }
  if (!ownBackground) {
    await pushOwnerOnce({ terminal, eventKey, reasonKind, ownBackground: false, subjectKind: "liaison", ambiguous, deps, maps });
    return;
  }
  if (!scripted) {
    const fallbackWaiting = deps.state.pendingWakeEvidenceByKey.get(eventKey);
    const wake = await sendWakeOnce({
      target: terminal,
      eventKey,
      text: formatWakeMessage(terminal, judgement, reasonKind, fallbackWaiting),
      waitingOn: judgement.evidence.waitingOn ?? fallbackWaiting ?? null,
      deps,
    });
    if (wake.kind !== "sent") return;
  }
  deps.state.liaisonWakeAtMs.set(waitKey, deps.nowMs);
  trimMap(deps.state.liaisonWakeAtMs);
}

async function handleHelperOfProductJudgement(params: {
  readonly terminal: HerdrTerminal;
  readonly parent: HerdrTerminal;
  readonly judgement: WatchdogJudgement;
  readonly reasonKind: WatchdogReasonKind;
  readonly eventKey: string;
  readonly deps: WatchdogPatrolDeps;
  readonly maps: MachineMaps;
}): Promise<void> {
  const { terminal, parent, judgement, reasonKind, eventKey, deps, maps } = params;
  if (isLoginDialog(terminal)) {
    await pushOwnerOnce({ terminal, eventKey, reasonKind, ownBackground: false, subjectKind: "helper", parentName: displayName(parent), deps, maps });
    return;
  }
  const fallbackWaiting = deps.state.pendingWakeEvidenceByKey.get(eventKey);
  await sendWakeOnce({
    target: parent,
    eventKey,
    text: formatWakeMessage(terminal, judgement, reasonKind, fallbackWaiting),
    waitingOn: judgement.evidence.waitingOn ?? fallbackWaiting ?? null,
    deps,
  });
  if (reasonKind !== "approval_prompt" && reasonKind !== "trust_prompt" && reasonKind !== "quota_prompt") return;
  const waitMinutes = deps.limits.parentWaitMinutes ?? DEFAULT_PARENT_WAIT_MINUTES;
  const firstWakeAt = deps.state.helperParentWakeAtMs.get(eventKey);
  if (firstWakeAt === undefined) {
    deps.state.helperParentWakeAtMs.set(eventKey, deps.nowMs);
    trimMap(deps.state.helperParentWakeAtMs);
    return;
  }
  if (deps.nowMs - firstWakeAt >= waitMinutes * MS_PER_MINUTE) {
    await pushOwnerOnce({ terminal, eventKey, reasonKind, ownBackground: false, subjectKind: "helper", parentName: displayName(parent), deps, maps });
  }
}

function isLegacyCoveredLeadEvent(
  terminal: HerdrTerminal,
  reasonKind: WatchdogReasonKind,
  legacyCovered: ReadonlySet<string> | null,
  maps: MachineMaps,
): boolean {
  if (legacyCovered === null) return false;
  return legacyCovered.has(`${canonicalAddress(terminal.address, maps)}|${reasonKind}`);
}

function isClosedOwnTerminalExit(terminal: HerdrTerminal, reasonKind: WatchdogReasonKind): boolean {
  return terminal.state === "finished" && reasonKind === "unexpected_exit";
}

async function wakeLiaisonOrPushOwner(params: {
  readonly terminal: HerdrTerminal;
  readonly project: string | null;
  readonly subjectKind: "plain" | "orphan";
  readonly judgement: WatchdogJudgement;
  readonly reasonKind: WatchdogReasonKind;
  readonly ownBackground: boolean;
  readonly eventKey: string;
  readonly activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>;
  readonly legacyCovered: ReadonlySet<string> | null;
  readonly fallbackWaiting: WatchdogJudgement["evidence"]["waitingOn"];
  readonly deps: WatchdogPatrolDeps;
  readonly maps: MachineMaps;
}): Promise<void> {
  const { terminal, project, subjectKind, judgement, reasonKind, ownBackground, eventKey, activeLiaisons, legacyCovered, fallbackWaiting, deps, maps } = params;
  if (isLegacyCoveredLeadEvent(terminal, reasonKind, legacyCovered, maps)) return;
  const target = findWakeableLiaisonForProject(project, activeLiaisons);
  if (target !== null) {
    await sendWakeOnce({
      target,
      eventKey,
      text: formatWakeMessage(terminal, judgement, reasonKind, fallbackWaiting),
      waitingOn: judgement.evidence.waitingOn ?? fallbackWaiting ?? null,
      deps,
    });
    return;
  }
  await pushOwnerOnce({ terminal, eventKey, reasonKind, ownBackground, subjectKind, deps, maps });
}

async function routeJudgement(params: {
  readonly terminal: HerdrTerminal;
  readonly ownership: PatrolOwnership;
  readonly judgement: WatchdogJudgement;
  readonly reasonKind: WatchdogReasonKind;
  readonly eventKey: string;
  readonly activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>;
  readonly legacyCovered: ReadonlySet<string> | null;
  readonly deps: WatchdogPatrolDeps;
  readonly maps: MachineMaps;
}): Promise<void> {
  const { terminal, ownership, judgement, reasonKind, eventKey, activeLiaisons, legacyCovered, deps, maps } = params;
  if (ownership.kind === "ignore") return;
  const ownBackground = isOwnBackgroundJudgement(judgement);
  const fallbackWaiting = deps.state.pendingWakeEvidenceByKey.get(eventKey) ?? null;
  switch (ownership.kind) {
    case "liaison":
      await handleLiaisonJudgement({ terminal, scripted: ownership.scripted, ambiguous: ownership.ambiguous, judgement, reasonKind, eventKey, deps, maps });
      return;
    case "product":
      await wakeLiaisonOrPushOwner({ terminal, project: ownership.project, subjectKind: "plain", judgement, reasonKind, ownBackground, eventKey, activeLiaisons, legacyCovered, fallbackWaiting, deps, maps });
      return;
    case "helper_of_product":
      await handleHelperOfProductJudgement({ terminal, parent: ownership.parent, judgement, reasonKind, eventKey, deps, maps });
      return;
    case "helper_of_owner":
      if (isClosedOwnTerminalExit(terminal, reasonKind)) return;
      await pushOwnerOnce({ terminal, eventKey, reasonKind, ownBackground, subjectKind: "helper", parentName: displayName(ownership.parent), deps, maps });
      return;
    case "orphan_product":
      await wakeLiaisonOrPushOwner({ terminal, project: ownership.project, subjectKind: "orphan", judgement, reasonKind, ownBackground, eventKey, activeLiaisons, legacyCovered, fallbackWaiting, deps, maps });
      return;
    case "orphan_unknown":
      await pushOwnerOnce({ terminal, eventKey, reasonKind, ownBackground, subjectKind: "orphan_unknown", deps, maps });
      return;
    case "self_opened":
      if (isClosedOwnTerminalExit(terminal, reasonKind)) return;
      await pushOwnerOnce({ terminal, eventKey, reasonKind, ownBackground, subjectKind: "plain", deps, maps });
      return;
  }
}

function shouldWaitForConfirm(
  terminal: HerdrTerminal,
  judgement: WatchdogJudgement,
  eventKey: string,
  state: WatchdogPatrolState,
  maps: MachineMaps,
): boolean {
  const addrKey = canonicalAddress(terminal.address, maps);
  if (!judgement.confirmNextRound) {
    state.pendingConfirmByAddress.delete(addrKey);
    return false;
  }
  if (state.pendingConfirmByAddress.get(addrKey) === eventKey) return false;
  state.pendingConfirmByAddress.set(addrKey, eventKey);
  trimMap(state.pendingConfirmByAddress);
  return true;
}

interface PatrolCandidate {
  readonly terminal: HerdrTerminal;
  readonly ownership: PatrolOwnership;
  readonly snapshot: WatchdogTerminalSnapshot;
}

function toPatrolCandidate(params: {
  readonly deps: WatchdogPatrolDeps;
  readonly terminal: HerdrTerminal;
  readonly byAddress: ReadonlyMap<string, HerdrTerminal>;
  readonly productRegistry: ProductRegistry;
  readonly activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>;
  readonly boardAgents: ReadonlyMap<TerminalId, AgentSummary>;
  readonly maps: MachineMaps;
}): PatrolCandidate | null {
  const { deps, terminal, byAddress, productRegistry, activeLiaisons, boardAgents, maps } = params;
  deps.sessionEndStore?.observeStatus(terminal.address, terminal.status?.state ?? null, terminal.status_ms ?? null);
  const { hcMachineName, rawLocalId } = parseHerdrAddress(terminal.address);
  const machineCode = hcMachineName === null ? LOCAL_MACHINE_CODE : (maps.codeByName.get(hcMachineName) ?? null);
  const scoped = machineCode !== null ? buildScopedIds(machineCode, rawLocalId) : null;
  const persistedProvider = scoped !== null ? (deps.store?.getAgentRecord?.(scoped.agentId)?.provider ?? null) : null;
  const provider = recognizeWatchdogProvider({
    terminal,
    persistedProvider,
    ...(deps.knownCommands !== undefined ? { extraCommands: deps.knownCommands } : {}),
  });
  if (provider === null) return null;
  const ownership = classifyTerminal(terminal, byAddress, productRegistry, activeLiaisons, deps, maps);
  if (ownership.kind === "ignore") return null;
  if (ownership.kind === "helper_of_product" && scoped !== null) {
    deps.state.suppressedHelperTerminalIds.add(scoped.terminalId);
  }
  const agent = scoped !== null ? boardAgents.get(scoped.terminalId) : undefined;
  const sessionEndReason = deps.sessionEndStore?.get(terminal.address) ?? null;
  return {
    terminal,
    ownership,
    snapshot: buildAiTerminalSnapshot({ terminal, provider, machineCode, agent, sessionEndReason }),
  };
}

function collectPatrolCandidates(
  deps: WatchdogPatrolDeps,
  terminals: readonly HerdrTerminal[],
  byAddress: ReadonlyMap<string, HerdrTerminal>,
  productRegistry: ProductRegistry,
  activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>,
  maps: MachineMaps,
): readonly PatrolCandidate[] {
  const boardAgents = readBoardAgents(deps);
  const candidates: PatrolCandidate[] = [];
  deps.state.suppressedHelperTerminalIds.clear();
  for (const terminal of terminals) {
    const candidate = toPatrolCandidate({ deps, terminal, byAddress, productRegistry, activeLiaisons, boardAgents, maps });
    if (candidate !== null) candidates.push(candidate);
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

function buildCanonicalLegacyEvents(
  raw: ReadonlySet<string> | undefined,
  maps: MachineMaps,
): ReadonlySet<string> | null {
  if (raw === undefined || raw.size === 0) return null;
  const normalized = new Set<string>();
  for (const entry of raw) {
    const sepIdx = entry.lastIndexOf("|");
    if (sepIdx <= 0) continue;
    normalized.add(`${canonicalAddress(entry.slice(0, sepIdx), maps)}${entry.slice(sepIdx)}`);
  }
  return normalized;
}

export async function runWholeMachinePatrol(
  deps: WatchdogPatrolDeps,
  terminals: readonly HerdrTerminal[],
  rosters: readonly WorkGroupRosterDoc[],
): Promise<number> {
  const maps = await resolveMachineCodes(deps, terminals);
  const byAddress = new Map<string, HerdrTerminal>(terminals.map((term) => [canonicalAddress(term.address, maps), term]));
  const productRegistry = buildProductRegistry(rosters, terminals, maps);
  const activeLiaisons = resolveActiveLiaisons(terminals, maps);
  const candidates = collectPatrolCandidates(deps, terminals, byAddress, productRegistry, activeLiaisons, maps);
  if (candidates.length === 0) return 0;

  const legacyCovered = buildCanonicalLegacyEvents(deps.legacyCoveredLeadEvents, maps);
  const cpuProbe: ProcessTreeCpuProbe = deps.cpuProbe ?? createProcessTreeCpuProbe();

  const judgements = await inspectTerminals({
    snapshots: candidates.map(({ snapshot }) => snapshot),
    probes: {
      readScreen: createPatrolScreenReader(deps, candidates),
      cpu: cpuProbe,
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
      deps.state.pendingConfirmByAddress.delete(canonicalAddress(candidate.terminal.address, maps));
      const { terminal, ownership } = candidate;
      if (
        ownership.kind === "helper_of_product" &&
        terminal.state === "live" &&
        terminal.status?.state === "blocked" &&
        terminal.status.kind === "question"
      ) {
        const atMs = terminal.status_ms ?? terminal.created_ms;
        const eventKey = `${canonicalAddress(terminal.address, maps)}|question@${new Date(atMs).toISOString()}`;
        await handleHelperOfProductJudgement({
          terminal,
          parent: ownership.parent,
          judgement,
          reasonKind: "approval_prompt",
          eventKey,
          deps,
          maps,
        });
      }
      continue;
    }
    const eventKey = buildPatrolEventKey(candidate.terminal, judgement, maps);
    if (shouldWaitForConfirm(candidate.terminal, judgement, eventKey, deps.state, maps)) {
      continue;
    }
    await routeJudgement({
      terminal: candidate.terminal,
      ownership: candidate.ownership,
      judgement,
      reasonKind: judgement.reasonKind,
      eventKey,
      activeLiaisons,
      legacyCovered,
      deps,
      maps,
    });
  }

  return candidates.length;
}
