import { DeviceNameSchema, type DeviceName } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";

type PairingDeviceKind =
  | "iphone"
  | "ipad"
  | "android"
  | "mac"
  | "windows"
  | "linux"
  | "unknown";

type PairingBrowserName =
  | "Edge"
  | "Firefox"
  | "Chrome"
  | "Safari";

export interface PairingEnvironmentInput {
  readonly userAgent?: string | undefined;
  readonly platform?: string | undefined;
  readonly maxTouchPoints?: number | undefined;
  readonly navigatorStandalone?: boolean | undefined;
  readonly displayModeStandalone?: boolean | undefined;
}

export interface PairingDeviceEnvironment {
  readonly deviceKind: PairingDeviceKind;
  readonly browserName: PairingBrowserName | null;
  readonly isAppleTouchDevice: boolean;
  readonly isStandalone: boolean;
  readonly requiresHomeScreenGuide: boolean;
}

interface NavigatorProbe {
  readonly userAgent?: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
  readonly standalone?: boolean;
}

const STANDALONE_MEDIA_QUERY = "(display-mode: standalone)";
const MAX_DEVICE_NAME_LENGTH = 120;
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

function readBrowserNavigatorProbe(): NavigatorProbe | null {
  return typeof navigator === "undefined" ? null : navigator;
}

function readDisplayModeStandalone(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(STANDALONE_MEDIA_QUERY).matches;
}

function classifyDeviceKind(
  userAgent: string,
  platform: string,
  maxTouchPoints: number,
): PairingDeviceKind {
  if (
    /\b(?:iPhone|iPod)\b/iu.test(userAgent) ||
    /^(?:iPhone|iPod)/iu.test(platform)
  ) {
    return "iphone";
  }
  const isMacintosh =
    /^Mac/iu.test(platform) || /\bMacintosh\b/iu.test(userAgent);
  if (
    /\biPad\b/iu.test(userAgent) ||
    /^iPad/iu.test(platform) ||
    (isMacintosh && maxTouchPoints > 1)
  ) {
    return "ipad";
  }
  if (/\bAndroid\b/iu.test(userAgent)) {
    return "android";
  }
  if (isMacintosh || /\bMac OS X\b/iu.test(userAgent)) {
    return "mac";
  }
  if (/^Win/iu.test(platform) || /\bWindows\b/iu.test(userAgent)) {
    return "windows";
  }
  if (/\bLinux\b/iu.test(platform) || /\bLinux\b/iu.test(userAgent)) {
    return "linux";
  }
  return "unknown";
}

function classifyBrowserName(userAgent: string): PairingBrowserName | null {
  if (/\bEdg(?:e|A|iOS)?\//iu.test(userAgent)) {
    return "Edge";
  }
  if (/\b(?:Firefox|FxiOS)\//iu.test(userAgent)) {
    return "Firefox";
  }
  if (/\b(?:Chrome|CriOS|Chromium)\//iu.test(userAgent)) {
    return "Chrome";
  }
  if (/\bSafari\//iu.test(userAgent)) {
    return "Safari";
  }
  return null;
}

export function detectPairingDeviceEnvironment(
  input?: PairingEnvironmentInput,
): PairingDeviceEnvironment {
  const nav = readBrowserNavigatorProbe();
  const userAgent = input?.userAgent ?? nav?.userAgent ?? "";
  const platform = input?.platform ?? nav?.platform ?? "";
  const maxTouchPoints = input?.maxTouchPoints ?? nav?.maxTouchPoints ?? 0;
  const navigatorStandalone =
    input?.navigatorStandalone ?? (nav?.standalone === true);
  const displayModeStandalone =
    input?.displayModeStandalone ?? readDisplayModeStandalone();

  const deviceKind = classifyDeviceKind(userAgent, platform, maxTouchPoints);
  const browserName = classifyBrowserName(userAgent);
  const isAppleTouchDevice = deviceKind === "iphone" || deviceKind === "ipad";
  const isStandalone = navigatorStandalone || displayModeStandalone;

  return {
    deviceKind,
    browserName,
    isAppleTouchDevice,
    isStandalone,
    requiresHomeScreenGuide: isAppleTouchDevice && !isStandalone,
  };
}

function formatDesktopOsLabel(kind: "mac" | "windows" | "linux"): string {
  switch (kind) {
    case "mac":
      return "macOS";
    case "windows":
      return "Windows";
    case "linux":
      return "Linux";
  }
}

function formatRawDefaultDeviceName(
  locale: Locale,
  env: PairingDeviceEnvironment,
): string {
  switch (env.deviceKind) {
    case "iphone":
      return t(locale, "board.pairing_device_iphone");
    case "ipad":
      return t(locale, "board.pairing_device_ipad");
    case "android":
      return env.browserName !== null
        ? t(locale, "board.pairing_device_android_browser", {
            browser: env.browserName,
          })
        : t(locale, "board.pairing_device_android");
    case "mac":
    case "windows":
    case "linux": {
      const os = formatDesktopOsLabel(env.deviceKind);
      return env.browserName !== null
        ? t(locale, "board.pairing_device_on_os", {
            os,
            browser: env.browserName,
          })
        : t(locale, "board.pairing_device_os_desktop", { os });
    }
    case "unknown":
      return env.browserName !== null
        ? t(locale, "board.pairing_device_browser_desktop", {
            browser: env.browserName,
          })
        : t(locale, "board.pairing_device_fallback");
  }
}

export function deriveDefaultDeviceName(
  locale: Locale,
  env: PairingDeviceEnvironment,
): DeviceName {
  return DeviceNameSchema.parse(formatRawDefaultDeviceName(locale, env));
}

export function resolveSubmittedDeviceName(
  rawInput: string,
  fallback: DeviceName,
): DeviceName {
  const cleaned = rawInput
    .replace(/[\r\n\t]+/gu, " ")
    .replace(CONTROL_CHARS_RE, "")
    .trim()
    .slice(0, MAX_DEVICE_NAME_LENGTH)
    .trim();
  const parsed = DeviceNameSchema.safeParse(cleaned);
  return parsed.success ? parsed.data : fallback;
}
