import {
  MAX_OBSERVED_SCREEN_CHARS,
  type AgentId,
  type AgentSummary,
  type AskUserQuestionDetail,
  type QuestionId,
} from "@orca-board/contract";
import type { ScreenReadLane } from "../../adapters/herdr-types.ts";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import type { BoardService, ReadTerminalScreenResult } from "../board-service.ts";
import { findOfferableCard, makeScreenCardId, type ScreenAskCardSource } from "./ask-card-answer.ts";

/**
 * Soft deadline for reading a terminal screen while collecting observed questions.
 * Real herdr-core responds in ~1-5 ms; waiting the full 10s RPC timeout stalls the board.
 * The underlying read still runs to the default 10s RPC timeout so slow reads finish and notify.
 */
const OBSERVED_SCREEN_READ_TIMEOUT_MS = 500;
const LATE_SCREEN_READ_TTL_MS = 5_000;

interface InFlightSlowRead {
  readonly stopToken: string;
  readonly promise: Promise<ReadTerminalScreenResult>;
  timedOut: boolean;
}

interface ReadySlowRead {
  readonly stopToken: string;
  readonly result: Extract<ReadTerminalScreenResult, { readonly ok: true }>;
  readonly arrivedAtMs: number;
}

export interface ObservedSlowScreenReadContext {
  readonly agentId: AgentId;
  readonly stopToken: string;
  readonly isCurrentStop: () => boolean;
  readonly onLateReady: (agentId: AgentId) => void;
  readonly onLateError?: (agentId: AgentId, err: unknown) => void;
}

interface PullScreenReadContext extends ObservedSlowScreenReadContext {
  readonly slowReads: ObservedSlowScreenReads;
}

/** Either a board pull, which leaves a slow terminal behind, or a read that waits and only names its queue. */
export type ObservedScreenReadContext = PullScreenReadContext | { readonly lane: ScreenReadLane };

function showsSameScreen(
  stored: Extract<ReadTerminalScreenResult, { readonly ok: true }> | null,
  late: Extract<ReadTerminalScreenResult, { readonly ok: true }>,
): boolean {
  return stored !== null && stored.output.content === late.output.content && stored.output.incomplete === late.output.incomplete;
}

/**
 * The screen reads of board pulls. Every pull reads the terminal and leaves after 500ms; the read
 * runs on to its 10s RPC timeout. Whoever left is owed a `questions_changed` once a screen arrives,
 * and that late screen stands in only for a pull the terminal keeps waiting again.
 */
export class ObservedSlowScreenReads {
  private readonly nowMs: () => number;
  private readonly timeoutMs: number;
  private readonly inFlight = new Map<string, InFlightSlowRead>();
  private readonly ready = new Map<string, ReadySlowRead>();
  private readonly owed = new Map<string, string>();
  private closed = false;

  constructor(options: { readonly nowMs?: () => number; readonly timeoutMs?: number } = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? OBSERVED_SCREEN_READ_TIMEOUT_MS;
  }

  /** The stored screens no longer show what the AI shows now; pulls that left are still owed a notice. */
  dropReady(agentId: AgentId): void {
    const prefix = `${agentId}\0`;
    for (const key of [...this.ready.keys()]) {
      if (key.startsWith(prefix)) this.ready.delete(key);
    }
  }

  /** What was being waited for is over: the AI went on, ended, or the card was answered. */
  forgetAgent(agentId: AgentId): void {
    const prefix = `${agentId}\0`;
    for (const entries of [this.inFlight, this.ready, this.owed]) {
      for (const key of [...entries.keys()]) {
        if (key.startsWith(prefix)) entries.delete(key);
      }
    }
  }

  close(): void {
    this.closed = true;
    this.inFlight.clear();
    this.ready.clear();
    this.owed.clear();
  }

  read(params: {
    readonly boardService: Pick<BoardService, "readTerminalScreen">;
    readonly terminalId: AgentSummary["terminalId"];
    readonly lines: number | undefined;
    readonly ctx: ObservedSlowScreenReadContext;
  }): Promise<ReadTerminalScreenResult | null> {
    const key = `${params.ctx.agentId}\0${params.lines === undefined ? "full" : String(params.lines)}`;
    const existing = this.inFlight.get(key);
    // Only short-circuit when an in-flight read for this stop has already soft-timed-out;
    // a fresh overlapping read must still run so newer list() calls never block on older ones.
    if (existing !== undefined && existing.stopToken === params.ctx.stopToken && existing.timedOut) {
      return Promise.resolve(this.storedScreen(key, params.ctx.stopToken));
    }

    const promise = params.boardService.readTerminalScreen(params.terminalId, params.lines, { lane: "pull" });
    const entry: InFlightSlowRead = { stopToken: params.ctx.stopToken, promise, timedOut: false };
    this.inFlight.set(key, entry);
    promise.then(
      (result) => {
        this.onReadSettled(key, entry, result, params.ctx);
      },
      (err: unknown) => {
        if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
        params.ctx.onLateError?.(params.ctx.agentId, err);
      },
    );
    return this.raceSoftDeadline(key, entry);
  }

