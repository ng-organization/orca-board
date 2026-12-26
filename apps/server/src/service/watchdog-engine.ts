import type { AgentWaitingOn } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ProcessTreeCpuProbe, ProcessTreeCpuReading } from "../adapters/process-cpu-probe.ts";
import { isKnownExternalWait } from "./agent-waiting-on.ts";
import { classifyTerminalExit } from "./status-calculator.ts";
import { findBackgroundTasks, findWaitCommand, hasActiveBackgroundRecords } from "./watchdog-wait-commands.ts";
import { readParkedShellCount, readParkedWait, type ParkedWait } from "./watchdog-parked.ts";
import { matchTerminalPrompt, type WatchdogPromptKind, type WatchdogPromptMatch } from "./watchdog-prompt-rules.ts";
import { isSuppressedSessionEndReason, type WatchdogSessionEndReason } from "./watchdog-session-end.ts";

export type WatchdogReasonKind = WatchdogPromptKind | "terminal_error" | "unexpected_exit" | "silent_timeout" | "lost_background_wait";

type WatchdogActionKind =
  | "none"
  | "auto_quota_relaunch"
  | "auto_trust_confirm"
  | "escalate_parent"
  /** Only for a liaison whose own background work outlasted the limit or was lost: it can look for itself. */
  | "wake_self"
  | "push_owner";

/** Adds the terminal's own background work to what the board can tell; of a command only its name is kept. */
type WatchdogWaitingOn =
  | AgentWaitingOn
  | { readonly kind: "command"; readonly command: string }
  | { readonly kind: "background"; readonly tasks: readonly string[] };

/** What the caller knows about one AI terminal, before any probe runs. */
export interface WatchdogTerminalSnapshot {
  readonly terminal: HerdrTerminal;
  /** "agy", "claude" or any other program name. */
  readonly aiProgram: string;
  /** Latest real output or conversation activity; null falls back to the terminal's own timestamps. */
  readonly lastActivityAtMs: number | null;
  /** The board has not read the conversation yet, so no timestamp proves silence. */
  readonly activityUnread: boolean;
  /** Result of the shared "what is it waiting on" computation. */
  readonly waitingOn: AgentWaitingOn | null;
  /** False when the terminal runs on another machine, where its pids mean nothing to the local CPU probe. */
  readonly onThisMachine: boolean;
  /** Board's conclusion on whether active background records count as waiting; omitted falls back to records. */
  readonly waitingForBackground?: boolean;
  readonly sessionEndReason?: WatchdogSessionEndReason | null;
}

interface WatchdogScreenReading {
  readonly lines: readonly string[];
  /** Why the screen could not be read; null when it was. */
  readonly error: string | null;
}

interface WatchdogObservation extends WatchdogTerminalSnapshot {
  readonly screen: WatchdogScreenReading;
  readonly cpu: ProcessTreeCpuReading;
}

interface WatchdogEvidence {
  readonly screenTailLines: readonly string[];
  readonly screenError: string | null;
  readonly silentMinutes: number;
  readonly cpuActive: boolean;
  readonly cpuSummary: string;
  readonly waitingOn: WatchdogWaitingOn | null;
  /** Set for a terminal parked on background commands whose processes could be counted. */
  readonly backgroundShells: { readonly onScreen: number; readonly alive: number } | null;
}

/** Silence that would count as stuck, excused because the terminal's own background work is still within its limit. */
export interface WatchdogBackgroundHold {
  /** What is running; empty when only a number, or only CPU use, is known. */
  readonly names: readonly string[];
  /** How many background commands, when the screen says so and nothing is named. */
  readonly count: number | null;
}

