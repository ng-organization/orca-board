// Records SessionEnd hook reasons so patrol can separate owner-initiated exits from crashes.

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
      byTerminal.set(normalizeTerminalKey(terminalId), reason);
    },
    get(terminalId) {
      return byTerminal.get(normalizeTerminalKey(terminalId)) ?? null;
    },
    clear(terminalId) {
      byTerminal.delete(normalizeTerminalKey(terminalId));
    },
  };
}