  private storedScreen(
    key: string,
    stopToken: string,
  ): Extract<ReadTerminalScreenResult, { readonly ok: true }> | null {
    const cached = this.ready.get(key);
    if (cached === undefined) return null;
    if (cached.stopToken !== stopToken || this.nowMs() - cached.arrivedAtMs > LATE_SCREEN_READ_TTL_MS) {
      this.ready.delete(key);
      return null;
    }
    return cached.result;
  }

  private onReadSettled(
    key: string,
    entry: InFlightSlowRead,
    result: ReadTerminalScreenResult,
    ctx: ObservedSlowScreenReadContext,
  ): void {
    if (this.inFlight.get(key) !== entry) return;
    this.inFlight.delete(key);
    if (this.closed) return;
    // Nobody left without a screen, so whoever asked has a newer one than the stored.
    if (this.owed.get(key) !== entry.stopToken) {
      this.ready.delete(key);
      return;
    }
    this.owed.delete(key);
    if (!result.ok || !ctx.isCurrentStop()) return;
    const stored = this.storedScreen(key, entry.stopToken);
    this.ready.set(key, { stopToken: entry.stopToken, result, arrivedAtMs: this.nowMs() });
    // A terminal that is always slow would otherwise have the board pull for ever.
    if (!showsSameScreen(stored, result)) ctx.onLateReady(ctx.agentId);
  }

  private raceSoftDeadline(key: string, entry: InFlightSlowRead): Promise<ReadTerminalScreenResult | null> {
    return new Promise<ReadTerminalScreenResult | null>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        entry.timedOut = true;
        if (this.inFlight.has(key)) this.owed.set(key, entry.stopToken);
        resolve(this.storedScreen(key, entry.stopToken));
      }, this.timeoutMs);
      timer.unref();
      entry.promise.then(
        (result) => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            resolve(result);
          }
        },
        (err: unknown) => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        },
      );
    });
  }
}

export function readTerminalScreenForObserved(
  boardService: BoardService,
  terminalId: AgentSummary["terminalId"],
  lines: number | undefined,
  readContext: ObservedScreenReadContext | undefined,
): Promise<ReadTerminalScreenResult | null> {
  if (readContext === undefined || "lane" in readContext) {
    return boardService.readTerminalScreen(terminalId, lines, { lane: readContext?.lane ?? "lookup" });
  }
  return readContext.slowReads.read({
    boardService,
    terminalId,
    lines,
    ctx: {
      agentId: readContext.agentId,
      stopToken: readContext.stopToken,
      isCurrentStop: readContext.isCurrentStop,
      onLateReady: readContext.onLateReady,
      ...(readContext.onLateError !== undefined ? { onLateError: readContext.onLateError } : {}),
    },
  });
}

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
  readonly readContext?: ObservedScreenReadContext;
}

type ReadResult<T> =
  | { readonly ok: true; readonly value: T | null; readonly unavailable?: false }
  | { readonly ok: true; readonly value: null; readonly unavailable: true }
  | { readonly ok: false; readonly cause: unknown };

export const NO_OBSERVED_SCREEN: ObservedScreen = { card: null, fallback: null, unavailable: false, failures: [] };

/** A plain read: asking for history as well makes herdr-core report the read as cut short. */
async function readCard({ agent, boardService, homeDir, canPressKeys, readContext }: ObservedScreenParams): Promise<ReadResult<ScreenCard>> {
  if (!canPressKeys || agent.provider !== "claude_code" || agent.waitingKind !== "answer") return { ok: true, value: null };
  try {
    const screen = await readTerminalScreenForObserved(boardService, agent.terminalId, undefined, readContext);
    if (screen === null || !screen.ok) return { ok: true, value: null, unavailable: true };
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
  readContext?: ObservedScreenReadContext,
): Promise<ReadResult<string>> {
  try {
    const screen = await readTerminalScreenForObserved(boardService, terminalId, 60, readContext);
    if (screen === null || !screen.ok) return { ok: true, value: null, unavailable: true };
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
  const fallback = await readObservedFallbackScreen(params.boardService, params.agent.terminalId, params.homeDir, params.readContext);
  return {
    card: null,
    fallback: fallback.ok ? fallback.value : null,
    unavailable: !fallback.ok || fallback.unavailable === true,
    failures: fallback.ok ? [] : [fallback.cause],
  };
}