export interface WatchdogJudgement {
  readonly address: string;
  readonly role: string | null;
  readonly aiProgram: string;
  readonly verdict: "healthy" | "stuck";
  readonly reasonKind: WatchdogReasonKind | null;
  readonly actionKind: WatchdogActionKind;
  /**
   * Reason, action and last output time: the same on every look until one of them changes; null when healthy.
   * To act once per event, callers must remember every key already acted on, not just the latest,
   * because the action may switch back and forth while the terminal stays silent.
   */
  readonly eventKey: string | null;
  /** The first look may catch a command that has only just ended: act only if the next round says the same. */
  readonly confirmNextRound: boolean;
  /** The prompt the terminal is stopped on, including where to press on a trust dialog. */
  readonly prompt: WatchdogPromptMatch | null;
  readonly backgroundHold: WatchdogBackgroundHold | null;
  /**
   * Background work of its own, on record or on its screen, whether or not anything holds it back.
   * Null when nothing is on record and the screen that would show it could not be read.
   */
  readonly hasOwnBackground: boolean | null;
  readonly evidence: WatchdogEvidence;
}

export interface WatchdogProbes {
  /** Returns the last `lines` lines of the terminal's screen. */
  readonly readScreen: (address: string, lines: number) => Promise<string>;
  readonly cpu: ProcessTreeCpuProbe;
  /** Aborts when the time for reading all screens is up. */
  readonly screenDeadline: AbortSignal;
}

const MS_PER_MINUTE = 60_000;
const TRUST_GRACE_MS = 180_000;
/** Tall enough for an approval box around a multi-line command. */
const SCREEN_READ_LINES = 60;
const EVIDENCE_TAIL_LINES = 20;
const SCREEN_READ_CONCURRENCY = 8;
const LIAISON_ROLE = "liaison";

export interface WatchdogLimits {
  readonly stallMinutes: number;
  /**
   * How long background work may explain silence, counted from the last new output: a command can
   * loop or burn CPU without ever getting anywhere.
   */
  readonly backgroundWaitMinutes: number;
  readonly nowMs: number;
}

function lastOutputMs({ terminal, lastActivityAtMs }: WatchdogTerminalSnapshot): number {
  return lastActivityAtMs ?? terminal.status_ms ?? terminal.created_ms;
}

function silentMs(observation: WatchdogTerminalSnapshot, nowMs: number): number {
  return Math.max(0, nowMs - lastOutputMs(observation));
}

/** A finished terminal keeps its end time, while the board forgets its last activity after some time. */
function eventKeyOf(reasonKind: WatchdogReasonKind, actionKind: WatchdogActionKind, snapshot: WatchdogTerminalSnapshot): string {
  const { state, finished_ms } = snapshot.terminal;
  const atMs = (state === "finished" ? finished_ms : null) ?? lastOutputMs(snapshot);
  return `${reasonKind}:${actionKind}@${new Date(atMs).toISOString()}`;
}

interface Finding {
  readonly reasonKind: WatchdogReasonKind;
  readonly prompt: WatchdogPromptMatch | null;
  /** About the terminal's own background work, which a liaison can look into itself. */
  readonly ownBackground?: true;
}

function findDirectStuck(observation: WatchdogObservation): Finding | null {
  const { terminal } = observation;
  const status = terminal.status ?? null;
  const prompt = matchTerminalPrompt({
    aiProgram: observation.aiProgram, status, screenLines: observation.screen.lines,
  });
  if (prompt !== null) return { reasonKind: prompt.kind, prompt };
  return status?.state === "error" ? { reasonKind: "terminal_error", prompt: null } : null;
}

/** A known external wait explains silence; anything else the board reports is kept as evidence only. */
function resolveWaitingOn({ terminal, waitingOn, cpu }: WatchdogObservation): WatchdogWaitingOn | null {
  if (isKnownExternalWait(waitingOn)) return waitingOn;
  const tasks = findBackgroundTasks(terminal);
  if (tasks.length > 0) return { kind: "background", tasks };
  const command = findWaitCommand(cpu.processes);
  return command === null ? waitingOn : { kind: "command", command };
}

interface Held {
  readonly hold: WatchdogBackgroundHold;
}

function describeHold(waitingOn: WatchdogWaitingOn | null, parked: ParkedWait | null): WatchdogBackgroundHold {
  if (waitingOn?.kind === "command") return { names: [waitingOn.command], count: null };
  if (waitingOn?.kind === "background") return { names: waitingOn.tasks, count: null };
  return { names: [], count: parked?.onScreen ?? null };
}

