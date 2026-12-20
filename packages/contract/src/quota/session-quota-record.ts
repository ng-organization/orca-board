import {
  hasUnscrubbedHomePath,
  isSafeOpaqueIdentifier,
} from "../shared/opaque-id-and-home-path.ts";
import { containsEmailLikeText } from "./quota-email-scrub.ts";

export const SESSION_SELF_REPORTED_QUOTA_SCHEMA_VERSION = 1;
export const SESSION_QUOTA_PID_INDEX_SCHEMA_VERSION = 1;

const MIN_RESET_EPOCH_SECONDS = 1_577_836_800; // 2020-01-01T00:00:00Z
const MAX_RESET_EPOCH_SECONDS = 4_102_444_800; // 2100-01-01T00:00:00Z

const ISO_OFFSET_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/u;
const PATH_PREFIX_BOUNDARY_RE = /^[\\/\s"'`<>)}\],;:]$/u;

const RECORD_ALLOWED_KEYS = new Set([
  "schemaVersion",
  "sessionId",
  "receivedAt",
  "fiveHour",
  "sevenDay",
]);
const PID_INDEX_ALLOWED_KEYS = new Set([
  "schemaVersion",
  "pid",
  "sessionId",
  "updatedAt",
  "procStartTicks",
]);
const MEASURED_WINDOW_ALLOWED_KEYS = new Set(["status", "usedPct", "resetsAt"]);

export interface SessionQuotaMeasuredWindow {
  readonly status: "measured";
  readonly usedPct: number;
  readonly resetsAt: string | null;
}

export interface SessionQuotaNotReportedWindow {
  readonly status: "not_reported";
}

export type SessionSelfReportedQuotaWindow =
  | SessionQuotaMeasuredWindow
  | SessionQuotaNotReportedWindow;

export interface SessionSelfReportedQuotaRecord {
  readonly schemaVersion: typeof SESSION_SELF_REPORTED_QUOTA_SCHEMA_VERSION;
  readonly sessionId: string;
  readonly receivedAt: string;
  readonly fiveHour: SessionSelfReportedQuotaWindow;
  readonly sevenDay: SessionSelfReportedQuotaWindow;
}

export interface SessionQuotaPidIndexRecord {
  readonly schemaVersion: typeof SESSION_QUOTA_PID_INDEX_SCHEMA_VERSION;
  readonly pid: number;
  readonly sessionId: string;
  readonly updatedAt: string;
  readonly procStartTicks: number | null;
}

export type QuotaLeakViolationKind = "email" | "home_path" | "custom_home_prefix";

export interface QuotaLeakViolation {
  readonly kind: QuotaLeakViolationKind;
  readonly message: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, expected: ReadonlySet<string>): boolean {
  const keys = Object.keys(record);
  return keys.length === expected.size && keys.every((key) => expected.has(key));
}

function daysInUtcMonth(year: number, month: number): number {
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function isValidIsoTimestampWithOffset(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_OFFSET_DATETIME_PATTERN.exec(value);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const [hour, minute, second] = [Number(match[4]), Number(match[5]), Number(match[6])];
  const offsetHour = match[7] !== undefined ? Number(match[7]) : 0;
  const offsetMin = match[8] !== undefined ? Number(match[8]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > daysInUtcMonth(year, month)) return false;
  if (hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMin > 59) return false;
  return Number.isFinite(Date.parse(value));
}

export function isValidSessionQuotaId(value: unknown): value is string {
  return isSafeOpaqueIdentifier(value);
}

function normalizeStatusLineResetSeconds(rawResetsAt: unknown): string | null {
  if (typeof rawResetsAt !== "number" || !Number.isFinite(rawResetsAt)) return null;
  if (rawResetsAt < MIN_RESET_EPOCH_SECONDS || rawResetsAt > MAX_RESET_EPOCH_SECONDS) {
    return null;
  }
  return new Date(rawResetsAt * 1_000).toISOString();
}

function parseStatusLineRateWindow(rawWindow: unknown): SessionSelfReportedQuotaWindow {
  if (!isPlainRecord(rawWindow)) return { status: "not_reported" };
  const rawPct = rawWindow["used_percentage"];
  if (typeof rawPct !== "number" || !Number.isFinite(rawPct) || rawPct < 0) {
    return { status: "not_reported" };
  }
  return {
    status: "measured",
    usedPct: Math.min(100, rawPct),
    resetsAt: normalizeStatusLineResetSeconds(rawWindow["resets_at"]),
  };
}

export function parseSessionQuotaFromStatusLinePayload(
  raw: unknown,
  receivedAt?: string,
): SessionSelfReportedQuotaRecord | null {
  const effectiveReceivedAt = receivedAt ?? new Date().toISOString();
  if (!isValidIsoTimestampWithOffset(effectiveReceivedAt) || !isPlainRecord(raw)) return null;
  const sessionId = raw["session_id"];
  const rateLimits = raw["rate_limits"];
  if (!isValidSessionQuotaId(sessionId) || !isPlainRecord(rateLimits)) return null;
  const fiveHour = parseStatusLineRateWindow(rateLimits["five_hour"]);
  const sevenDay = parseStatusLineRateWindow(rateLimits["seven_day"]);
  if (fiveHour.status === "not_reported" && sevenDay.status === "not_reported") return null;
  return {
    schemaVersion: SESSION_SELF_REPORTED_QUOTA_SCHEMA_VERSION,
    sessionId,
    receivedAt: effectiveReceivedAt,
    fiveHour,
    sevenDay,
  };
}

function validateSessionQuotaWindow(value: unknown): SessionSelfReportedQuotaWindow | null {
  if (!isPlainRecord(value)) return null;
  const status = value["status"];
  if (status === "not_reported") {
    return Object.keys(value).length === 1 ? { status: "not_reported" } : null;
  }
  if (status !== "measured" || !hasExactKeys(value, MEASURED_WINDOW_ALLOWED_KEYS)) return null;
  const usedPct = value["usedPct"];
  const resetsAt = value["resetsAt"];
  if (typeof usedPct !== "number" || !Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) {
    return null;
  }
  if (resetsAt !== null && !isValidIsoTimestampWithOffset(resetsAt)) return null;
  return { status: "measured", usedPct, resetsAt };
}

export function validateSessionQuotaRecord(value: unknown): SessionSelfReportedQuotaRecord | null {
  if (!isPlainRecord(value) || !hasExactKeys(value, RECORD_ALLOWED_KEYS)) return null;
  const sessionId = value["sessionId"];
  const receivedAt = value["receivedAt"];
  if (
    value["schemaVersion"] !== SESSION_SELF_REPORTED_QUOTA_SCHEMA_VERSION ||
    !isValidSessionQuotaId(sessionId) ||
    !isValidIsoTimestampWithOffset(receivedAt)
  ) {
    return null;
  }
  const fiveHour = validateSessionQuotaWindow(value["fiveHour"]);
  const sevenDay = validateSessionQuotaWindow(value["sevenDay"]);
  if (fiveHour === null || sevenDay === null) return null;
  const record: SessionSelfReportedQuotaRecord = {
    schemaVersion: SESSION_SELF_REPORTED_QUOTA_SCHEMA_VERSION,
    sessionId,
    receivedAt,
    fiveHour,
    sevenDay,
  };
  return findQuotaLeakViolations(JSON.stringify(record)).length === 0 ? record : null;
}

export function validateSessionQuotaPidIndex(value: unknown): SessionQuotaPidIndexRecord | null {
  if (!isPlainRecord(value) || !hasExactKeys(value, PID_INDEX_ALLOWED_KEYS)) return null;
  const pid = value["pid"];
  const sessionId = value["sessionId"];
  const updatedAt = value["updatedAt"];
  const procStartTicks = value["procStartTicks"];
  const validTicks =
    procStartTicks === null ||
    (typeof procStartTicks === "number" && Number.isSafeInteger(procStartTicks) && procStartTicks >= 0);
  if (
    value["schemaVersion"] !== SESSION_QUOTA_PID_INDEX_SCHEMA_VERSION ||
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !isValidSessionQuotaId(sessionId) ||
    !isValidIsoTimestampWithOffset(updatedAt) ||
    !validTicks
  ) {
    return null;
  }
  return {
    schemaVersion: SESSION_QUOTA_PID_INDEX_SCHEMA_VERSION,
    pid,
    sessionId,
    updatedAt,
    procStartTicks,
  };
}

function areSingleWindowsEqual(left: unknown, right: unknown): boolean {
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  const status = left["status"];
  if (status !== right["status"]) return false;
  if (status === "not_reported" || status === "unlimited") return true;
  if (status === "unavailable") return left["reason"] === right["reason"];
  if (status !== "measured" || left["usedPct"] !== right["usedPct"]) return false;
  const [leftReset, rightReset] = [left["resetsAt"], right["resetsAt"]];
  if (leftReset === rightReset) return true;
  if (typeof leftReset !== "string" || typeof rightReset !== "string") return false;
  const [leftMs, rightMs] = [Date.parse(leftReset), Date.parse(rightReset)];
  return Number.isFinite(leftMs) && leftMs === rightMs;
}

export function areSessionQuotaWindowsEqual(
  left: Pick<SessionSelfReportedQuotaRecord, "fiveHour" | "sevenDay">,
  right: Pick<SessionSelfReportedQuotaRecord, "fiveHour" | "sevenDay">,
): boolean {
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  return (
    areSingleWindowsEqual(left["fiveHour"], right["fiveHour"]) &&
    areSingleWindowsEqual(left["sevenDay"], right["sevenDay"])
  );
}

function containsPrefixForm(text: string, prefixForm: string): boolean {
  let cursor = 0;
  while (cursor <= text.length - prefixForm.length) {
    const idx = text.indexOf(prefixForm, cursor);
    if (idx === -1) return false;
    const nextChar = text[idx + prefixForm.length];
    if (nextChar === undefined || PATH_PREFIX_BOUNDARY_RE.test(nextChar)) return true;
    cursor = idx + 1;
  }
  return false;
}

function matchesAnyCustomHomePrefix(
  text: string,
  extraHomePrefixes: readonly string[] | undefined,
): boolean {
  if (extraHomePrefixes === undefined) return false;
  for (const rawPrefix of extraHomePrefixes) {
    const normalized = rawPrefix.trim().replace(/[\\/]+$/u, "");
    if (normalized.length < 2) continue;
    if (containsPrefixForm(text, normalized)) return true;
    if (normalized.includes("\\") && containsPrefixForm(text, normalized.replaceAll("\\", "\\\\"))) {
      return true;
    }
  }
  return false;
}

export function findQuotaLeakViolations(
  serializedText: string,
  extraHomePrefixes?: readonly string[],
): readonly QuotaLeakViolation[] {
  const violations: QuotaLeakViolation[] = [];
  if (containsEmailLikeText(serializedText)) {
    violations.push({ kind: "email", message: "Quota payload contains email-like text" });
  }
  if (hasUnscrubbedHomePath(serializedText)) {
    violations.push({
      kind: "home_path",
      message: "Quota payload contains an unscrubbed home directory path",
    });
  }
  if (matchesAnyCustomHomePrefix(serializedText, extraHomePrefixes)) {
    violations.push({
      kind: "custom_home_prefix",
      message: "Quota payload contains an explicit home directory prefix",
    });
  }
  return violations;
}

export function assertNoQuotaLeak(
  serializedText: string,
  extraHomePrefixes?: readonly string[],
): void {
  const violations = findQuotaLeakViolations(serializedText, extraHomePrefixes);
  if (violations.length > 0) {
    const kinds = violations.map((v) => v.kind).join(", ");
    throw new Error(`Quota leak guard blocked payload (${kinds})`);
  }
}

export function isQuotaWindowReset(window: unknown, nowMs: number = Date.now()): boolean {
  if (!Number.isFinite(nowMs) || !isPlainRecord(window) || window["status"] !== "measured") {
    return false;
  }
  const resetsAt = window["resetsAt"];
  if (!isValidIsoTimestampWithOffset(resetsAt)) return false;
  const resetMs = Date.parse(resetsAt);
  return Number.isFinite(resetMs) && nowMs >= resetMs;
}
