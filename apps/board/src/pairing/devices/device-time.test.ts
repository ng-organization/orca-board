import { describe, expect, it } from "vitest";
import {
  STALE_DEVICE_THRESHOLD_MS,
  computeCalibratedServerNowMs,
  formatCountdownMmSs,
  formatDeviceLastUsedRelative,
  formatDevicePairedAtDate,
  isDeviceStale,
} from "./device-time.ts";

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const BASE_ISO = "2026-12-15T12:00:00.000Z";
const BASE_MS = Date.parse(BASE_ISO);

describe("device-time (#573)", () => {
  it("calibrates server time across client clock skew and advancing ticks", () => {
    const clientSkewedFetchMs = BASE_MS + 10 * MS_PER_HOUR;
    expect(
      computeCalibratedServerNowMs(BASE_ISO, clientSkewedFetchMs, clientSkewedFetchMs),
    ).toBe(BASE_MS);
    expect(
      computeCalibratedServerNowMs(BASE_ISO, clientSkewedFetchMs, clientSkewedFetchMs + 45_000),
    ).toBe(BASE_MS + 45_000);
    expect(
      computeCalibratedServerNowMs(BASE_ISO, clientSkewedFetchMs, clientSkewedFetchMs - 5_000),
    ).toBe(BASE_MS);
  });

  it("formats relative last-used time in zh-CN and en without Han leakage in English", () => {
    expect(formatDeviceLastUsedRelative("zh-CN", BASE_ISO, BASE_MS)).toBe("刚刚");
    expect(formatDeviceLastUsedRelative("en", BASE_ISO, BASE_MS)).toBe("just now");

    const thirtySecAgo = new Date(BASE_MS - 30_000).toISOString();
    expect(formatDeviceLastUsedRelative("zh-CN", thirtySecAgo, BASE_MS)).toBe("刚刚");
    expect(formatDeviceLastUsedRelative("en", thirtySecAgo, BASE_MS)).toBe("just now");

    const futureIso = new Date(BASE_MS + 5 * MS_PER_MINUTE).toISOString();
    expect(formatDeviceLastUsedRelative("zh-CN", futureIso, BASE_MS)).toBe("刚刚");
    expect(formatDeviceLastUsedRelative("en", futureIso, BASE_MS)).toBe("just now");

    const fifteenMinAgo = new Date(BASE_MS - 15 * MS_PER_MINUTE).toISOString();
    expect(formatDeviceLastUsedRelative("zh-CN", fifteenMinAgo, BASE_MS)).toBe("15 分钟前");
    expect(formatDeviceLastUsedRelative("en", fifteenMinAgo, BASE_MS)).toBe("15m ago");

    const twoHoursAgo = new Date(BASE_MS - 2 * MS_PER_HOUR - 25 * MS_PER_MINUTE).toISOString();
    expect(formatDeviceLastUsedRelative("zh-CN", twoHoursAgo, BASE_MS)).toBe("2 小时前");
    expect(formatDeviceLastUsedRelative("en", twoHoursAgo, BASE_MS)).toBe("2h ago");

    const threeDaysAgo = new Date(BASE_MS - 3 * MS_PER_DAY - 4 * MS_PER_HOUR).toISOString();
    expect(formatDeviceLastUsedRelative("zh-CN", threeDaysAgo, BASE_MS)).toBe("3 天前");
    expect(formatDeviceLastUsedRelative("en", threeDaysAgo, BASE_MS)).toBe("3d ago");
  });

  it("enforces strict > 30 days threshold for stale devices", () => {
    expect(STALE_DEVICE_THRESHOLD_MS).toBe(30 * MS_PER_DAY);

    const ago29d = new Date(BASE_MS - 29 * MS_PER_DAY).toISOString();
    const agoExact30d = new Date(BASE_MS - 30 * MS_PER_DAY).toISOString();
    const ago30dPlus1s = new Date(BASE_MS - (30 * MS_PER_DAY + 1_000)).toISOString();
    const ago35d = new Date(BASE_MS - 35 * MS_PER_DAY).toISOString();

    expect(isDeviceStale(ago29d, BASE_MS)).toBe(false);
    expect(isDeviceStale(agoExact30d, BASE_MS)).toBe(false);
    expect(isDeviceStale(ago30dPlus1s, BASE_MS)).toBe(true);
    expect(isDeviceStale(ago35d, BASE_MS)).toBe(true);
  });

  it("formats pairedAt date per locale and formats MM:SS countdown cleanly", () => {
    const pairedZh = formatDevicePairedAtDate("zh-CN", "2026-12-05T08:30:00.000Z");
    const pairedEn = formatDevicePairedAtDate("en", "2026-12-05T08:30:00.000Z");
    expect(pairedZh).toMatch(/2026/u);
    expect(pairedEn).toMatch(/2026/u);
    expect(/\p{Script=Han}/u.test(pairedEn)).toBe(false);

    expect(formatCountdownMmSs(180)).toBe("03:00");
    expect(formatCountdownMmSs(179)).toBe("02:59");
    expect(formatCountdownMmSs(65)).toBe("01:05");
    expect(formatCountdownMmSs(9)).toBe("00:09");
    expect(formatCountdownMmSs(0)).toBe("00:00");
  });
});
