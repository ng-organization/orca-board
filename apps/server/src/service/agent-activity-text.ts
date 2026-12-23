import type { AgentProvider, AgentSummary } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";

/**
 * Status lines the AI programs write by themselves, which say nothing about the work. Whole-line
 * patterns, per program, only for wordings seen in real samples; an unknown wording is shown as is.
 */
const BUILT_IN_STATUS_PATTERNS: Readonly<Partial<Record<AgentProvider, readonly RegExp[]>>> = {
  // "1 shell still running", "2 monitors still running": the turn is over, background work is not.
  claude_code: [/^\d+ [a-z]+ still running$/iu],
};

export function isBuiltInStatusText(provider: AgentProvider, text: string): boolean {
  return BUILT_IN_STATUS_PATTERNS[provider]?.some((pattern) => pattern.test(text)) ?? false;
}

/** What one agent's titles were last, and whether they belong to the round it is in or just finished. */
interface TitleRound {
  readonly windowTitle: string;
  readonly statusTitle: string;
  readonly isCurrent: boolean;
  readonly turn: number;
  /** The agent left "working", but herdr-core's `turn` event for that has not arrived yet. */
  readonly turnPending: boolean;
  readonly working: boolean;
  /** Finished, interrupted or failed since it last worked. Neither waiting for the owner nor never having worked counts. */
  readonly stopped: boolean;
}

/**
 * Keyed by the summary object the board has published, so a removed agent or a restarted board
 * leaves nothing behind. In memory only (ADR 0013).
 */
const titleRounds = new WeakMap<AgentSummary, TitleRound>();

function isStoppedState(terminal: HerdrTerminal): boolean {
  const state = terminal.status?.state;
  return state === "done" || state === "idle" || state === "error";
}

function firstTitleRound(terminal: HerdrTerminal): TitleRound {
  const working = terminal.status?.state === "working";
  return {
    windowTitle: terminal.title.trim(),
    statusTitle: terminal.status?.title?.trim() ?? "",
    // `turn` counts finished rounds: 1 while working already means the second round.
    isCurrent: terminal.turn === 0 || (terminal.turn === 1 && !working),
    turn: terminal.turn,
    turnPending: false,
    working,
    stopped: terminal.turn > 0 && isStoppedState(terminal),
  };
}

/**
 * Whether work started again after a stop. `turn` also goes up when the agent pauses for an
 * approval, so a higher number alone proves nothing; it only counts beyond what the change of
 * state explains, which happens when events were missed while disconnected.
 */
function startedNewRound(prev: TitleRound, terminal: HerdrTerminal): boolean {
  const working = terminal.status?.state === "working";
  if (prev.stopped && working) return true;
  const explainedByPause = !prev.stopped && !working ? 1 : 0;
  const expected = prev.turn + Math.max(prev.turnPending ? 1 : 0, explainedByPause);
  return terminal.turn > expected;
}

function titleOr(previous: string, reported: string | undefined): string {
  const title = reported?.trim() ?? "";
  return title === "" ? previous : title;
}

function nextTitleRound(prev: TitleRound | undefined, terminal: HerdrTerminal): TitleRound {
  // `turn` only goes down when the terminal was restarted.
  if (prev === undefined || terminal.turn < prev.turn) return firstTitleRound(terminal);
  const working = terminal.status?.state === "working";
  // Programs may leave a title out of a report; only a different one is a change.
  const windowTitle = titleOr(prev.windowTitle, terminal.title);
  const statusTitle = titleOr(prev.statusTitle, terminal.status?.title);
  const changed = windowTitle !== prev.windowTitle || statusTitle !== prev.statusTitle;
  const turnPending =
    terminal.turn === prev.turn && (prev.turnPending || (prev.working && !working));
  const hasWorked = terminal.turn > 0 || turnPending;
  return {
    windowTitle,
    statusTitle,
    // A title that changed while rounds went by unseen may belong to any of them.
    isCurrent: !startedNewRound(prev, terminal) && (changed || prev.isCurrent),
    turn: terminal.turn,
    turnPending,
    working,
    stopped: (hasWorked && isStoppedState(terminal)) || (prev.stopped && !working),
  };
}

/** Whether the terminal's title still says what the agent is doing, given what the board last published. */
export function isTitleCurrent(
  published: AgentSummary | undefined,
  terminal: HerdrTerminal,
): boolean {
  const prev = published === undefined ? undefined : titleRounds.get(published);
  return nextTitleRound(prev, terminal).isCurrent;
}

/** Hands the title's round on from the summary published before to the one replacing it. */
export function rememberTitleRound(
  previous: AgentSummary | undefined,
  next: AgentSummary,
  terminal: HerdrTerminal,
): void {
  const prev = previous === undefined ? undefined : titleRounds.get(previous);
  titleRounds.set(next, nextTitleRound(prev, terminal));
}
