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
import {
  createWatchdogNotificationLedger,
  isHelperWaitingHandledByPatrol,
  type NotificationCategory,
  type WatchdogNotificationLedger,
} from "./watchdog-notification-ledger.ts";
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
  readonly statusMs?: number | null;
  readonly statusState?: string | null;
  readonly lastOutputMs?: number | null;
  readonly formatBody?: (filteredAgentName: string, locale: Locale, filteredParentName?: string) => string;
}

export interface WatchdogPatrolState {
  readonly liaisonWakeAtMs: Map<string, number>;
  readonly helperParentWakeAtMs: Map<string, number>;
  readonly firstSeenWaitingOrErrorAtMs: Map<string, number>;
  readonly pendingConfirmByAddress: Map<string, string>;
  readonly pendingWakeEvidenceByKey: Map<string, WatchdogJudgement["evidence"]["waitingOn"]>;
  readonly suppressedHelperTerminalIds: Set<string>;
}

export function createWatchdogPatrolState(): WatchdogPatrolState {
  return {
    liaisonWakeAtMs: new Map<string, number>(),
    helperParentWakeAtMs: new Map<string, number>(),
    firstSeenWaitingOrErrorAtMs: new Map<string, number>(),
    pendingConfirmByAddress: new Map<string, string>(),
    pendingWakeEvidenceByKey: new Map<string, WatchdogJudgement["evidence"]["waitingOn"]>(),
    suppressedHelperTerminalIds: new Set<string>(),
  };
}

const fallbackLedgerByState = new WeakMap<WatchdogPatrolState, WatchdogNotificationLedger>();