/**
 * Fewer commands alive than the screen says means one ended without waking the terminal; that is
 * checked while working, done, idle or with no status reported. Otherwise silence only counts while
 * working, or when parked on background commands after the turn ended, and
 * waiting on children, the merge queue or a Gemini slot explains silence for good; the terminal's own
 * background work (CPU use, a running command, a parked screen) only up to a limit.
 */
function findSilentTimeout(observation: WatchdogObservation, limits: WatchdogLimits, parked: ParkedWait | null): Finding | Held | null {
  const state = observation.terminal.status?.state;
  const lost = parked !== null && parked.alive !== null && parked.alive < parked.onScreen &&
    (state === undefined || state === "working" || state === "done" || state === "idle");
  const hasRecords = hasActiveBackgroundRecords(observation.terminal.records);
  const releasedPersistent = hasRecords && observation.waitingForBackground === false;
  const backgroundWaiting =
    observation.waitingForBackground ?? findBackgroundTasks(observation.terminal).length > 0;
  const silenceCounts =
    state === "working" ||
    (parked !== null && state === "done" && !releasedPersistent) ||
    (backgroundWaiting && (state === "done" || state === "idle"));
  if ((!lost && !silenceCounts) || observation.activityUnread) return null;
  const silent = silentMs(observation, limits.nowMs);
  if (silent < limits.stallMinutes * MS_PER_MINUTE) return null;
  if (lost) {
    return { reasonKind: "lost_background_wait", prompt: null, ownBackground: true };
  }
  if (isKnownExternalWait(observation.waitingOn)) return null;
  const waitingOn = resolveWaitingOn(observation);
  const hasBackgroundEvidence =
    parked !== null || observation.cpu.active || waitingOn?.kind === "command" || waitingOn?.kind === "background";
  if (!hasBackgroundEvidence && observation.onThisMachine) {
    return { reasonKind: "silent_timeout", prompt: null };
  }
  if (silent < limits.backgroundWaitMinutes * MS_PER_MINUTE) {
    return hasBackgroundEvidence ? { hold: describeHold(waitingOn, parked) } : null;
  }
  return hasBackgroundEvidence
    ? { reasonKind: "silent_timeout", prompt: null, ownBackground: true }
    : { reasonKind: "silent_timeout", prompt: null };
}

function isHookedClaude(observation: WatchdogObservation): boolean {
  return observation.aiProgram === "claude" && observation.terminal.labels["orca.managed"] === "1";
}

function isLiveUnexpectedExit(observation: WatchdogObservation): boolean {
  const { terminal } = observation;
  if (!isHookedClaude(observation)) return false;
  if (terminal.status !== null && terminal.status !== undefined) return false;
  if (!terminal.reported) return false;
  return !isSuppressedSessionEndReason(observation.sessionEndReason ?? null);
}

function findStuck(observation: WatchdogObservation, limits: WatchdogLimits, parked: ParkedWait | null): Finding | Held | null {
  if (observation.terminal.state === "finished") {
    return classifyTerminalExit(observation.terminal) === "crashed" ? { reasonKind: "unexpected_exit", prompt: null } : null;
  }
  const direct = findDirectStuck(observation);
  if (direct !== null) return direct;
  if (isLiveUnexpectedExit(observation)) {
    return { reasonKind: "unexpected_exit", prompt: null };
  }
  return findSilentTimeout(observation, limits, parked);
}

/** Confirming needs an exactly laid out dialog, a known question, the consent row and the cursor row; without them a parent has to look. */
function canAutoConfirmTrust(prompt: WatchdogPromptMatch | null, terminal: HerdrTerminal, nowMs: number): boolean {
  const choice = prompt?.trustChoice ?? null;
  return (
    prompt?.exactLayout === true && choice?.questionRecognized === true && choice.consentOptionIndex !== null && choice.cursorOptionIndex !== null &&
    nowMs - terminal.created_ms <= TRUST_GRACE_MS
  );
}

