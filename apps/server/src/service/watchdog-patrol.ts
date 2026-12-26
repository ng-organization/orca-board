// Step 1 whole-machine patrol (#1965, design #1169):
// classifies every AI terminal by the ownership table, routes wake-ups along the AI-only parent chain
// (skipping shell base terminals), monitors current liaisons (project / orca.project, orca.replaces,
// ambiguous detection, rule #141 background wait), and pushes owner mobile alerts with deduplication.
// Step 1 NEVER sends keys, slash commands, kills, or launches terminals.
import { LIAISON_ROLE_ID, type OrchestrationLimits, type WorkGroupRosterDoc } from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { recognizeAgentProvider } from "./agent-recognition.ts";
import { readParkedWait } from "./watchdog-parked.ts";
import { matchTerminalPrompt, type WatchdogPromptKind } from "./watchdog-prompt-rules.ts";
import { isSuppressedSessionEndReason, type WatchdogSessionEndStore } from "./watchdog-session-end.ts";

const SCRIPTED_TERMINAL_LABEL = "orca.scripted";
const MS_PER_MINUTE = 60_000;
const SCREEN_LINES = 60;
const EVIDENCE_TAIL_LINES = 20;

export interface WatchdogPushNotice {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
}

export interface WatchdogPatrolState {
  readonly wokenKeys: Set<string>;
  readonly pushedKeys: Set<string>;
  readonly liaisonWakeAtMs: Map<string, number>;
  readonly unexpectedExitSeenAt: Map<string, number>;
}

export function createWatchdogPatrolState(): WatchdogPatrolState {
  return {
    wokenKeys: new Set<string>(),
    pushedKeys: new Set<string>(),
    liaisonWakeAtMs: new Map<string, number>(),
    unexpectedExitSeenAt: new Map<string, number>(),
  };
}

export interface WatchdogPatrolDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly limits: Pick<OrchestrationLimits, "stallMinutes" | "backgroundWaitMinutes" | "liaisonWaitMinutes">;
  readonly state: WatchdogPatrolState;
  readonly sessionEndStore?: WatchdogSessionEndStore;
  readonly pushOwner?: (notice: WatchdogPushNotice) => Promise<boolean>;
  readonly logger: ServerLogger;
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

type PatrolReasonKind = WatchdogPromptKind | "silent_timeout" | "unexpected_exit";

interface PatrolFinding {
  readonly reasonKind: PatrolReasonKind;
  readonly ownBackground: boolean;
  readonly lastOutputMs: number;
  readonly screenTail: readonly string[];
}

interface ActiveLiaisonInfo {
  readonly terminal: HerdrTerminal;
  readonly ambiguous: boolean;
}

function bareAddress(ref: string): string {
  return ref.replace(/^m1:/u, "");
}

function isRemoteTerminalAddress(address: string): boolean {
  const slashIdx = address.indexOf("/");
  if (slashIdx > 0) return address.slice(0, slashIdx) !== "m1";
  const colonIdx = address.indexOf(":");
  if (colonIdx > 0) return address.slice(0, colonIdx) !== "m1";
  return false;
}

function displayName(terminal: HerdrTerminal): string {
  return terminal.labels["orca.name"] ?? terminal.name ?? terminal.address;
}

function isScriptedTerminal(terminal: HerdrTerminal): boolean {
  return terminal.labels[SCRIPTED_TERMINAL_LABEL] === "1";
}

