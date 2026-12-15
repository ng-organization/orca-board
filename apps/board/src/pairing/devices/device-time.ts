import { t, type Locale, type LocalizedText } from "@orca-board/i18n";

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const STALE_DAYS = 30;

export const STALE_DEVICE_THRESHOLD_MS = STALE_DAYS * MS_PER_DAY;

export function computeCalibratedServerNowMs(
  serverTimeIso: string,
  fetchedAtClientMs: number,
  currentClientMs: number,
): number {
  const serverBaseMs = Date.parse(serverTimeIso);
  const safeBaseMs = Number.isFinite(serverBaseMs) ? serverBaseMs : fetchedAtClientMs;
  const elapsedClientMs = Math.max(0, currentClientMs - fetchedAtClientMs);
  return safeBaseMs + elapsedClientMs;
}

export function isDeviceStale(
  lastUsedAtIso: string,
  referenceServerNowMs: number,
): boolean {
  const lastUsedMs = Date.parse(lastUsedAtIso);
  if (!Number.isFinite(lastUsedMs)) {
    return false;
  }
  return referenceServerNowMs - lastUsedMs > STALE_DEVICE_THRESHOLD_MS;
}

export function formatDeviceLastUsedRelative(
  locale: Locale,
  lastUsedAtIso: string,
  referenceServerNowMs: number,
): LocalizedText {
  const lastUsedMs = Date.parse(lastUsedAtIso);
  if (!Number.isFinite(lastUsedMs)) {
    return t(locale, "board.devices_relative_just_now");
  }
  const elapsedMs = Math.max(0, referenceServerNowMs - lastUsedMs);
  if (elapsedMs < MS_PER_MINUTE) {
    return t(locale, "board.devices_relative_just_now");
  }
  if (elapsedMs < MS_PER_HOUR) {
    const minutes = Math.floor(elapsedMs / MS_PER_MINUTE);
    return t(locale, "board.devices_relative_minutes_ago", { count: minutes });
  }
  if (elapsedMs < MS_PER_DAY) {
    const hours = Math.floor(elapsedMs / MS_PER_HOUR);
    return t(locale, "board.devices_relative_hours_ago", { count: hours });
  }
  const days = Math.floor(elapsedMs / MS_PER_DAY);
  return t(locale, "board.devices_relative_days_ago", { count: days });
}

export function formatDevicePairedAtDate(
  locale: Locale,
  pairedAtIso: string,
): string {
  const parsedMs = Date.parse(pairedAtIso);
  if (!Number.isFinite(parsedMs)) {
    return pairedAtIso;
  }
  const intlLocale = locale === "zh-CN" ? "zh-CN" : "en-US";
  return new Intl.DateTimeFormat(intlLocale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(parsedMs);
}

export function formatDevicePairedAtLabel(
  locale: Locale,
  pairedAtIso: string,
): LocalizedText {
  return t(locale, "board.devices_paired_at", {
    date: formatDevicePairedAtDate(locale, pairedAtIso),
  });
}

export function formatCountdownMmSs(remainingSeconds: number): string {
  const clamped = Math.max(0, Math.floor(remainingSeconds));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatPairingCountdownLabel(
  locale: Locale,
  remainingSeconds: number,
): LocalizedText {
  return t(locale, "board.devices_add_countdown", {
    countdown: formatCountdownMmSs(remainingSeconds),
  });
}
