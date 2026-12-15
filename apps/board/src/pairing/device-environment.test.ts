import { expect, it } from "vitest";
import {
  deriveDefaultDeviceName,
  detectPairingDeviceEnvironment,
  resolveSubmittedDeviceName,
} from "./device-environment.ts";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_CLASS_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15";
const ANDROID_CHROME_UA =
  "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const MAC_CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const WINDOWS_EDGE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
const LINUX_FIREFOX_UA =
  "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";

it("detects iPhone and iPad Safari (including MacIntel + multi-touch iPadOS) as requiring Home Screen guide", () => {
  const iphoneSafari = detectPairingDeviceEnvironment({
    userAgent: IPHONE_UA,
    platform: "iPhone",
    maxTouchPoints: 5,
    navigatorStandalone: false,
    displayModeStandalone: false,
  });
  expect(iphoneSafari.deviceKind).toBe("iphone");
  expect(iphoneSafari.isAppleTouchDevice).toBe(true);
  expect(iphoneSafari.isStandalone).toBe(false);
  expect(iphoneSafari.requiresHomeScreenGuide).toBe(true);

  const ipadSafari = detectPairingDeviceEnvironment({
    userAgent: IPAD_DESKTOP_CLASS_UA,
    platform: "MacIntel",
    maxTouchPoints: 5,
    navigatorStandalone: false,
    displayModeStandalone: false,
  });
  expect(ipadSafari.deviceKind).toBe("ipad");
  expect(ipadSafari.isAppleTouchDevice).toBe(true);
  expect(ipadSafari.requiresHomeScreenGuide).toBe(true);
});

it("clears Home Screen guide requirement for standalone iPhone/iPad, Android, and desktop browsers", () => {
  const iphoneDisplayStandalone = detectPairingDeviceEnvironment({
    userAgent: IPHONE_UA,
    platform: "iPhone",
    maxTouchPoints: 5,
    navigatorStandalone: false,
    displayModeStandalone: true,
  });
  expect(iphoneDisplayStandalone.isStandalone).toBe(true);
  expect(iphoneDisplayStandalone.requiresHomeScreenGuide).toBe(false);

  const ipadNavStandalone = detectPairingDeviceEnvironment({
    userAgent: IPAD_DESKTOP_CLASS_UA,
    platform: "MacIntel",
    maxTouchPoints: 5,
    navigatorStandalone: true,
    displayModeStandalone: false,
  });
  expect(ipadNavStandalone.isStandalone).toBe(true);
  expect(ipadNavStandalone.requiresHomeScreenGuide).toBe(false);

  const android = detectPairingDeviceEnvironment({
    userAgent: ANDROID_CHROME_UA,
    platform: "Linux armv81",
    maxTouchPoints: 5,
    navigatorStandalone: false,
    displayModeStandalone: false,
  });
  expect(android.deviceKind).toBe("android");
  expect(android.requiresHomeScreenGuide).toBe(false);

  const macDesktop = detectPairingDeviceEnvironment({
    userAgent: MAC_CHROME_UA,
    platform: "MacIntel",
    maxTouchPoints: 0,
    navigatorStandalone: false,
    displayModeStandalone: false,
  });
  expect(macDesktop.deviceKind).toBe("mac");
  expect(macDesktop.isAppleTouchDevice).toBe(false);
  expect(macDesktop.requiresHomeScreenGuide).toBe(false);
});

it("derives distinct localized default device names across iPhone, iPad, Android, and desktop platforms", () => {
  const iphoneEnv = detectPairingDeviceEnvironment({
    userAgent: IPHONE_UA,
    platform: "iPhone",
    maxTouchPoints: 5,
    displayModeStandalone: true,
  });
  const ipadEnv = detectPairingDeviceEnvironment({
    userAgent: IPAD_DESKTOP_CLASS_UA,
    platform: "MacIntel",
    maxTouchPoints: 5,
    displayModeStandalone: true,
  });
  const androidEnv = detectPairingDeviceEnvironment({
    userAgent: ANDROID_CHROME_UA,
    platform: "Linux armv81",
    maxTouchPoints: 5,
  });
  const macChromeEnv = detectPairingDeviceEnvironment({
    userAgent: MAC_CHROME_UA,
    platform: "MacIntel",
    maxTouchPoints: 0,
  });
  const winEdgeEnv = detectPairingDeviceEnvironment({
    userAgent: WINDOWS_EDGE_UA,
    platform: "Win32",
    maxTouchPoints: 0,
  });
  const linuxFirefoxEnv = detectPairingDeviceEnvironment({
    userAgent: LINUX_FIREFOX_UA,
    platform: "Linux x86_64",
    maxTouchPoints: 0,
  });
  const unknownEnv = detectPairingDeviceEnvironment({
    userAgent: "",
    platform: "",
    maxTouchPoints: 0,
  });

  for (const locale of ["zh-CN", "en"] as const) {
    const iphoneName = deriveDefaultDeviceName(locale, iphoneEnv);
    const ipadName = deriveDefaultDeviceName(locale, ipadEnv);
    const androidName = deriveDefaultDeviceName(locale, androidEnv);
    const macName = deriveDefaultDeviceName(locale, macChromeEnv);
    expect(iphoneName).toMatch(/iphone/iu);
    expect(ipadName).toMatch(/ipad/iu);
    expect(androidName).toMatch(/android|安卓/iu);
    expect(macName).toMatch(/mac|chrome/iu);
    expect(macName).not.toBe("Paired device");
    expect(new Set([iphoneName, androidName, macName]).size).toBe(3);
    expect(deriveDefaultDeviceName(locale, winEdgeEnv)).toContain("Windows");
    expect(deriveDefaultDeviceName(locale, linuxFirefoxEnv)).toContain("Firefox");
    expect(deriveDefaultDeviceName(locale, unknownEnv).length).toBeGreaterThan(0);
  }
});

it("sanitizes submitted device names and falls back when input is empty or whitespace", () => {
  const fallback = deriveDefaultDeviceName(
    "en",
    detectPairingDeviceEnvironment({
      userAgent: MAC_CHROME_UA,
      platform: "MacIntel",
      maxTouchPoints: 0,
    }),
  );
  expect(resolveSubmittedDeviceName("   ", fallback)).toBe(fallback);
  expect(resolveSubmittedDeviceName("  Pocket Backup 577 \n\t ", fallback)).toBe(
    "Pocket Backup 577",
  );
  expect(resolveSubmittedDeviceName("A".repeat(160), fallback)).toHaveLength(120);
});