function isAiTerminal(terminal: HerdrTerminal): boolean {
  return recognizeAgentProvider({ terminal, persistedProvider: null }) !== null;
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

/**
 * Resolves currently active liaisons from live terminals tagged `orca.role=liaison`.
 * A replacement terminal with `orca.replaces` pointing to a still-live `liaison` terminal
 * is excluded until the old liaison's role changes (e.g. to `liaison-old`).
 */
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
    if (isAiTerminal(parent)) {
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
): PatrolOwnership {
  const key = bareAddress(terminal.address);
  const liaisonInfo = activeLiaisons.get(key);
  if (liaisonInfo !== undefined) {
    return { kind: "liaison", scripted: isScriptedTerminal(terminal), ambiguous: liaisonInfo.ambiguous };
  }
  if (isScriptedTerminal(terminal)) return { kind: "ignore" };
  if (productRefs.has(key)) return { kind: "product" };

  const chain = walkParentChain(terminal, byAddress);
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

async function readScreenLinesSafely(herdrClient: HerdrClientPort, address: string): Promise<readonly string[]> {
  if (herdrClient.readTerminalScreen === undefined) return [];
  try {
    const text = (await herdrClient.readTerminalScreen({ terminal: address, lines: SCREEN_LINES })).text;
    return text.split(/\r?\n/u);
  } catch (err: unknown) {
    if (extractHerdrRpcErrorKind(err) === "not_found") return [];
    throw err;
  }
}

function aiProgramName(terminal: HerdrTerminal): string {
  const provider = recognizeAgentProvider({ terminal, persistedProvider: null });
  if (provider === "claude_code") return "claude";
  if (provider === "agy") return "agy";
  if (provider === "codex") return "codex";
  return terminal.status?.app ?? terminal.argv[0] ?? "other";
}

function tailNonEmptyLines(lines: readonly string[]): readonly string[] {
  const last = lines.findLastIndex((line) => line.trim().length > 0);
  return lines.slice(0, last + 1).slice(-EVIDENCE_TAIL_LINES);
}

function detectUnexpectedExit(
  terminal: HerdrTerminal,
  deps: WatchdogPatrolDeps,
): PatrolFinding | null {
  if (terminal.status !== null && terminal.status !== undefined) {
    deps.state.unexpectedExitSeenAt.delete(bareAddress(terminal.address));
    return null;
  }
  if (terminal.reported) return null;
  if (deps.sessionEndStore === undefined) return null;
  const reason = deps.sessionEndStore.get(terminal.address);
  if (isSuppressedSessionEndReason(reason)) {
    deps.state.unexpectedExitSeenAt.delete(bareAddress(terminal.address));
    return null;
  }
  const key = bareAddress(terminal.address);
  const firstSeen = deps.state.unexpectedExitSeenAt.get(key);
  if (firstSeen === undefined) {
    deps.state.unexpectedExitSeenAt.set(key, deps.nowMs);
    return null;
  }
  return {
    reasonKind: "unexpected_exit",
    ownBackground: false,
    lastOutputMs: firstSeen,
    screenTail: [],
  };
}

async function detectPatrolFinding(
  terminal: HerdrTerminal,
  deps: WatchdogPatrolDeps,
): Promise<PatrolFinding | null> {
  const unexpected = detectUnexpectedExit(terminal, deps);
  if (unexpected !== null) return unexpected;

  const lines = await readScreenLinesSafely(deps.herdrClient, terminal.address);
  const aiProgram = aiProgramName(terminal);
  const lastOutputMs = terminal.status_ms ?? terminal.created_ms;
  const silentMs = Math.max(0, deps.nowMs - lastOutputMs);
  const prompt = matchTerminalPrompt({
    aiProgram,
    status: terminal.status ?? null,
    screenLines: lines,
  });
  if (prompt !== null) {
    return { reasonKind: prompt.kind, ownBackground: false, lastOutputMs, screenTail: tailNonEmptyLines(lines) };
  }
  const parked = readParkedWait({ aiProgram, screenLines: lines, processes: [], rootPid: terminal.pid ?? null });
  const state = terminal.status?.state;
  if (parked !== null && (state === "done" || state === "working" || state === "idle")) {
    if (isRemoteTerminalAddress(terminal.address)) return null;
    if (silentMs >= deps.limits.backgroundWaitMinutes * MS_PER_MINUTE) {
      return { reasonKind: "silent_timeout", ownBackground: true, lastOutputMs, screenTail: tailNonEmptyLines(lines) };
    }
    return null;
  }
  if (state === "working" && silentMs >= deps.limits.stallMinutes * MS_PER_MINUTE) {
    if (isRemoteTerminalAddress(terminal.address)) return null;
    return { reasonKind: "silent_timeout", ownBackground: false, lastOutputMs, screenTail: tailNonEmptyLines(lines) };
  }
  return null;
}

function reasonLabel(reasonKind: PatrolReasonKind, ownBackground: boolean): string {
  switch (reasonKind) {
    case "quota_prompt": return "quota exhausted";
    case "trust_prompt": return "waiting on trust prompt";
    case "approval_prompt": return "waiting on permission approval prompt";
    case "unexpected_exit": return "unexpected exit";
    case "silent_timeout": return ownBackground ? "background command timed out without new output" : "silent timeout";
  }
}

function formatWakeMessage(terminal: HerdrTerminal, finding: PatrolFinding, nowMs: number): string {
  const silentMinutes = Math.floor(Math.max(0, nowMs - finding.lastOutputMs) / MS_PER_MINUTE);
  const tail = finding.screenTail.slice(-5).join(" | ");
  return `[orca:watchdog] ${displayName(terminal)} (${terminal.address}) ${reasonLabel(finding.reasonKind, finding.ownBackground)} (silent ${String(silentMinutes)}m)${tail.length > 0 ? `. Screen: ${tail}` : ""}`;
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
): HerdrTerminal | null {
  const chain = walkParentChain(terminal, byAddress);
  if (chain.nearestLiveAi !== null) {
    const parentKey = bareAddress(chain.nearestLiveAi.address);
    if (productRefs.has(parentKey) || activeLiaisons.has(parentKey)) return chain.nearestLiveAi;
  }
  const firstLiaison = activeLiaisons.values().next().value;
  return firstLiaison?.terminal ?? null;
}

async function handleLiaisonFinding(params: {
  readonly terminal: HerdrTerminal;
  readonly scripted: boolean;
  readonly ambiguous: boolean;
  readonly finding: PatrolFinding;
  readonly eventKey: string;
  readonly deps: WatchdogPatrolDeps;
}): Promise<void> {
  const { terminal, scripted, ambiguous, finding, eventKey, deps } = params;
  const name = displayName(terminal);
  const tag = `watchdog:${bareAddress(terminal.address)}`;
  const ambiguousNote = ambiguous ? " (ambiguous: multiple active liaisons)" : "";
  const body = `Current liaison ${name}${ambiguousNote} · ${reasonLabel(finding.reasonKind, finding.ownBackground)}`;

  if (!finding.ownBackground) {
    await pushOwnerOnce({ eventKey, body, tag, deps });
    return;
  }
  // Rule #141: wake self first (if product-owned), then wait liaisonWaitMinutes before pushing once.
  const wakeAt = deps.state.liaisonWakeAtMs.get(eventKey);
  if (wakeAt === undefined) {
    if (!scripted) {
      const wake = await sendWakeOnce({
        target: terminal,
        eventKey,
        text: formatWakeMessage(terminal, finding, deps.nowMs),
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

async function routeFinding(params: {
  readonly terminal: HerdrTerminal;
  readonly ownership: PatrolOwnership;
  readonly finding: PatrolFinding;
  readonly byAddress: ReadonlyMap<string, HerdrTerminal>;
  readonly productRefs: ReadonlySet<string>;
  readonly activeLiaisons: ReadonlyMap<string, ActiveLiaisonInfo>;
  readonly deps: WatchdogPatrolDeps;
}): Promise<void> {
  const { terminal, ownership, finding, byAddress, productRefs, activeLiaisons, deps } = params;
  if (ownership.kind === "ignore") return;
  const eventKey = `patrol:${bareAddress(terminal.address)}:${finding.reasonKind}:${String(finding.lastOutputMs)}`;
  const name = displayName(terminal);
  const tag = `watchdog:${bareAddress(terminal.address)}`;
  const reason = reasonLabel(finding.reasonKind, finding.ownBackground);

  switch (ownership.kind) {
    case "liaison":
      await handleLiaisonFinding({
        terminal,
        scripted: ownership.scripted,
        ambiguous: ownership.ambiguous,
        finding,
        eventKey,
        deps,
      });
      return;
    case "product": {
      const target = pickEscalationTarget(terminal, byAddress, productRefs, activeLiaisons);
      if (target !== null) {
        await sendWakeOnce({ target, eventKey, text: formatWakeMessage(terminal, finding, deps.nowMs), deps });
      } else {
        await pushOwnerOnce({ eventKey, body: `${name} · ${reason}`, tag, deps });
      }
      return;
    }
    case "helper_of_product":
      await sendWakeOnce({ target: ownership.parent, eventKey, text: formatWakeMessage(terminal, finding, deps.nowMs), deps });
      return;
    case "helper_of_owner":
      await pushOwnerOnce({ eventKey, body: `${name} (helper of ${displayName(ownership.parent)}) · ${reason}`, tag, deps });
      return;
    case "orphan_product": {
      const liaison = activeLiaisons.values().next().value?.terminal ?? null;
      if (liaison !== null) {
        await sendWakeOnce({ target: liaison, eventKey, text: formatWakeMessage(terminal, finding, deps.nowMs), deps });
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

export async function runWholeMachinePatrol(
  deps: WatchdogPatrolDeps,
  terminals: readonly HerdrTerminal[],
  rosters: readonly WorkGroupRosterDoc[],
): Promise<number> {
  const byAddress = new Map<string, HerdrTerminal>(terminals.map((t) => [bareAddress(t.address), t]));
  const productRefs = buildProductRegisteredRefs(rosters);
  const activeLiaisons = resolveActiveLiaisons(terminals);
  let examined = 0;

  for (const terminal of terminals) {
    if (terminal.state !== "live" || !isAiTerminal(terminal)) continue;
    const ownership = classifyTerminal(terminal, byAddress, productRefs, activeLiaisons);
    if (ownership.kind === "ignore") continue;
    examined += 1;
    const finding = await detectPatrolFinding(terminal, deps);
    if (finding === null) continue;
    await routeFinding({ terminal, ownership, finding, byAddress, productRefs, activeLiaisons, deps });
  }
  return examined;
}
