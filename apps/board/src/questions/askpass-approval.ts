import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { readIsWideViewport } from "../agents/sidebar/board-viewport.ts";
import { computeCalibratedServerNowMs } from "../pairing/devices/device-time.ts";

export type AskpassProgram = "sudo" | "ssh-add" | "ssh-keygen";

// Everything that is invisible, reorders text or only looks like a plain space:
// controls, format/bidi characters, unassigned code points, line separators, blank fillers and non-ASCII spaces.
const DECEPTIVE_CHARS = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;

function escapeDeceptiveChar(char: string): string {
  switch (char) {
    case " ": return char;
    case "\n": return "\\n";
    case "\r": return "\\r";
    case "\t": return "\\t";
    default: return `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`;
  }
}

/** Shows every invisible or direction-changing character as a visible escape. */
export function revealHiddenChars(text: string): string {
  return text.replace(DECEPTIVE_CHARS, escapeDeceptiveChar);
}

/** Backslashes and quotes are escaped too, so two different arguments never look the same. */
function quoteArgument(argument: string): string {
  return `'${revealHiddenChars(argument.replace(/[\\']/gu, "\\$&"))}'`;
}

/** For sudo, argv leaves the program out; for ssh-add and ssh-keygen, argv already starts with it. */
export function formatAskpassCommand(program: AskpassProgram, argv: readonly string[]): string {
  const quoted = argv.map(quoteArgument);
  return (program === "sudo" ? [program, ...quoted] : quoted).join(" ");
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

/** Set when a card vanished mid-typing; the next card to mount claims it and leaves focus alone for its lifetime. */
export type TypingInterruption = "unclaimed" | { readonly heldBy: string } | null;

const TEXT_ENTRY_SELECTOR = 'input, textarea, select, iframe, [contenteditable]:not([contenteditable="false"])';

/** A callback that rejects tells nothing about delivery, which is exactly what "network" means. */
async function settleOutcome(run: () => Promise<AskpassOutcome>): Promise<AskpassOutcome> {
  const [settled] = await Promise.allSettled([(async () => run())()]);
  return settled.status === "fulfilled" ? settled.value : { ok: false, reason: "network" };
}

function phaseAfter(decision: "approved" | "rejected", outcome: AskpassOutcome): AskpassPhase {
  if (outcome.ok) return { kind: "done", decision };
  const { reason } = outcome;
  return reason === "invalid_password" || reason === "network"
    ? { kind: "open", failure: reason }
    : { kind: "closed", reason };
}

/**
 * Focuses the password box on wide screens unless someone is typing elsewhere, and wipes it when the card goes away.
 * If the previous card vanished while its password was being typed, the next card does not take focus:
 * the remaining keystrokes and Enter would otherwise approve a command nobody has read.
 */
function usePasswordBoxLifecycle(
  requestId: string,
  inputRef: RefObject<HTMLInputElement | null>,
  interruptionRef: RefObject<TypingInterruption>,
): void {
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (input === null) return;
    if (interruptionRef.current === "unclaimed") interruptionRef.current = { heldBy: requestId };
    const typingInterrupted = interruptionRef.current?.heldBy === requestId;
    const typingElsewhere = document.activeElement?.matches(TEXT_ENTRY_SELECTOR) ?? false;
    if (!typingInterrupted && !typingElsewhere && readIsWideViewport()) input.focus();
    return () => {
      if (input.value !== "" || (document.activeElement === input && !input.disabled)) interruptionRef.current = "unclaimed";
      input.value = "";
    };
  }, [requestId, inputRef, interruptionRef]);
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
  interruptionRef: RefObject<TypingInterruption>,
): AskpassSubmission {
  const lockedRef = useRef(false);
  const [phase, setPhase] = useState<AskpassPhase>({ kind: "open", failure: null });
  const [hasPassword, setHasPassword] = useState(false);
  usePasswordBoxLifecycle(requestId, inputRef, interruptionRef);

  const submit = async (decision: "approved" | "rejected", run: () => Promise<AskpassOutcome>): Promise<void> => {
    lockedRef.current = true;
    if (inputRef.current !== null) inputRef.current.value = "";
    setHasPassword(false);
    setPhase({ kind: "submitting" });
    const next = phaseAfter(decision, await settleOutcome(run));
    lockedRef.current = next.kind !== "open";
    setPhase(next);
  };

  const approve = (): void => {
    const input = inputRef.current;
    if (lockedRef.current || input === null || input.value === "") return;
    const password = new TextEncoder().encode(input.value);
    submit("approved", async () => {
      try {
        return await handlers.onApprove(requestId, password);
      } finally {
        password.fill(0);
      }
    }).catch(reportError);
  };
  const reject = (): void => {
    if (lockedRef.current) return;
    submit("rejected", () => handlers.onReject(requestId)).catch(reportError);
  };
  const noteInput = (): void => { setHasPassword((inputRef.current?.value ?? "") !== ""); };
  return { phase, hasPassword, noteInput, approve, reject };
}
