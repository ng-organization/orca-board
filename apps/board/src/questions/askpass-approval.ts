import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { readIsWideViewport } from "../agents/sidebar/board-viewport.ts";
import { computeCalibratedServerNowMs } from "../pairing/devices/device-time.ts";

export type AskpassProgram = "sudo" | "ssh-add" | "ssh-keygen";

// Everything that is invisible, reorders text or only looks like a plain space:
// controls, format/bidi characters, unassigned code points, line separators, blank fillers and non-ASCII spaces.
const DECEPTIVE_CHARS = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800\u{1d159}]/gu;

function escapeDeceptiveChar(char: string): string {
  switch (char) {
    case " ": return char;
    case "\n": return "\\n";
    case "\r": return "\\r";
    case "\t": return "\\t";
    default: return escapeCodePoint(char);
  }
}

// Combining marks with no letter or digit to sit on would be drawn over the quote, slash or space before them.
const STRAY_MARKS = /(?:^|[^\p{L}\p{N}\p{M}])\p{M}+/gu;
// Dozens of marks stacked on one letter draw a bar over the lines around it; real writing rarely needs more than two.
const MAX_STACKED_MARKS = 2;
const STACKED_MARKS = /\p{M}{3,}/gu;

// Characters that look like a quote or a backslash (Unicode confusables of ', " and \).
const QUOTE_OR_BACKSLASH_LOOKALIKES =
  /\u{16f51}|\u{16f52}|[\u00b4\u02b9-\u02bf\u02c8\u02ca\u02cb\u02dd\u02ee\u02f4\u02f6\u0374\u0384\u055a\u055d\u05f3\u05f4\u07f4\u07f5\u144a\u16cc\u1fbd\u1fbf\u1fef\u1ffd\u1ffe\u2018-\u201f\u2032-\u2037\u2057\u275b-\u275e\u301d-\u301f\u3003\ua78b\ua78c\uff02\uff07\uff40\u2216\u27cd\u29f5\u29f9\u2f02\u31d4\u4e36\ufe68\uff3c\u{1d20f}\u{1d23b}]/gu;

function escapeCodePoint(char: string): string {
  return `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`;
}

function revealHiddenChars(text: string): string {
  return text
    .replace(DECEPTIVE_CHARS, escapeDeceptiveChar)
    .replace(STRAY_MARKS, (run) => run.replace(/\p{M}/gu, escapeCodePoint))
    .replace(STACKED_MARKS, (run) => {
      const marks = Array.from(run);
      return [...marks.slice(0, MAX_STACKED_MARKS), ...marks.slice(MAX_STACKED_MARKS).map(escapeCodePoint)].join("");
    });
}

/** For prose from the requester: hidden characters become visible escapes, and a typed "\n" stays distinct from a real one. */
export function revealText(text: string): string {
  return revealHiddenChars(text.replaceAll("\\", "\\\\"));
}

/** For arguments and paths: no two different values look the same, and none can pass for two arguments. */
export function quoteArgument(argument: string): string {
  const escaped = argument.replace(/[\\']/gu, "\\$&").replace(QUOTE_OR_BACKSLASH_LOOKALIKES, escapeCodePoint);
  return `'${revealHiddenChars(escaped)}'`;
}

const TICK_MS = 250;
const MS_PER_SECOND = 1_000;

export interface AskpassCountdownClock {
  /** Re-anchors on a new server time; the same server time again keeps the running countdown. */
  readonly sync: (serverTime: string) => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly secondsUntil: (expiresAt: string) => number;
}

/** Counts down in server time, so a device clock that is minutes off does not matter. */
export function createAskpassCountdownClock(initialServerTime: string): AskpassCountdownClock {
  let anchor = { serverTime: initialServerTime, receivedAtMs: Date.now() };
  let nowMs = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  const listeners = new Set<() => void>();
  const refresh = (): void => {
    nowMs = computeCalibratedServerNowMs(anchor.serverTime, anchor.receivedAtMs, Date.now());
  };
  const tick = (): void => {
    refresh();
    for (const listener of [...listeners]) listener();
  };
  return {
    sync: (serverTime) => {
      if (serverTime === anchor.serverTime) return;
      anchor = { serverTime, receivedAtMs: Date.now() };
      tick();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      refresh();
      timer ??= setInterval(tick, TICK_MS);
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0 || timer === null) return;
        clearInterval(timer);
        timer = null;
      };
    },
    secondsUntil: (expiresAt) => {
      if (timer === null) refresh();
      return Math.max(0, Math.ceil((Date.parse(expiresAt) - nowMs) / MS_PER_SECOND));
    },
  };
}

export type AskpassFailureReason =
  | "expired" | "rejected" | "cancelled" | "approved" | "unknown" | "invalid_password" | "network";
export type AskpassOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AskpassFailureReason };

export interface AskpassHandlers {
  readonly onApprove: (requestId: string, password: Uint8Array) => Promise<AskpassOutcome>;
  readonly onReject: (requestId: string) => Promise<AskpassOutcome>;
}

export type AskpassPhase =
  | { readonly kind: "open"; readonly failure: "invalid_password" | "network" | null }
  | { readonly kind: "submitting" }
  | { readonly kind: "done"; readonly decision: "approved" | "rejected" }
  | { readonly kind: "closed"; readonly reason: Exclude<AskpassFailureReason, "invalid_password" | "network"> };

