// #771 acceptance data (#738 quota page 5/5).
// 1) Quota command stdout for the real server: Claude Code in the public standard format, agy in agy-swap format
//    (gemini-* / 3p-* buckets). Every account also carries private fields (email, alias, org name) that must never
//    reach the page. Short names come from the test (Chinese text is kept out of this fixture on purpose).
// 2) Route payloads (ListQuotaOutput) for the browser-intercepted refresh / cooldown / stale / foreground scenarios.
// All times are relative to QUOTA_BASE_MS (now, rounded down to a whole minute) so "HH:MM" on the page is exact.
import { ListQuotaOutputSchema, type ListQuotaOutput, type QuotaAccount, type QuotaProviderGroup, type QuotaWindow } from "@orca-board/contract";
import { LEAK } from "./quota-tool-output-test-fixture.ts";

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

const QUOTA_BASE_MS = Math.floor(Date.now() / MIN_MS) * MIN_MS;
export const QUOTA_TIME_ZONE = "Asia/Shanghai";
/** Claude #2 five-hour window is used up and resets 75 minutes from the base time. */
export const FULL_RESET_OFFSET_MS = 75 * MIN_MS;
/** Claude #5 is rate-limited; the last good reading is two hours old. */
export const LAST_KNOWN_OFFSET_MS = -2 * HOUR_MS;

function isoAt(offsetMs: number, baseMs: number = QUOTA_BASE_MS): string {
  return new Date(baseMs + offsetMs).toISOString();
}

interface ZonedDateTimeParts {
  readonly year: string;
  readonly month: string;
  readonly day: string;
  readonly hour: string;
  readonly minute: string;
}

function zonedDateTimeParts(ms: number): ZonedDateTimeParts {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: QUOTA_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((item) => item.type === type)?.value ?? "";
  return { year: part("year"), month: part("month"), day: part("day"), hour: part("hour"), minute: part("minute") };
}

/**
 * Regex source for the "H:MM" / "HH:MM" wall clock of base + offset in QUOTA_TIME_ZONE.
 * When the target falls on a different calendar day than QUOTA_BASE_MS, allow the target's optional MM/DD prefix
 * because whitespace stripping turns "12/20 00:15" into "12/2000:15", while a midnight load/render race may still
 * omit the date. Keep (?<!\d) before the whole date+time so wrong hours or dates never match.
 */
export function localClockPattern(offsetMs: number): string {
  const base = zonedDateTimeParts(QUOTA_BASE_MS);
  const target = zonedDateTimeParts(QUOTA_BASE_MS + offsetMs);
  const clock = target.hour.startsWith("0") ? `0?${target.hour.slice(1)}:${target.minute}` : `${target.hour}:${target.minute}`;
  const isSameDay = target.year === base.year && target.month === base.month && target.day === base.day;
  return isSameDay ? `(?<!\\d)${clock}` : `(?<!\\d)(?:${target.month}/${target.day})?${clock}`;
}

export interface PlantedPrivacy {
  /** A person-name alias in the tool's own fields (the test passes a Chinese one). */
  readonly personAlias: string;
}

function planted(privacy: PlantedPrivacy): Record<string, unknown> {
  return {
    email: LEAK.email, alias: LEAK.alias, displayName: privacy.personAlias,
    organizationName: LEAK.organizationName, organizationUuid: LEAK.organizationUuid,
  };
}

function measuredRaw(usedPct: number, offsetMs: number | null): Record<string, unknown> {
  return { status: "measured", usedPct, resetsAt: offsetMs === null ? null : isoAt(offsetMs) };
}

function downRaw(privacy: PlantedPrivacy, accountId: string, planLabel: string, reason: string): Record<string, unknown> {
  const window = { status: "unavailable", reason };
  return { ...planted(privacy), accountId, planLabel, status: "unavailable", unavailableReason: reason, fiveHour: window, sevenDay: window };
}

/**
 * Claude Code (standard format): #1 34/28 normal; #2 100 (full, resets at FULL_RESET_OFFSET_MS) / 80 (boundary amber);
 * #3 Ultra, unlimited five-hour / 12; #4 Free (free_plan); #5 rate_limited with lastKnownAt; #6 login_expired.
 */
