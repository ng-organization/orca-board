export type WatchdogSessionEndReason =
  | "prompt_input_exit"
  | "logout"
  | "clear"
  | "resume"
  | "other";

export interface WatchdogSessionEndStore {
  record(terminalId: string, reason: WatchdogSessionEndReason): void;
  get(terminalId: string): WatchdogSessionEndReason | null;
  clear(terminalId: string): void;
}

const MAX_SESSION_END_ENTRIES = 2_000;

const SUPPRESSED_REASONS: ReadonlySet<WatchdogSessionEndReason> = new Set([
  "prompt_input_exit",
  "logout",
  "clear",
  "resume",
]);

function normalizeTerminalKey(terminalId: string): string {
  return terminalId.replace(/^m1:/u, "");
}

export function isSuppressedSessionEndReason(reason: WatchdogSessionEndReason | null): boolean {
  return reason !== null && SUPPRESSED_REASONS.has(reason);
}

export function createWatchdogSessionEndStore(): WatchdogSessionEndStore {
  const byTerminal = new Map<string, WatchdogSessionEndReason>();
  return {
    record(terminalId, reason) {
      const key = normalizeTerminalKey(terminalId);
      byTerminal.delete(key);
      byTerminal.set(key, reason);
      while (byTerminal.size > MAX_SESSION_END_ENTRIES) {
        const first = byTerminal.keys().next().value;
        if (first === undefined) break;
        byTerminal.delete(first);
      }
    },
    get(terminalId) {
      return byTerminal.get(normalizeTerminalKey(terminalId)) ?? null;
    },
    clear(terminalId) {
      byTerminal.delete(normalizeTerminalKey(terminalId));
    },
  };
}