function chooseAction(finding: Finding, terminal: HerdrTerminal, nowMs: number): WatchdogActionKind {
  if (finding.reasonKind === "quota_prompt" && finding.prompt?.exactLayout === true) return "auto_quota_relaunch";
  if (finding.reasonKind === "trust_prompt" && canAutoConfirmTrust(finding.prompt, terminal, nowMs)) return "auto_trust_confirm";
  if (terminal.labels["orca.role"] !== LIAISON_ROLE) return "escalate_parent";
  return finding.ownBackground === true ? "wake_self" : "push_owner";
}

function tailLines(lines: readonly string[]): readonly string[] {
  const lastTextIndex = lines.findLastIndex((line) => line.trim().length > 0);
  return lines.slice(0, lastTextIndex + 1).slice(-EVIDENCE_TAIL_LINES);
}

function ownBackgroundOf({ terminal, aiProgram, screen }: WatchdogObservation, parked: ParkedWait | null): boolean | null {
  if (parked !== null || findBackgroundTasks(terminal).length > 0) return true;
  // Only Claude's screen can show a wait that nothing has on record.
  return aiProgram === "claude" && screen.error !== null ? null : false;
}

/**
 * Judges one observed AI terminal. Pure: the same rules apply whatever role, group or project
 * the terminal belongs to. Direct causes (exit, prompts, error) are judged before silence.
 */
function judgeTerminal(observation: WatchdogObservation, limits: WatchdogLimits): WatchdogJudgement {
  const { terminal, screen, cpu } = observation;
  const parked = readParkedWait({ aiProgram: observation.aiProgram, screenLines: screen.lines, processes: cpu.processes, rootPid: terminal.pid ?? null });
  const result = findStuck(observation, limits, parked);
  const finding = result !== null && "reasonKind" in result ? result : null;
  const actionKind = finding === null ? "none" : chooseAction(finding, terminal, limits.nowMs);
  return {
    address: terminal.address,
    role: terminal.labels["orca.role"] ?? null,
    aiProgram: observation.aiProgram,
    verdict: finding === null ? "healthy" : "stuck",
    reasonKind: finding?.reasonKind ?? null,
    actionKind,
    eventKey: finding === null ? null : eventKeyOf(finding.reasonKind, actionKind, observation),
    confirmNextRound:
      finding?.reasonKind === "lost_background_wait" ||
      (finding?.reasonKind === "unexpected_exit" && terminal.state === "live"),
    prompt: finding?.prompt ?? null,
    backgroundHold: result !== null && "hold" in result ? result.hold : null,
    hasOwnBackground: ownBackgroundOf(observation, parked),
    evidence: {
      screenTailLines: tailLines(screen.lines),
      screenError: screen.error,
      silentMinutes: Math.floor(silentMs(observation, limits.nowMs) / MS_PER_MINUTE),
      cpuActive: cpu.active,
      cpuSummary: cpu.summary,
      waitingOn: resolveWaitingOn(observation),
      backgroundShells: parked === null || parked.alive === null ? null : { onScreen: parked.onScreen, alive: parked.alive },
    },
  };
}

const SCREEN_TIME_UP: WatchdogScreenReading = {
  lines: [], error: "not read: the time limit for reading all screens was reached",
};

function whenAborted(signal: AbortSignal): Promise<WatchdogScreenReading> {
  if (signal.aborted) return Promise.resolve(SCREEN_TIME_UP);
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => { resolve(SCREEN_TIME_UP); }, { once: true });
  });
}

async function readScreenSafely(address: string, probes: WatchdogProbes): Promise<WatchdogScreenReading> {
  try {
    const text = await probes.readScreen(address, SCREEN_READ_LINES);
    return { lines: text.split(/\r?\n/u), error: null };
  } catch (err: unknown) {
    return { lines: [], error: err instanceof Error ? err.message : String(err) };
  }
}

async function readScreens(
  snapshots: readonly WatchdogTerminalSnapshot[],
  probes: WatchdogProbes,
): Promise<readonly WatchdogScreenReading[]> {
  const timeUp = whenAborted(probes.screenDeadline);
  const readings: WatchdogScreenReading[] = [];
  for (let start = 0; start < snapshots.length; start += SCREEN_READ_CONCURRENCY) {
    const batch = snapshots.slice(start, start + SCREEN_READ_CONCURRENCY);
    readings.push(...(await Promise.all(batch.map(({ terminal }) => probes.screenDeadline.aborted
      ? timeUp
      : Promise.race([readScreenSafely(terminal.address, probes), timeUp])))));
  }
  return readings;
}