function resolvePatrolLedger(deps: WatchdogPatrolDeps): WatchdogNotificationLedger {
  if (deps.notificationLedger !== undefined) return deps.notificationLedger;
  let ledger = fallbackLedgerByState.get(deps.state);
  if (ledger === undefined) {
    ledger = createWatchdogNotificationLedger();
    fallbackLedgerByState.set(deps.state, ledger);
  }
  return ledger;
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
  readonly notificationLedger?: WatchdogNotificationLedger;
  readonly sessionEndStore?: WatchdogSessionEndStore;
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

interface NotificationTiming {
  readonly terminalId: string;
  readonly statusMs: number | null;
  readonly statusState: string | null;
  readonly lastOutputMs: number | null;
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

function notificationCategoryOf(reasonKind: WatchdogReasonKind): NotificationCategory {
  return reasonKind === "silent_timeout" ? "stalled" : "specific";
}

function resolveNotificationTiming(
  terminal: HerdrTerminal,
  lastActivityAtMs: number | null,
  maps: MachineMaps,
  state: WatchdogPatrolState,
): NotificationTiming {
  const terminalId = scopedAgentIdOf(terminal, maps);
  if (terminal.state === "finished") {
    const finishedMs = terminal.finished_ms ?? null;
    return { terminalId, statusMs: finishedMs, statusState: "finished", lastOutputMs: finishedMs };
  }
  const statusState = terminal.status?.state ?? null;
  const lastOutputMs = lastActivityAtMs ?? terminal.status_ms ?? null;
  if (statusState === "working" || statusState === null) {
    return { terminalId, statusMs: null, statusState, lastOutputMs };
  }
  const statusMs = terminal.status_ms
    ?? (isSelfReportedWaitingOrError(statusState) ? (state.firstSeenWaitingOrErrorAtMs.get(`${terminalId}\0${statusState}`) ?? null) : null);
  return { terminalId, statusMs, statusState, lastOutputMs };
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
  readonly reasonKind: WatchdogReasonKind;
  readonly timing: NotificationTiming;
  readonly text: string;
  readonly waitingOn?: WatchdogJudgement["evidence"]["waitingOn"];
  readonly deps: WatchdogPatrolDeps;
  readonly ledger: WatchdogNotificationLedger;
}): Promise<{ readonly kind: "sent" } | { readonly kind: "failed"; readonly reason: "wake_failed" }> {
  const category = notificationCategoryOf(params.reasonKind);
  if (params.ledger.hasReported({
    terminalId: params.timing.terminalId,
    statusMs: params.timing.statusMs,
    audience: "supervisor",
    category,
    statusState: params.timing.statusState,
    currentLastOutputMs: params.timing.lastOutputMs,
  })) {
    return { kind: "sent" };
  }
  try {
    await params.deps.herdrDispatch.sendToTerminal({ terminal: params.target.address, text: params.text });
    params.ledger.markReported({
      terminalId: params.timing.terminalId,
      statusMs: params.timing.statusMs,
      audience: "supervisor",
      category,
      statusState: params.timing.statusState,
      reasonKind: params.reasonKind,
      reportedAtMs: params.deps.nowMs,
      lastOutputMsAtReport: params.timing.lastOutputMs,
    });
    params.deps.state.pendingWakeEvidenceByKey.delete(params.eventKey);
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

function isSelfReportedWaitingOrError(statusState: string | null): statusState is "waiting" | "blocked" | "error" {
  return statusState === "waiting" || statusState === "blocked" || statusState === "error";
}

function shouldDeferOwnerPush(timing: NotificationTiming, deps: WatchdogPatrolDeps): boolean {
  if (!isSelfReportedWaitingOrError(timing.statusState)) return false;
  const waitMs = (deps.limits.parentWaitMinutes ?? DEFAULT_PARENT_WAIT_MINUTES) * MS_PER_MINUTE;
  let startMs = timing.statusMs;
  if (startMs === null) {
    const seenKey = `${timing.terminalId}\0${timing.statusState}`;
    startMs = deps.state.firstSeenWaitingOrErrorAtMs.get(seenKey) ?? null;
    if (startMs === null) {
      startMs = deps.nowMs;
      deps.state.firstSeenWaitingOrErrorAtMs.set(seenKey, startMs);
      trimMap(deps.state.firstSeenWaitingOrErrorAtMs);
    }
  }
  return deps.nowMs - startMs < waitMs;
}

async function pushOwnerOnce(params: {
  readonly terminal: HerdrTerminal;
  readonly eventKey: string;
  readonly reasonKind: WatchdogReasonKind;
  readonly timing: NotificationTiming;
  readonly ownBackground: boolean;
  readonly subjectKind: "liaison" | "helper" | "orphan" | "orphan_unknown" | "plain";
  readonly ambiguous?: boolean;
  readonly parentName?: string;
  readonly deps: WatchdogPatrolDeps;
  readonly ledger: WatchdogNotificationLedger;
  readonly maps: MachineMaps;
}): Promise<void> {
  const { terminal, eventKey, reasonKind, timing, ownBackground, subjectKind, ambiguous, parentName, deps, ledger, maps } = params;
  const category = notificationCategoryOf(reasonKind);
  if (deps.pushOwner === undefined) return;
  if (ledger.hasReported({
    terminalId: timing.terminalId,
    statusMs: timing.statusMs,
    audience: "owner",
    category,
    statusState: timing.statusState,
    currentLastOutputMs: timing.lastOutputMs,
  })) {
    return;
  }
  if (shouldDeferOwnerPush(timing, deps)) return;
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
      agentId: timing.terminalId,
      agentName,
      ...(parentName !== undefined ? { parentName } : {}),
      reasonKind,
      statusMs: timing.statusMs,
      statusState: timing.statusState,
      lastOutputMs: timing.lastOutputMs,
      formatBody,
    });
    if (delivered) {
      ledger.markReported({
        terminalId: timing.terminalId,
        statusMs: timing.statusMs,
        audience: "owner",
        category,
        statusState: timing.statusState,
        reasonKind,
        reportedAtMs: deps.nowMs,
        lastOutputMsAtReport: timing.lastOutputMs,
      });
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
  readonly timing: NotificationTiming;
  readonly eventKey: string;
  readonly deps: WatchdogPatrolDeps;
  readonly ledger: WatchdogNotificationLedger;
  readonly maps: MachineMaps;
}): Promise<void> {
  const { terminal, scripted, ambiguous, judgement, reasonKind, timing, eventKey, deps, ledger, maps } = params;
  const ownBackground = isOwnBackgroundJudgement(judgement);
  const waitKey = buildLiaisonWaitKey(terminal, judgement, maps);
  const wakeAt = deps.state.liaisonWakeAtMs.get(waitKey);
  if (wakeAt !== undefined) {
    if (deps.nowMs - wakeAt >= deps.limits.liaisonWaitMinutes * MS_PER_MINUTE) {
      await pushOwnerOnce({ terminal, eventKey, reasonKind, timing, ownBackground: true, subjectKind: "liaison", ambiguous, deps, ledger, maps });
    }
    return;
  }
  if (!ownBackground) {
    await pushOwnerOnce({ terminal, eventKey, reasonKind, timing, ownBackground: false, subjectKind: "liaison", ambiguous, deps, ledger, maps });
    return;
  }
  if (!scripted) {
    const fallbackWaiting = deps.state.pendingWakeEvidenceByKey.get(eventKey);
    const wake = await sendWakeOnce({
      target: terminal,
      eventKey,
      reasonKind,
      timing,
      text: formatWakeMessage(terminal, judgement, reasonKind, fallbackWaiting),
      waitingOn: judgement.evidence.waitingOn ?? fallbackWaiting ?? null,
      deps,
      ledger,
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
  readonly timing: NotificationTiming;
  readonly eventKey: string;
  readonly deps: WatchdogPatrolDeps;
  readonly ledger: WatchdogNotificationLedger;
  readonly maps: MachineMaps;
}): Promise<void> {
  const { terminal, parent, judgement, reasonKind, timing, eventKey, deps, ledger, maps } = params;
  if (isLoginDialog(terminal)) {
    await pushOwnerOnce({ terminal, eventKey, reasonKind, timing, ownBackground: false, subjectKind: "helper", parentName: displayName(parent), deps, ledger, maps });
    return;
  }
  const fallbackWaiting = deps.state.pendingWakeEvidenceByKey.get(eventKey);
  await sendWakeOnce({
    target: parent,
    eventKey,
    reasonKind,
    timing,
    text: formatWakeMessage(terminal, judgement, reasonKind, fallbackWaiting),
    waitingOn: judgement.evidence.waitingOn ?? fallbackWaiting ?? null,
    deps,
    ledger,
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
    await pushOwnerOnce({ terminal, eventKey, reasonKind, timing, ownBackground: false, subjectKind: "helper", parentName: displayName(parent), deps, ledger, maps });
  }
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
  readonly timing: NotificationTiming;
  readonly ownBackground: boolean;
  readonly eventKey: string;
  readonly activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>;
  readonly fallbackWaiting: WatchdogJudgement["evidence"]["waitingOn"];
  readonly deps: WatchdogPatrolDeps;
  readonly ledger: WatchdogNotificationLedger;
  readonly maps: MachineMaps;
}): Promise<void> {
  const { terminal, project, subjectKind, judgement, reasonKind, timing, ownBackground, eventKey, activeLiaisons, fallbackWaiting, deps, ledger, maps } = params;
  const target = findWakeableLiaisonForProject(project, activeLiaisons);
  if (target !== null) {
    await sendWakeOnce({
      target,
      eventKey,
      reasonKind,
      timing,
      text: formatWakeMessage(terminal, judgement, reasonKind, fallbackWaiting),
      waitingOn: judgement.evidence.waitingOn ?? fallbackWaiting ?? null,
      deps,
      ledger,
    });
    return;
  }
  await pushOwnerOnce({ terminal, eventKey, reasonKind, timing, ownBackground, subjectKind, deps, ledger, maps });
}

async function routeJudgement(params: {
  readonly terminal: HerdrTerminal;
  readonly ownership: PatrolOwnership;
  readonly judgement: WatchdogJudgement;
  readonly reasonKind: WatchdogReasonKind;
  readonly timing: NotificationTiming;
  readonly eventKey: string;
  readonly activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>;
  readonly deps: WatchdogPatrolDeps;
  readonly ledger: WatchdogNotificationLedger;
  readonly maps: MachineMaps;
}): Promise<void> {
  const { terminal, ownership, judgement, reasonKind, timing, eventKey, activeLiaisons, deps, ledger, maps } = params;
  if (ownership.kind === "ignore") return;
  const ownBackground = isOwnBackgroundJudgement(judgement);
  const fallbackWaiting = deps.state.pendingWakeEvidenceByKey.get(eventKey) ?? null;
  switch (ownership.kind) {
    case "liaison":
      await handleLiaisonJudgement({ terminal, scripted: ownership.scripted, ambiguous: ownership.ambiguous, judgement, reasonKind, timing, eventKey, deps, ledger, maps });
      return;
    case "product":
      await wakeLiaisonOrPushOwner({ terminal, project: ownership.project, subjectKind: "plain", judgement, reasonKind, timing, ownBackground, eventKey, activeLiaisons, fallbackWaiting, deps, ledger, maps });
      return;
    case "helper_of_product":
      await handleHelperOfProductJudgement({ terminal, parent: ownership.parent, judgement, reasonKind, timing, eventKey, deps, ledger, maps });
      return;
    case "helper_of_owner":
      if (isClosedOwnTerminalExit(terminal, reasonKind)) return;
      await pushOwnerOnce({ terminal, eventKey, reasonKind, timing, ownBackground, subjectKind: "helper", parentName: displayName(ownership.parent), deps, ledger, maps });
      return;
    case "orphan_product":
      await wakeLiaisonOrPushOwner({ terminal, project: ownership.project, subjectKind: "orphan", judgement, reasonKind, timing, ownBackground, eventKey, activeLiaisons, fallbackWaiting, deps, ledger, maps });
      return;
    case "orphan_unknown":
      if (isClosedOwnTerminalExit(terminal, reasonKind)) return;
      await pushOwnerOnce({ terminal, eventKey, reasonKind, timing, ownBackground, subjectKind: "orphan_unknown", deps, ledger, maps });
      return;
    case "self_opened":
      if (isClosedOwnTerminalExit(terminal, reasonKind)) return;
      await pushOwnerOnce({ terminal, eventKey, reasonKind, timing, ownBackground, subjectKind: "plain", deps, ledger, maps });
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

function observeScopedTerminalStatus(
  deps: WatchdogPatrolDeps,
  ledger: WatchdogNotificationLedger,
  terminalId: TerminalId,
  terminal: HerdrTerminal,
): void {
  const currentState = terminal.status?.state ?? null;
  for (const st of ["waiting", "blocked", "error"] as const) {
    if (st !== currentState) {
      deps.state.firstSeenWaitingOrErrorAtMs.delete(`${terminalId}\0${st}`);
    }
  }
  if (isSelfReportedWaitingOrError(currentState) && (terminal.status_ms ?? null) === null) {
    const seenKey = `${terminalId}\0${currentState}`;
    if (!deps.state.firstSeenWaitingOrErrorAtMs.has(seenKey)) {
      deps.state.firstSeenWaitingOrErrorAtMs.set(seenKey, deps.nowMs);
      trimMap(deps.state.firstSeenWaitingOrErrorAtMs);
    }
  }
  deps.sessionEndStore?.observeStatus(terminalId, currentState, terminal.status_ms ?? null);
  if (currentState === "working") {
    ledger.observeWorking(terminalId, terminal.status_ms ?? null);
  }
}

function toPatrolCandidate(params: {
  readonly deps: WatchdogPatrolDeps;
  readonly ledger: WatchdogNotificationLedger;
  readonly terminal: HerdrTerminal;
  readonly byAddress: ReadonlyMap<string, HerdrTerminal>;
  readonly productRegistry: ProductRegistry;
  readonly activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>;
  readonly boardAgents: ReadonlyMap<TerminalId, AgentSummary>;
  readonly maps: MachineMaps;
}): PatrolCandidate | null {
  const { deps, ledger, terminal, byAddress, productRegistry, activeLiaisons, boardAgents, maps } = params;
  const { hcMachineName, rawLocalId } = parseHerdrAddress(terminal.address);
  const machineCode = hcMachineName === null ? LOCAL_MACHINE_CODE : (maps.codeByName.get(hcMachineName) ?? null);
  const scoped = machineCode !== null ? buildScopedIds(machineCode, rawLocalId) : null;
  if (scoped !== null) {
    observeScopedTerminalStatus(deps, ledger, scoped.terminalId, terminal);
  }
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
  const sessionEndReason = scoped !== null ? (deps.sessionEndStore?.get(scoped.terminalId) ?? null) : null;
  return {
    terminal,
    ownership,
    snapshot: buildAiTerminalSnapshot({ terminal, provider, machineCode, agent, sessionEndReason }),
  };
}

function collectPatrolCandidates(
  deps: WatchdogPatrolDeps,
  ledger: WatchdogNotificationLedger,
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
    const candidate = toPatrolCandidate({ deps, ledger, terminal, byAddress, productRegistry, activeLiaisons, boardAgents, maps });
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

export async function runWholeMachinePatrol(
  deps: WatchdogPatrolDeps,
  terminals: readonly HerdrTerminal[],
  rosters: readonly WorkGroupRosterDoc[],
): Promise<number> {
  const ledger = resolvePatrolLedger(deps);
  const maps = await resolveMachineCodes(deps, terminals);
  const byAddress = new Map<string, HerdrTerminal>(terminals.map((term) => [canonicalAddress(term.address, maps), term]));
  const productRegistry = buildProductRegistry(rosters, terminals, maps);
  const activeLiaisons = resolveActiveLiaisons(terminals, maps);
  const candidates = collectPatrolCandidates(deps, ledger, terminals, byAddress, productRegistry, activeLiaisons, maps);
  if (candidates.length === 0) return 0;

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
    const timing = resolveNotificationTiming(candidate.terminal, candidate.snapshot.lastActivityAtMs, maps, deps.state);
    if (judgement.verdict !== "stuck" || judgement.reasonKind === null || judgement.eventKey === null) {
      deps.state.pendingConfirmByAddress.delete(canonicalAddress(candidate.terminal.address, maps));
      const { terminal, ownership } = candidate;
      if (
        ownership.kind === "helper_of_product" &&
        terminal.state === "live" &&
        terminal.status?.state === "blocked" &&
        isHelperWaitingHandledByPatrol(terminal.status.kind)
      ) {
        const atMs = timing.statusMs ?? timing.lastOutputMs ?? deps.nowMs;
        const eventKey = `${canonicalAddress(terminal.address, maps)}|${terminal.status.kind ?? "waiting"}@${new Date(atMs).toISOString()}`;
        await handleHelperOfProductJudgement({
          terminal,
          parent: ownership.parent,
          judgement,
          reasonKind: "approval_prompt",
          timing,
          eventKey,
          deps,
          ledger,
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
      timing,
      eventKey,
      activeLiaisons,
      deps,
      ledger,
      maps,
    });
  }

  return candidates.length;
}
