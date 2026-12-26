export type WatchdogSessionEndReason =
  | "prompt_input_exit"
  | "logout"
  | "clear"
  | "resume"
  | "other";

interface WatchdogSessionEndEntry {
  readonly terminalKey: string;
  readonly reason: WatchdogSessionEndReason;
  readonly recordedAtMs: number;
}

export interface WatchdogSessionEndPersistence {
  listAll(): readonly WatchdogSessionEndEntry[];
  upsert(entry: WatchdogSessionEndEntry): void;
  remove(terminalKey: string): void;
}

export interface WatchdogSessionEndStore {
  record(terminalId: string, reason: WatchdogSessionEndReason, recordedAtMs?: number): void;
  get(terminalId: string): WatchdogSessionEndReason | null;
  clear(terminalId: string): void;
  observeStatus(terminalId: string, statusState: string | null, statusMs: number | null): void;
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

interface StoredState {
  readonly reason: WatchdogSessionEndReason;
  readonly recordedAtMs: number | null;
  sawNonWorking: boolean;
}

export function createWatchdogSessionEndStore(
  persistence?: WatchdogSessionEndPersistence,
): WatchdogSessionEndStore {
  const byTerminal = new Map<string, StoredState>();
  if (persistence !== undefined) {
    for (const item of persistence.listAll()) {
      byTerminal.set(item.terminalKey, {
        reason: item.reason,
        recordedAtMs: item.recordedAtMs,
        sawNonWorking: false,
      });
    }
  }
  const evictOverflow = (): void => {
    while (byTerminal.size > MAX_SESSION_END_ENTRIES) {
      const first = byTerminal.keys().next().value;
      if (first === undefined) break;
      byTerminal.delete(first);
      persistence?.remove(first);
    }
  };
  return {
    record(terminalId, reason, recordedAtMs) {
      const key = normalizeTerminalKey(terminalId);
      const entryRecordedAtMs = recordedAtMs ?? null;
      byTerminal.delete(key);
      byTerminal.set(key, {
        reason,
        recordedAtMs: entryRecordedAtMs,
        sawNonWorking: false,
      });
      persistence?.upsert({
        terminalKey: key,
        reason,
        recordedAtMs: entryRecordedAtMs ?? Date.now(),
      });
      evictOverflow();
    },
    get(terminalId) {
      return byTerminal.get(normalizeTerminalKey(terminalId))?.reason ?? null;
    },
    clear(terminalId) {
      const key = normalizeTerminalKey(terminalId);
      if (byTerminal.delete(key)) {
        persistence?.remove(key);
      }
    },
    observeStatus(terminalId, statusState, statusMs) {
      const key = normalizeTerminalKey(terminalId);
      const entry = byTerminal.get(key);
      if (entry === undefined) return;
      if (statusState !== "working") {
        entry.sawNonWorking = true;
        return;
      }
      const restartedAfterRecord =
        entry.sawNonWorking ||
        (entry.recordedAtMs !== null && statusMs !== null && statusMs > entry.recordedAtMs);
      if (restartedAfterRecord) {
        byTerminal.delete(key);
        persistence?.remove(key);
      }
    },
  };
}