/** performance.now() of the moment a card the user was about to type into vanished on its own; null when there is none. */
export type InterruptedAt = number | null;

const INTERRUPTION_GRACE_MS = 5_000;
const TEXT_ENTRY_SELECTOR = 'input, textarea, select, iframe, [contenteditable]:not([contenteditable="false"])';

/** A callback that rejects tells nothing about delivery, which is exactly what "network" means. */
async function settleOutcome(run: () => Promise<AskpassOutcome>): Promise<AskpassOutcome> {
  const [settled] = await Promise.allSettled([(async () => run())()]);
  return settled.status === "fulfilled" ? settled.value : { ok: false, reason: "network" };
}

/** settleOutcome never rejects, so anything landing here is a bug: let it surface as an uncaught error. */
function rethrowUncaught(error: unknown): void {
  queueMicrotask(() => { throw error; });
}

function phaseAfter(decision: "approved" | "rejected", outcome: AskpassOutcome): AskpassPhase {
  if (outcome.ok) return { kind: "done", decision };
  const { reason } = outcome;
  return reason === "invalid_password" || reason === "network"
    ? { kind: "open", failure: reason }
    : { kind: "closed", reason };
}

interface SubmissionTrace {
  /** The user approved or rejected this card and nothing since says otherwise. */
  decidedByUser: boolean;
  /** Bytes handed to onApprove that have not been wiped yet. */
  password: Uint8Array | null;
}

/**
 * Focuses the password box on wide screens unless someone is typing elsewhere, and wipes everything when the card goes away.
 * If the previous card vanished without the user deciding it (expired, cancelled), the next one leaves focus alone for a few
 * seconds, and so does the one after it if that card vanishes too: keystrokes meant for the old card, plus Enter, would otherwise approve a command nobody has read.
 */
function usePasswordBoxLifecycle(
  inputRef: RefObject<HTMLInputElement | null>,
  traceRef: RefObject<SubmissionTrace>,
  interruptedAtRef: RefObject<InterruptedAt>,
): void {
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (input === null) return;
    const trace = traceRef.current;
    let hadFocus = false;
    const noteFocus = (): void => { hadFocus = true; };
    input.addEventListener("focus", noteFocus);
    const interruptedAt = interruptedAtRef.current;
    const justInterrupted = interruptedAt !== null && performance.now() - interruptedAt < INTERRUPTION_GRACE_MS;
    const typingElsewhere = document.activeElement?.matches(TEXT_ENTRY_SELECTOR) ?? false;
    if (!justInterrupted && !typingElsewhere && readIsWideViewport()) input.focus();
    return () => {
      input.removeEventListener("focus", noteFocus);
      if (trace.decidedByUser) interruptedAtRef.current = null;
      else if (hadFocus || justInterrupted || document.activeElement === input) interruptedAtRef.current = performance.now();
      input.value = "";
      trace.password?.fill(0);
    };
  }, [inputRef, traceRef, interruptedAtRef]);
}

interface AskpassSubmission {
  readonly phase: AskpassPhase;
  readonly hasPassword: boolean;
  readonly noteInput: () => void;
  readonly approve: () => void;
  readonly reject: () => void;
}

/** The password only ever lives in the input element and in the byte array handed to onApprove. */
export function useAskpassSubmission(
  requestId: string,
  handlers: AskpassHandlers,
  inputRef: RefObject<HTMLInputElement | null>,
  interruptedAtRef: RefObject<InterruptedAt>,
  expired: boolean,
): AskpassSubmission {
  const lockedRef = useRef(false);
  const traceRef = useRef<SubmissionTrace>({ decidedByUser: false, password: null });
  const [phase, setPhase] = useState<AskpassPhase>({ kind: "open", failure: null });
  const [hasPassword, setHasPassword] = useState(false);
  usePasswordBoxLifecycle(inputRef, traceRef, interruptedAtRef);
  if (expired && hasPassword) setHasPassword(false);
  useLayoutEffect(() => {
    if (expired && inputRef.current !== null) inputRef.current.value = "";
  }, [expired, inputRef]);

  const submit = async (decision: "approved" | "rejected", run: () => Promise<AskpassOutcome>): Promise<void> => {
    lockedRef.current = true;
    traceRef.current.decidedByUser = true;
    if (inputRef.current !== null) inputRef.current.value = "";
    setHasPassword(false);
    setPhase({ kind: "submitting" });
    const next = phaseAfter(decision, await settleOutcome(run));
    lockedRef.current = next.kind !== "open";
    traceRef.current.decidedByUser = next.kind === "done";
    setPhase(next);
  };

  const approve = (): void => {
    const input = inputRef.current;
    if (lockedRef.current || input === null || input.value === "") return;
    const password = new TextEncoder().encode(input.value);
    traceRef.current.password = password;
    submit("approved", async () => {
      try {
        return await handlers.onApprove(requestId, password);
      } finally {
        password.fill(0);
      }
    }).catch(rethrowUncaught);
  };
  const reject = (): void => {
    if (lockedRef.current) return;
    submit("rejected", () => handlers.onReject(requestId)).catch(rethrowUncaught);
  };
  const noteInput = (): void => { setHasPassword((inputRef.current?.value ?? "") !== ""); };
  return { phase, hasPassword, noteInput, approve, reject };
}
