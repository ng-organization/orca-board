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

interface Title {
  readonly text: string;
  /** Whether it belongs to the round the agent is in or just finished. */
  readonly isCurrent: boolean;
}

/**
 * One agent's titles and where its rounds stand. The window title and the one in the status are
 * followed apart: when one changes, the other may still be the old one.
 */
interface TitleRound {
  readonly windowTitle: Title;
  readonly statusTitle: Title;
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
  // `turn` counts finished rounds: 1 while working already means the second round.
  const isCurrent = terminal.turn === 0 || (terminal.turn === 1 && !working);
  return {
    windowTitle: { text: titleOr("", terminal.title), isCurrent },
    statusTitle: { text: titleOr("", terminal.status?.title), isCurrent },
    turn: terminal.turn,
    turnPending: false,
    working,
    stopped: terminal.turn > 0 && isStoppedState(terminal),
  };
}

/**
 * Whether rounds may have gone by unseen, as while disconnected. `turn` also goes up when the agent
 * pauses for an approval, so a higher number only counts beyond what the change of state explains.
 */
function missedRounds(prev: TitleRound, terminal: HerdrTerminal): boolean {
  const explainedByPause = !prev.stopped && terminal.status?.state !== "working" ? 1 : 0;
  return terminal.turn > prev.turn + Math.max(prev.turnPending ? 1 : 0, explainedByPause);
}

function titleOr(previous: string, reported: string | undefined): string {
  const title = reported?.trim() ?? "";
  return title === "" ? previous : title;
}

function nextTitleRound(prev: TitleRound | undefined, terminal: HerdrTerminal): TitleRound {
  // `turn` only goes down when the terminal was restarted.
  if (prev === undefined || terminal.turn < prev.turn) return firstTitleRound(terminal);
  const working = terminal.status?.state === "working";
  // Programs may leave a title out of a report, so an empty one is no change. Neither is the first
  // title in a status: it may have been the title all along.
  const windowText = titleOr(prev.windowTitle.text, terminal.title);
  const statusText = titleOr(prev.statusTitle.text, terminal.status?.title);
  const windowChanged = windowText !== prev.windowTitle.text;
  const statusChanged = prev.statusTitle.text !== "" && statusText !== prev.statusTitle.text;
  // A new round outdates every title but the one its own status report brings along.
  const startsRound = prev.stopped && working;
  const windowIsCurrent = !startsRound && (windowChanged || prev.windowTitle.isCurrent);
  const statusIsCurrent = statusChanged || (!startsRound && prev.statusTitle.isCurrent);
  // A title that changed while rounds went by unseen may belong to any of them.
  const missed = missedRounds(prev, terminal);
  const turnPending =
    terminal.turn === prev.turn && (prev.turnPending || (prev.working && !working));
  const hasWorked = terminal.turn > 0 || turnPending;
  return {
    windowTitle: { text: windowText, isCurrent: !missed && windowIsCurrent },
    statusTitle: { text: statusText, isCurrent: !missed && statusIsCurrent },
    turn: terminal.turn,
    turnPending,
    working,
    stopped: (hasWorked && isStoppedState(terminal)) || (prev.stopped && !working),
  };
}

/**
 * Whether the title the board would show, the status one before the window one, still says what the
 * agent is doing, given what the board last published.
 */
export function isTitleCurrent(
  published: AgentSummary | undefined,
  terminal: HerdrTerminal,
): boolean {
  const prev = published === undefined ? undefined : titleRounds.get(published);
  const { statusTitle, windowTitle } = nextTitleRound(prev, terminal);
  return titleOr("", terminal.status?.title) === "" ? windowTitle.isCurrent : statusTitle.isCurrent;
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