const UNREAD_SCREEN: WatchdogScreenReading = { lines: [], error: "screen was not read" };
const EMPTY_CPU: ProcessTreeCpuReading = { active: false, processes: [], summary: "" };

function whyCpuNotNeeded(
  snapshot: WatchdogTerminalSnapshot,
  screen: WatchdogScreenReading,
  limits: WatchdogLimits,
): string | null {
  if (snapshot.terminal.state === "finished") return "not measured: the terminal has finished";
  if (!snapshot.onThisMachine) return "not measured: the terminal runs on another machine";
  const prelim: WatchdogObservation = { ...snapshot, screen, cpu: EMPTY_CPU };
  if (findDirectStuck(prelim) !== null) return "not measured: direct stuck state";
  if (isLiveUnexpectedExit(prelim)) return "not measured: unexpected exit";
  const state = snapshot.terminal.status?.state;
  const hasParkedText = snapshot.aiProgram === "claude" && readParkedShellCount(screen.lines) !== null;
  const mayBeLost = hasParkedText && (state === undefined || state === "working" || state === "done" || state === "idle");
  const hasRecords = hasActiveBackgroundRecords(snapshot.terminal.records);
  const releasedPersistent = hasRecords && snapshot.waitingForBackground === false;
  const backgroundWaiting =
    snapshot.waitingForBackground ?? findBackgroundTasks(snapshot.terminal).length > 0;
  const silenceCounts =
    state === "working" ||
    (hasParkedText && state === "done" && !releasedPersistent) ||
    (backgroundWaiting && (state === "done" || state === "idle"));
  if (!mayBeLost && !silenceCounts) return "not measured: terminal is not counting silence";
  if (snapshot.activityUnread) return "not measured: conversation activity not read";
  if (silentMs(snapshot, limits.nowMs) < limits.stallMinutes * MS_PER_MINUTE) {
    return "not measured: not silent past stall threshold";
  }
  if (!mayBeLost && isKnownExternalWait(snapshot.waitingOn)) {
    return "not measured: waiting on external work";
  }
  return null;
}

async function readCpu(
  snapshots: readonly WatchdogTerminalSnapshot[],
  screens: readonly WatchdogScreenReading[],
  limits: WatchdogLimits,
  probe: ProcessTreeCpuProbe,
): Promise<ReadonlyMap<string, ProcessTreeCpuReading>> {
  const measurable = snapshots.filter((snapshot, idx) =>
    whyCpuNotNeeded(snapshot, screens[idx] ?? UNREAD_SCREEN, limits) === null,
  );
  if (measurable.length === 0) return new Map();
  const readings = await probe.sample(
    measurable.map(({ terminal }) => ({ rootPid: terminal.pid ?? null, foregroundPid: terminal.foreground?.pid ?? null })),
  );
  return new Map(measurable.flatMap(({ terminal }, idx) => {
    const reading = readings[idx];
    return reading === undefined ? [] : [[terminal.address, reading] as const];
  }));
}

/** Runs the read-only probes over all snapshots and judges each one; one judgement per snapshot, in order. */
export async function inspectTerminals(params: WatchdogLimits & {
  readonly snapshots: readonly WatchdogTerminalSnapshot[];
  readonly probes: WatchdogProbes;
}): Promise<readonly WatchdogJudgement[]> {
  const { snapshots, probes, ...limits } = params;
  const screens = await readScreens(snapshots, probes);
  const cpuByAddress = await readCpu(snapshots, screens, limits, probes.cpu);
  return snapshots.map((snapshot, idx) => {
    const screen = screens[idx] ?? UNREAD_SCREEN;
    return judgeTerminal({
      ...snapshot,
      screen,
      cpu: cpuByAddress.get(snapshot.terminal.address) ?? {
        active: false, processes: [], summary: whyCpuNotNeeded(snapshot, screen, limits) ?? "not measured: the probe gave no reading",
      },
    }, limits);
  });
}
