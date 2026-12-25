import type { AgentId, PendingQuestion } from "@orca-board/contract";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { askDraftKey } from "./ask-user-draft.ts";

/**
 * Human double-taps and OS mouse double-clicks typically land 50-350ms apart, and inhibiting an already-started
 * finger press after an unexpected card swap takes roughly 350-500ms of visual reaction time. Ignoring pointer
 * activations for 500ms right after one answerable dock card is replaced by another blocks accidental second taps
 * and race-condition taps right after an SSE swap, while reading a newly shown prompt takes longer than 500ms.
 */
const CARD_SWAP_POINTER_GUARD_MS = 500;

/**
 * Consecutive presses in a rapid multi-tap train (three or more taps in a row) arrive less than 500ms apart.
 * Whenever another pointer press lands while the swap guard is still active, extending the guard window to at least
 * `CARD_SWAP_POINTER_GUARD_MS` (500ms) from that press keeps blocking subsequent taps until the user pauses for at
 * least 500ms and taps intentionally.
 */
const CARD_SWAP_BURST_EXTENSION_MS = CARD_SWAP_POINTER_GUARD_MS;

/**
 * Submitting a card removes it from local state before the follow-up `GET /api/questions` round-trip brings up the
 * next prompt, leaving the dock briefly without an active card for tens to a few hundred milliseconds. Retaining the
 * just-exited card identity for 1,000ms treats a different prompt arriving across that short refresh gap as a card
 * swap, whereas a prompt arriving more than 1 second after returning to the composer acts immediately with 0ms delay.
 */
const RECENT_DOCK_CARD_EXIT_WINDOW_MS = 1_000;

/**
 * Upper tolerance for `event.timeStamp` being slightly ahead of `performance.now()` due to rounding, while still
 * falling back to `performance.now()` if an environment supplies epoch milliseconds instead of a monotonic timestamp.
 */
const EVENT_FUTURE_TOLERANCE_MS = 1_000;

export interface DockCardSwapGuardHandlers {
  readonly onPointerDownCapture: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerCancelCapture: () => void;
  readonly onKeyDownCapture: (event: ReactKeyboardEvent<HTMLElement>) => void;
  readonly onClickCapture: (event: ReactMouseEvent<HTMLElement>) => void;
}

interface ExitedDockCard {
  readonly cardKey: string;
  readonly exitedAtMs: number;
}

interface DockCardSwapGuardState {
  agentId: AgentId;
  currentCardKey: string | null;
  lastExitedCard: ExitedDockCard | null;
  guardUntilMs: number;
  pointerDownBlocked: boolean;
  acceptedPointerOnCard: boolean;
}

function readMonotonicNowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function readEventTimeMs(nativeEvent: Event): number {
  const nowMs = readMonotonicNowMs();
  const rawTimeStamp = nativeEvent.timeStamp;
  if (!Number.isFinite(rawTimeStamp) || rawTimeStamp <= 0) {
    return nowMs;
  }
  return rawTimeStamp <= nowMs + EVENT_FUTURE_TOLERANCE_MS ? rawTimeStamp : nowMs;
}

function readClickPointerType(nativeEvent: Event): string {
  if ("pointerType" in nativeEvent && typeof nativeEvent.pointerType === "string") {
    return nativeEvent.pointerType;
  }
  return "";
}

function resolveDockQuestionCardKey(question: PendingQuestion | null): string | null {
  if (question === null || !question.answerableOnBoard) {
    return null;
  }
  if (question.kind === "approval" && question.approval !== undefined) {
    const { toolName, summary, command, inputPreview } = question.approval;
    return `approval\0${question.id}\0${toolName}\0${summary ?? ""}\0${command ?? ""}\0${inputPreview ?? ""}`;
  }
  if (question.kind === "ask_user" && question.askUser !== undefined) {
    return `ask_user\0${askDraftKey(question.id, question.askUser)}`;
  }
  return null;
}

function hasRecentDifferentCardExit(
  lastExitedCard: ExitedDockCard | null,
  nextCardKey: string,
  nowMs: number,
): boolean {
  if (lastExitedCard === null || lastExitedCard.cardKey === nextCardKey) {
    return false;
  }
  return nowMs - lastExitedCard.exitedAtMs <= RECENT_DOCK_CARD_EXIT_WINDOW_MS;
}

