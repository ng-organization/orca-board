export const SEG5_PHASES = [
  "startServer",
  "startProxy",
  "openContext",
  "seedQuestions",
  "newPage",
  "pair",
  "openConversation",
  "seg1_doubleClickAndXss",
  "seg2_withdrawnQuestion",
  "seg3_mobileAskUserReadOnly",
  "seg4_reconnectSyncPrivacy",
  "cleanup",
] as const;

export interface PhaseTimer {
  run<T>(phase: string, fn: () => Promise<T>): Promise<T>;
  complete(): void;
  reportIfIncomplete(reason?: string): boolean;
}

export interface PhaseTimerOptions {
  readonly label?: string;
  readonly expectedPhases?: readonly string[];
  readonly now?: () => number;
  readonly write?: (text: string) => void;
}

type PhaseStatus = "done" | "error";

interface PhaseRecord {
  readonly name: string;
  readonly elapsedMs: number;
  readonly status: PhaseStatus;
}

interface ActivePhase {
  readonly name: string;
  readonly startedAt: number;
}

function buildReportLines(params: {
  readonly label: string;
  readonly reason: string | undefined;
  readonly totalMs: number;
  readonly nowMs: number;
  readonly records: readonly PhaseRecord[];
  readonly active: ActivePhase | null;
  readonly expectedPhases: readonly string[];
}): readonly string[] {
  const { label, reason, totalMs, nowMs, records, active, expectedPhases } = params;
  const reasonPart = reason !== undefined && reason.length > 0 ? ` (${reason})` : "";
  const activePart = active !== null ? ` [active: ${active.name}]` : "";
  const lines: string[] = [`[${label}] incomplete after ${String(totalMs)}ms${reasonPart}${activePart}`];
  const seen = new Set<string>();
  for (const record of records) {
    seen.add(record.name);
    lines.push(`  - ${record.name}: ${String(record.elapsedMs)}ms (${record.status})`);
  }
  if (active !== null) {
    seen.add(active.name);
    lines.push(`  - ${active.name}: ${String(Math.round(nowMs - active.startedAt))}ms (in_progress)`);
  }
  for (const expected of expectedPhases) {
    if (!seen.has(expected)) lines.push(`  - ${expected}: pending`);
  }
  return lines;
}

export function createPhaseTimer(options?: PhaseTimerOptions): PhaseTimer {
  const label = options?.label ?? "board-seg5-timing";
  const expectedPhases = options?.expectedPhases ?? [];
  const now = options?.now ?? (() => performance.now());
  const write = options?.write ?? ((text: string): void => { process.stderr.write(text); });
  const startedAt = now();
  const records: PhaseRecord[] = [];
  let active: ActivePhase | null = null;
  let completed = false;
  let reported = false;

  return {
    async run<T>(phase: string, fn: () => Promise<T>): Promise<T> {
      const phaseStart = now();
      active = { name: phase, startedAt: phaseStart };
      let ok = false;
      try {
        const result = await fn();
        ok = true;
        return result;
      } finally {
        const elapsedMs = Math.round(now() - phaseStart);
        records.push({ name: phase, elapsedMs, status: ok ? "done" : "error" });
        active = null;
      }
    },
    complete(): void {
      completed = true;
    },
    reportIfIncomplete(reason?: string): boolean {
      if (completed || reported) return false;
      reported = true;
      const nowMs = now();
      const lines = buildReportLines({
        label, reason, totalMs: Math.round(nowMs - startedAt),
        nowMs, records, active, expectedPhases,
      });
      write(`${lines.join("\n")}\n`);
      return true;
    },
  };
}
