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

const CARD_SWAP_POINTER_GUARD_MS = 500;

/**
 * Consecutive presses in a rapid multi-tap train (three or more taps in a row) arrive less than 500ms apart.
 * Whenever another pointer press lands while the swap guard is still active, extending the guard window to at least
 * `CARD_SWAP_POINTER_GUARD_MS` (500ms) from that press keeps blocking subsequent taps until the user pauses for at
 * least 500ms and taps intentionally.
 */
const CARD_SWAP_BURST_EXTENSION_MS = CARD_SWAP_POINTER_GUARD_MS;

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

interface DockCardSwapGuardState {
  agentId: AgentId;
  currentCardKey: string | null;
  lastExitedCardKey: string | null;
  guardUntilMs: number;
  awaitingPaint: boolean;
  paintGeneration: number;
  firstFrameId: number | null;
  secondFrameId: number | null;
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

function cancelPendingPaintGuard(state: DockCardSwapGuardState): void {
  state.paintGeneration += 1;
  if (
    state.firstFrameId !== null &&
    typeof window !== "undefined" &&
    typeof window.cancelAnimationFrame === "function"
  ) {
    window.cancelAnimationFrame(state.firstFrameId);
  }
  state.firstFrameId = null;
  if (
    state.secondFrameId !== null &&
    typeof window !== "undefined" &&
    typeof window.cancelAnimationFrame === "function"
  ) {
    window.cancelAnimationFrame(state.secondFrameId);
  }
  state.secondFrameId = null;
}

function schedulePaintGuard(
  state: DockCardSwapGuardState,
  agentId: AgentId,
  cardKey: string | null,
): void {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
    state.awaitingPaint = false;
    state.guardUntilMs = readMonotonicNowMs() + CARD_SWAP_POINTER_GUARD_MS;
    return;
  }
  const generation = state.paintGeneration;
  state.firstFrameId = window.requestAnimationFrame(() => {
    state.firstFrameId = null;
    if (
      state.paintGeneration !== generation ||
      !state.awaitingPaint ||
      state.agentId !== agentId ||
      state.currentCardKey !== cardKey
    ) {
      return;
    }
    state.secondFrameId = window.requestAnimationFrame(() => {
      state.secondFrameId = null;
      if (
        state.paintGeneration !== generation ||
        !state.awaitingPaint ||
        state.agentId !== agentId ||
        state.currentCardKey !== cardKey
      ) {
        return;
      }
      state.awaitingPaint = false;
      state.guardUntilMs = readMonotonicNowMs() + CARD_SWAP_POINTER_GUARD_MS;
    });
  });
}

function hasDifferentExitedCard(
  lastExitedCardKey: string | null,
  nextCardKey: string,
): boolean {
  return lastExitedCardKey !== null && lastExitedCardKey !== nextCardKey;
}

function resetGuardStateForAgent(
  state: DockCardSwapGuardState,
  agentId: AgentId,
  cardKey: string | null,
): void {
  cancelPendingPaintGuard(state);
  state.agentId = agentId;
  state.currentCardKey = cardKey;
  state.lastExitedCardKey = null;
  state.guardUntilMs = 0;
  state.awaitingPaint = false;
  state.pointerDownBlocked = false;
  state.acceptedPointerOnCard = true;
}

function syncDockCardSwapGuardState(
  state: DockCardSwapGuardState,
  agentId: AgentId,
  nextCardKey: string | null,
): boolean {
  if (state.agentId !== agentId) {
    resetGuardStateForAgent(state, agentId, nextCardKey);
    return false;
  }
  if (nextCardKey === state.currentCardKey) {
    return false;
  }
  if (nextCardKey === null) {
    cancelPendingPaintGuard(state);
    if (state.currentCardKey !== null) {
      state.lastExitedCardKey = state.currentCardKey;
    }
    state.currentCardKey = null;
    state.guardUntilMs = 0;
    state.awaitingPaint = false;
    state.pointerDownBlocked = false;
    state.acceptedPointerOnCard = true;
    return false;
  }
  const swapped =
    state.currentCardKey !== null ||
    hasDifferentExitedCard(state.lastExitedCardKey, nextCardKey);
  cancelPendingPaintGuard(state);
  state.currentCardKey = nextCardKey;
  state.lastExitedCardKey = null;
  state.pointerDownBlocked = false;
  state.guardUntilMs = 0;
  state.awaitingPaint = swapped;
  state.acceptedPointerOnCard = !swapped;
  return swapped;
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
    lastExitedCardKey: null,
    guardUntilMs: 0,
    awaitingPaint: false,
    paintGeneration: 0,
    firstFrameId: null,
    secondFrameId: null,
    pointerDownBlocked: false,
    acceptedPointerOnCard: true,
  });

  useLayoutEffect(() => {
    const state = stateRef.current;
    const swapped = syncDockCardSwapGuardState(state, agentId, cardKey);
    if (
      swapped ||
      (state.awaitingPaint && state.firstFrameId === null && state.secondFrameId === null)
    ) {
      schedulePaintGuard(state, agentId, cardKey);
    }
    return () => {
      cancelPendingPaintGuard(state);
    };
  }, [agentId, cardKey]);

  const onPointerDownCapture = useCallback((event: ReactPointerEvent<HTMLElement>): void => {
    if (event.button !== 0) {
      return;
    }
    const state = stateRef.current;
    if (state.awaitingPaint) {
      state.pointerDownBlocked = true;
      return;
    }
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
    if (
      state.awaitingPaint ||
      wasBlockedPress ||
      eventTimeMs < state.guardUntilMs ||
      isCrossCardMultiClick
    ) {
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