function resetGuardStateForAgent(
  state: DockCardSwapGuardState,
  agentId: AgentId,
  cardKey: string | null,
): void {
  state.agentId = agentId;
  state.currentCardKey = cardKey;
  state.lastExitedCard = null;
  state.guardUntilMs = 0;
  state.pointerDownBlocked = false;
  state.acceptedPointerOnCard = true;
}

function syncDockCardSwapGuardState(
  state: DockCardSwapGuardState,
  agentId: AgentId,
  nextCardKey: string | null,
  nowMs: number,
): void {
  if (state.agentId !== agentId) {
    resetGuardStateForAgent(state, agentId, nextCardKey);
    return;
  }
  if (nextCardKey === state.currentCardKey) {
    return;
  }
  if (nextCardKey === null) {
    if (state.currentCardKey !== null) {
      state.lastExitedCard = { cardKey: state.currentCardKey, exitedAtMs: nowMs };
    }
    state.currentCardKey = null;
    state.guardUntilMs = 0;
    state.pointerDownBlocked = false;
    state.acceptedPointerOnCard = true;
    return;
  }
  const swapped =
    state.currentCardKey !== null ||
    hasRecentDifferentCardExit(state.lastExitedCard, nextCardKey, nowMs);
  state.currentCardKey = nextCardKey;
  state.lastExitedCard = null;
  state.pointerDownBlocked = false;
  state.guardUntilMs = swapped ? nowMs + CARD_SWAP_POINTER_GUARD_MS : 0;
  state.acceptedPointerOnCard = !swapped;
}

/**
 * Guards newly swapped-in bottom dock question cards against accidental second taps and cross-card double-clicks
 * without toggling `disabled` (preserving keyboard focus, Enter/Space activation, and screen reader virtual clicks).
 */
export function useDockCardSwapGuard(
  agentId: AgentId,
  activeQuestion: PendingQuestion | null,
): DockCardSwapGuardHandlers {
  const cardKey = resolveDockQuestionCardKey(activeQuestion);
  const stateRef = useRef<DockCardSwapGuardState>({
    agentId,
    currentCardKey: cardKey,
    lastExitedCard: null,
    guardUntilMs: 0,
    pointerDownBlocked: false,
    acceptedPointerOnCard: true,
  });

  useLayoutEffect(() => {
    const nowMs = readMonotonicNowMs();
    syncDockCardSwapGuardState(stateRef.current, agentId, cardKey, nowMs);
  }, [agentId, cardKey]);

  const onPointerDownCapture = useCallback((event: ReactPointerEvent<HTMLElement>): void => {
    if (event.button !== 0) {
      return;
    }
    const state = stateRef.current;
    const eventTimeMs = readEventTimeMs(event.nativeEvent);
    if (eventTimeMs < state.guardUntilMs) {
      state.pointerDownBlocked = true;
      state.guardUntilMs = Math.max(state.guardUntilMs, eventTimeMs + CARD_SWAP_BURST_EXTENSION_MS);
      return;
    }
    state.pointerDownBlocked = false;
  }, []);

  const onPointerCancelCapture = useCallback((): void => {
    stateRef.current.pointerDownBlocked = false;
  }, []);

  const onKeyDownCapture = useCallback((event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key === "Enter" || event.key === " ") {
      stateRef.current.pointerDownBlocked = false;
    }
  }, []);

  const onClickCapture = useCallback((event: ReactMouseEvent<HTMLElement>): void => {
    const state = stateRef.current;
    const isPointerClick =
      event.detail > 0 || readClickPointerType(event.nativeEvent) !== "";
    if (!isPointerClick) {
      state.pointerDownBlocked = false;
      return;
    }
    const wasBlockedPress = state.pointerDownBlocked;
    state.pointerDownBlocked = false;
    const eventTimeMs = readEventTimeMs(event.nativeEvent);
    const isCrossCardMultiClick = event.detail > 1 && !state.acceptedPointerOnCard;
    if (wasBlockedPress || eventTimeMs < state.guardUntilMs || isCrossCardMultiClick) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    state.acceptedPointerOnCard = true;
  }, []);

  return useMemo(
    () => ({ onPointerDownCapture, onPointerCancelCapture, onKeyDownCapture, onClickCapture }),
    [onClickCapture, onKeyDownCapture, onPointerCancelCapture, onPointerDownCapture],
  );
}