export function claudeStandardStdout(privacy: PlantedPrivacy): string {
  const accounts = [
    { ...planted(privacy), accountId: "1", active: true, planLabel: "Pro", fiveHour: measuredRaw(34, 2 * HOUR_MS), sevenDay: measuredRaw(28, 3 * DAY_MS) },
    { ...planted(privacy), accountId: "2", planLabel: "Pro", fiveHour: measuredRaw(100, FULL_RESET_OFFSET_MS), sevenDay: measuredRaw(80, 4 * DAY_MS) },
    { ...planted(privacy), accountId: "3", planLabel: "Ultra", fiveHour: { status: "unlimited" }, sevenDay: measuredRaw(12, 5 * DAY_MS) },
    downRaw(privacy, "4", "Free", "free_plan"),
    { ...downRaw(privacy, "5", "Pro", "rate_limited"), lastKnownAt: isoAt(LAST_KNOWN_OFFSET_MS), retryAt: isoAt(15 * MIN_MS) },
    downRaw(privacy, "6", "Max", "login_expired"),
  ];
  return JSON.stringify({ orcaQuotaSchemaVersion: 1, accounts }, null, 2);
}

/** agy (agy-swap format): #1 no gemini-5h ("—"), weekly 98 (amber), third-party 15 / 42; #2 0 / 18 without third-party. */
export function agySwapStdout(privacy: PlantedPrivacy): string {
  const bucket = (usedPct: number, offsetMs: number | null): Record<string, unknown> => ({
    usedPct, resetsAt: offsetMs === null ? null : isoAt(offsetMs),
  });
  const accounts = [
    {
      ...planted(privacy), number: 1, active: true, usageStatus: "ok", usageAgeSeconds: 120,
      usage: { "gemini-weekly": bucket(98, 2 * DAY_MS), "3p-5h": bucket(15, 3 * HOUR_MS), "3p-weekly": bucket(42, 6 * DAY_MS) },
    },
    {
      ...planted(privacy), number: 2, active: false, usageStatus: "ok", usageAgeSeconds: 120,
      usage: { "gemini-5h": bucket(0, null), "gemini-weekly": bucket(18, 5 * DAY_MS) },
    },
  ];
  return JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, backend: "file", accounts }, null, 2);
}

// ───────── Route payloads (browser-intercepted GET /quota) ─────────
export interface RoutePayloadOptions {
  readonly nowMs: number;
  readonly nextManualRefreshAt: string | null;
  /** Short names by Claude account number (the test passes Chinese ones). */
  readonly claudeShortNames: Readonly<Record<number, string>>;
  /** Claude refresh failed: keep the old accounts, mark the group stale (rate_limited, data 8 minutes old). */
  readonly staleClaude?: boolean;
}

function measuredWindow(usedPct: number, resetsAt: string): QuotaWindow {
  return { status: "measured", usedPct, resetsAt };
}

function routeAccount(options: RoutePayloadOptions, slot: number, pcts: readonly [number, number], shortName: string | null): QuotaAccount {
  return {
    accountId: String(slot), slotNumber: slot, shortName, active: slot === 1, disabled: false, planLabel: "Pro",
    fiveHour: measuredWindow(pcts[0], isoAt(2 * HOUR_MS, options.nowMs)),
    sevenDay: measuredWindow(pcts[1], isoAt(3 * DAY_MS, options.nowMs)),
    extraPools: [], status: "ok", unavailableReason: null,
    dataUpdatedAt: isoAt(-2 * MIN_MS, options.nowMs), lastKnownAt: null, retryAt: null,
  };
}

function claudeRouteGroup(options: RoutePayloadOptions): QuotaProviderGroup {
  const accounts = [1, 2, 3, 4, 5, 6, 7, 8].map((slot) =>
    routeAccount(options, slot, [20 + slot * 4, 10 + slot * 3], options.claudeShortNames[slot] ?? null));
  const staleAt = isoAt(-8 * MIN_MS, options.nowMs);
  return options.staleClaude === true
    ? { provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: staleAt, lastKnownAt: staleAt, stale: true, refreshErrorReason: "rate_limited", accounts }
    : { provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: isoAt(-2 * MIN_MS, options.nowMs), accounts };
}

/** Claude #1..#8 (24/13, 28/16, … all below 80), agy #1 45/60 and #2 5/18 fresh, Codex not configured. */
export function routeQuotaPayload(options: RoutePayloadOptions): ListQuotaOutput {
  const agy: QuotaProviderGroup = {
    provider: "agy", status: "ok", unavailableReason: null, dataUpdatedAt: isoAt(-MIN_MS, options.nowMs),
    accounts: [routeAccount(options, 1, [45, 60], null), routeAccount(options, 2, [5, 18], null)],
  };
  const codex: QuotaProviderGroup = { provider: "codex", status: "unavailable", unavailableReason: "not_configured", dataUpdatedAt: null, accounts: [] };
  return ListQuotaOutputSchema.parse({
    providers: [claudeRouteGroup(options), agy, codex],
    fetchedAt: isoAt(0, options.nowMs),
    cacheTtlSeconds: 180,
    nextManualRefreshAt: options.nextManualRefreshAt,
  });
}
