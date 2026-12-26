type NotificationAudience = "supervisor" | "owner";
export type NotificationCategory = "stalled" | "specific";

interface NotificationEventQuery {
  readonly terminalId: string;
  readonly statusMs: number | null;
  readonly audience: NotificationAudience;
  readonly category: NotificationCategory;
  readonly statusState?: string | null;
  readonly currentLastOutputMs?: number | null;
}

interface NotificationRecordInput {
  readonly terminalId: string;
  readonly statusMs: number | null;
  readonly audience: NotificationAudience;
  readonly category: NotificationCategory;
  readonly statusState?: string | null;
  readonly reasonKind: string;
  readonly reportedAtMs: number;
  readonly lastOutputMsAtReport: number | null;
}

export interface WatchdogNotificationLedger {
  hasReported(query: NotificationEventQuery): boolean;
  markReported(entry: NotificationRecordInput): void;
  observeWorking(terminalId: string, workingStatusMs: number | null): void;
}

interface StoredRecord {
  category: NotificationCategory;
  reasonKind: string;
  reportedAtMs: number;
  lastOutputMsAtReport: number | null;
}

interface ActiveQuotaState {
  readonly statusMs: number | null;
  readonly reportedAtMs: number;
  readonly lastOutputMsAtReport: number | null;
}

const MAX_LEDGER_ENTRIES = 5_000;
const AUDIENCES: readonly NotificationAudience[] = ["supervisor", "owner"];
const QUOTA_SUPPRESSED_STATES: ReadonlySet<string> = new Set(["error", "waiting", "blocked"]);

export function isHelperWaitingHandledByPatrol(waitingKind: string | null | undefined): boolean {
  return waitingKind !== "login";
}

function isVolatileState(statusState: string | null | undefined): boolean {
  return statusState === "working" || statusState === null || statusState === undefined;
}

function hasNewerOutput(currentLastOutputMs: number | null | undefined, recordedLastOutputMs: number | null): boolean {
  return (
    currentLastOutputMs !== null &&
    currentLastOutputMs !== undefined &&
    recordedLastOutputMs !== null &&
    currentLastOutputMs > recordedLastOutputMs
  );
}

function resolveKeyMs(statusMs: number | null, lastOutputMs: number | null | undefined): string {
  const effective = statusMs ?? lastOutputMs ?? null;
  return effective === null ? "none" : String(effective);
}

function buildRecordKey(terminalId: string, audience: NotificationAudience, keyMs: string): string {
  return `${terminalId}|${audience}|${keyMs}`;
}

function buildQuotaKey(terminalId: string, audience: NotificationAudience): string {
  return `${terminalId}|${audience}`;
}

function trimMap<V>(map: Map<string, V>, limit = MAX_LEDGER_ENTRIES): void {
  while (map.size > limit) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

export function createWatchdogNotificationLedger(): WatchdogNotificationLedger {
  const records = new Map<string, StoredRecord>();
  const activeQuotaByTerminal = new Map<string, ActiveQuotaState>();

  const matchesActiveQuota = (query: NotificationEventQuery): boolean => {
    if (query.statusState === null || query.statusState === undefined || !QUOTA_SUPPRESSED_STATES.has(query.statusState)) {
      return false;
    }
    const quota = activeQuotaByTerminal.get(buildQuotaKey(query.terminalId, query.audience));
    return quota !== undefined;
  };

  return {
    hasReported(query) {
      if (matchesActiveQuota(query)) return true;
      const keyMs = resolveKeyMs(query.statusMs, query.currentLastOutputMs);
      const entry = records.get(buildRecordKey(query.terminalId, query.audience, keyMs));
      if (entry === undefined) return false;
      if (entry.category === "specific") {
        if (isVolatileState(query.statusState) && hasNewerOutput(query.currentLastOutputMs, entry.lastOutputMsAtReport)) {
          return false;
        }
        return true;
      }
      if (query.category === "specific") return false;
      return !hasNewerOutput(query.currentLastOutputMs, entry.lastOutputMsAtReport);
    },

    markReported(entry) {
      if (entry.statusMs === null && entry.lastOutputMsAtReport === null) return;
      const keyMs = resolveKeyMs(entry.statusMs, entry.lastOutputMsAtReport);
      const key = buildRecordKey(entry.terminalId, entry.audience, keyMs);
      const existing = records.get(key);
      if (existing !== undefined && existing.category === "specific" && entry.category === "stalled") {
        return;
      }
      records.delete(key);
      records.set(key, {
        category: entry.category,
        reasonKind: entry.reasonKind,
        reportedAtMs: entry.reportedAtMs,
        lastOutputMsAtReport: entry.lastOutputMsAtReport,
      });
      trimMap(records);
      if (entry.category === "specific" && entry.reasonKind === "quota_prompt") {
        const quotaKey = buildQuotaKey(entry.terminalId, entry.audience);
        activeQuotaByTerminal.delete(quotaKey);
        activeQuotaByTerminal.set(quotaKey, {
          statusMs: entry.statusMs ?? entry.lastOutputMsAtReport,
          reportedAtMs: entry.reportedAtMs,
          lastOutputMsAtReport: entry.lastOutputMsAtReport,
        });
        trimMap(activeQuotaByTerminal);
      }
    },

    observeWorking(terminalId, workingStatusMs) {
      if (workingStatusMs === null) return;
      for (const audience of AUDIENCES) {
        const quotaKey = buildQuotaKey(terminalId, audience);
        const quota = activeQuotaByTerminal.get(quotaKey);
        if (quota === undefined) continue;
        if (quota.statusMs === null || workingStatusMs > quota.statusMs) {
          activeQuotaByTerminal.delete(quotaKey);
        }
      }
    },
  };
}
