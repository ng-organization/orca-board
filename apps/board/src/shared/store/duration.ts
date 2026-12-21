import { t, type Locale, type LocalizedText } from "@orca-board/i18n";

export const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

function formatElapsedDuration(
  locale: Locale,
  rawElapsedMs: number,
): LocalizedText {
  const elapsedMs = Math.max(0, rawElapsedMs);
  const totalMinutes = Math.floor(elapsedMs / MS_PER_MINUTE);
  if (totalMinutes < 1) {
    return t(locale, "board.duration_under_minute");
  }
  if (totalMinutes < MINUTES_PER_HOUR) {
    return t(locale, "board.duration_minutes", { count: totalMinutes });
  }
  const totalHours = Math.floor(totalMinutes / MINUTES_PER_HOUR);
  const remainingMinutes = totalMinutes % MINUTES_PER_HOUR;
  if (totalHours < HOURS_PER_DAY) {
    if (remainingMinutes === 0) {
      return t(locale, "board.duration_hours", { count: totalHours });
    }
    return t(locale, "board.duration_hours_minutes", {
      hours: totalHours,
      minutes: remainingMinutes,
    });
  }
  const days = Math.floor(totalHours / HOURS_PER_DAY);
  const remainingHours = totalHours % HOURS_PER_DAY;
  if (remainingHours === 0) {
    return t(locale, "board.duration_days", { count: days });
  }
  return t(locale, "board.duration_days_hours", {
    days,
    hours: remainingHours,
  });
}

export function formatOfflineDuration(
  locale: Locale,
  disconnectedSinceMs: number,
  nowMs: number,
): LocalizedText {
  return formatElapsedDuration(locale, nowMs - disconnectedSinceMs);
}

export function formatStatusDuration(
  locale: Locale,
  statusSinceIso: string,
  referenceNowMs: number,
): LocalizedText {
  const sinceMs = Date.parse(statusSinceIso);
  if (!Number.isFinite(sinceMs)) {
    return t(locale, "board.duration_under_minute");
  }
  return formatElapsedDuration(locale, referenceNowMs - sinceMs);
}

export function formatRelativeActivity(
  locale: Locale,
  activityAtIso: string,
  referenceNowMs: number,
): LocalizedText {
  const atMs = Date.parse(activityAtIso);
  if (!Number.isFinite(atMs)) {
    return t(locale, "board.activity_just_now");
  }
  const elapsedMs = Math.max(0, referenceNowMs - atMs);
  const totalMinutes = Math.floor(elapsedMs / MS_PER_MINUTE);
  if (totalMinutes < 1) {
    return t(locale, "board.activity_just_now");
  }
  if (totalMinutes < MINUTES_PER_HOUR) {
    return t(locale, "board.activity_minutes_ago", { count: totalMinutes });
  }
  const totalHours = Math.floor(totalMinutes / MINUTES_PER_HOUR);
  const remainingMinutes = totalMinutes % MINUTES_PER_HOUR;
  if (totalHours < HOURS_PER_DAY) {
    if (remainingMinutes === 0) {
      return t(locale, "board.activity_hours_ago", { count: totalHours });
    }
    return t(locale, "board.activity_hours_minutes_ago", {
      hours: totalHours,
      minutes: remainingMinutes,
    });
  }
  const days = Math.floor(totalHours / HOURS_PER_DAY);
  return t(locale, "board.activity_days_ago", { count: days });
}
