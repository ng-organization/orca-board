import {
  MAX_OBSERVED_SCREEN_CHARS,
  type AgentSummary,
  type AskUserQuestionDetail,
  type QuestionId,
} from "@orca-board/contract";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import type { BoardService } from "../board-service.ts";
import { findOfferableCard, makeScreenCardId, type ScreenAskCardSource } from "./ask-card-answer.ts";

/**
 * Short deadline for reading a terminal screen while collecting observed questions.
 * Real herdr-core responds in ~1-5 ms; waiting the full 10s RPC timeout stalls the board.
 */
export const OBSERVED_SCREEN_READ_TIMEOUT_MS = 500;

interface ScreenCard {
  readonly id: QuestionId;
  readonly detail: AskUserQuestionDetail;
  readonly source: ScreenAskCardSource;
}

/** What the terminal gives when the conversation holds no pending call: a card to click, or the screen to look at. */
export interface ObservedScreen {
  readonly card: ScreenCard | null;
  readonly fallback: string | null;
  /** True when reading the screen failed or timed out, rather than returning no recognizable card. */
  readonly unavailable: boolean;
  /** Why a read failed; the caller logs it. */
  readonly failures: readonly unknown[];
}

interface ObservedScreenParams {
  readonly agent: AgentSummary;
  readonly boardService: BoardService;
  readonly homeDir: string | undefined;
  /** Whether the board could press keys in this terminal at all. */
  readonly canPressKeys: boolean;
}

type ReadResult<T> =
  | { readonly ok: true; readonly value: T | null; readonly unavailable?: false }
  | { readonly ok: true; readonly value: null; readonly unavailable: true }
  | { readonly ok: false; readonly cause: unknown };

export const NO_OBSERVED_SCREEN: ObservedScreen = { card: null, fallback: null, unavailable: false, failures: [] };

/** A plain read: asking for history as well makes herdr-core report the read as cut short. */
async function readCard({ agent, boardService, homeDir, canPressKeys }: ObservedScreenParams): Promise<ReadResult<ScreenCard>> {
  if (!canPressKeys || agent.provider !== "claude_code" || agent.waitingKind !== "answer") return { ok: true, value: null };
  try {
    const screen = await boardService.readTerminalScreen(agent.terminalId, undefined, OBSERVED_SCREEN_READ_TIMEOUT_MS);
    if (!screen.ok) return { ok: true, value: null, unavailable: true };
    if (screen.output.incomplete) return { ok: true, value: null };
    const found = findOfferableCard(screen.output.content, agent.activity, homeDir);
    if (found === null) return { ok: true, value: null };
    const card = { id: makeScreenCardId(agent, found.item), detail: { items: [found.item] }, source: { statusText: agent.activity } };
    return { ok: true, value: card };
  } catch (cause: unknown) {
    return { ok: false, cause };
  }
}

export async function readObservedFallbackScreen(
  boardService: BoardService,
  terminalId: AgentSummary["terminalId"],
  homeDir: string | undefined,
): Promise<ReadResult<string>> {
  try {
    const screen = await boardService.readTerminalScreen(terminalId, 60, OBSERVED_SCREEN_READ_TIMEOUT_MS);
    if (!screen.ok) return { ok: true, value: null, unavailable: true };
    if (screen.output.content.trim().length === 0) return { ok: true, value: null };
    return { ok: true, value: scrubHomePaths(screen.output.content, homeDir).slice(0, MAX_OBSERVED_SCREEN_CHARS) };
  } catch (cause: unknown) {
    return { ok: false, cause };
  }
}

export async function readObservedScreen(params: ObservedScreenParams): Promise<ObservedScreen> {
  const card = await readCard(params);
  if (card.ok && card.value !== null) return { card: card.value, fallback: null, unavailable: false, failures: [] };
  if (!card.ok || card.unavailable === true) {
    return {
      card: null,
      fallback: null,
      unavailable: true,
      failures: card.ok ? [] : [card.cause],
    };
  }
  const fallback = await readObservedFallbackScreen(params.boardService, params.agent.terminalId, params.homeDir);
  return {
    card: null,
    fallback: fallback.ok ? fallback.value : null,
    unavailable: !fallback.ok || fallback.unavailable === true,
    failures: fallback.ok ? [] : [fallback.cause],
  };
}
