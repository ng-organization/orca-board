import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  openDevicePage,
  withPairingBoard,
  type DeviceProfileId,
  type PairingBoardEnv,
} from "./board-pairing-page-test-fixture.ts";
import { waitForSignedIn } from "./board-pwa-shell-test-fixture.ts";

// #577 验收标准第 4、6 条：
// - 第 4 条：输错码显示码不对或已过期；被限速显示稍后再试；后台不通显示连不上；三句话来自中英两份词典。
// - 第 6 条：默认设备名按设备类型给出；改名后再配对，后台 SQLite devices 表记录改后的名字。

const HAN_RE = /\p{Script=Han}/u;
const SHORT_CODE_INPUT_NAME = /短码|配对码|short code|pairing code/iu;
const DEVICE_NAME_INPUT_NAME = /设备名|device name/iu;
const SUBMIT_BUTTON_NAME = /配对|连接|提交|pair|connect|submit/iu;

const ERROR_PATTERNS = {
  "zh-CN": {
    invalid: /不对|无效|过期/u,
    rateLimited: /稍后|太快|频繁|再试|秒/u,
    unreachable: /连不上|不可达|无法连接|断开|网络/u,
  },
  en: {
    invalid: /invalid|expired|wrong|incorrect/iu,
    rateLimited: /wait|later|too (?:fast|many)|frequent|try again|retry|second/iu,
    unreachable: /unreachable|unavailable|cannot (?:connect|reach)|unable to (?:connect|reach)|connection|network/iu,
  },
} as const;

async function readVisibleAlertsText(page: Page): Promise<string> {
  return z.string().parse(
    await page.evaluate(`(() => [...document.querySelectorAll('[role="alert"]')]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }); })
      .map((el) => el.innerText.replace(/\\s+/g, " ").trim())
      .join(" | "))()`),
  );
}

async function submitShortCode(page: Page, code: string): Promise<void> {
  const input = page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
  await input.waitFor({ state: "visible", timeout: 5_000 });
  await input.fill(code);
  await page.getByRole("button", { name: SUBMIT_BUTTON_NAME }).click();
}

async function collectOnlineErrors(
  env: PairingBoardEnv,
  locale: "zh-CN" | "en",
): Promise<{ readonly invalid: string; readonly rateLimited: string }> {
  const patterns = ERROR_PATTERNS[locale];
  env.advanceClock(1_100);
  const onlineTarget = await openDevicePage(env.browser, "iphone_standalone", { locale });
  try {
    await onlineTarget.page.goto(`${env.origin}/`);
    await submitShortCode(onlineTarget.page, "2345-6789");
    await expect.poll(() => readVisibleAlertsText(onlineTarget.page), {
      message: `${locale}：输错码出现错误提示`,
      timeout: 5_000,
    }).toMatch(patterns.invalid);
    const invalid = await readVisibleAlertsText(onlineTarget.page);

    // 后台时钟没推进（间隔 0ms < 1000ms），紧接着再提交会触发真实 429 RATE_LIMITED。
    await submitShortCode(onlineTarget.page, "2345-678A");
    await expect.poll(() => readVisibleAlertsText(onlineTarget.page), {
      message: `${locale}：连续提交触发限速提示`,
      timeout: 5_000,
    }).toMatch(patterns.rateLimited);
    const rateLimited = await readVisibleAlertsText(onlineTarget.page);
    return { invalid, rateLimited };
  } finally {
    await onlineTarget.close();
  }
}

async function collectOfflineError(
  env: PairingBoardEnv,
  locale: "zh-CN" | "en",
): Promise<string> {
  const patterns = ERROR_PATTERNS[locale];
  env.advanceClock(1_100);
  const offlineTarget = await openDevicePage(env.browser, "iphone_standalone", { locale });
  try {
    await offlineTarget.page.goto(`${env.origin}/`);
    await offlineTarget.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME }).waitFor({
      state: "visible",
      timeout: 5_000,
    });
    await offlineTarget.context.setOffline(true);
    await submitShortCode(offlineTarget.page, "2345-678B");
    await expect.poll(() => readVisibleAlertsText(offlineTarget.page), {
      message: `${locale}：后台不通时出现连不上提示`,
      timeout: 5_000,
    }).toMatch(patterns.unreachable);
    return await readVisibleAlertsText(offlineTarget.page);
  } finally {
    await offlineTarget.close();
  }
}

async function collectThreePairingErrors(
  env: PairingBoardEnv,
  locale: "zh-CN" | "en",
): Promise<{ readonly invalid: string; readonly rateLimited: string; readonly unreachable: string }> {
  const online = await collectOnlineErrors(env, locale);
  const unreachable = await collectOfflineError(env, locale);
  return { ...online, unreachable };
}

it("第 4 条：输错码显示码不对或已过期、被限速显示稍后再试、后台不通显示连不上，三句话均来自中英两份词典", async () => {
  await withPairingBoard(async (env) => {
    for (const locale of ["zh-CN", "en"] as const) {
      const errs = await collectThreePairingErrors(env, locale);
      for (const [kind, text] of Object.entries(errs)) {
        expect(HAN_RE.test(text), `${locale} (${kind}) 照界面语言走词典：${text}`).toBe(locale === "zh-CN");
      }
      expect(new Set([errs.invalid, errs.rateLimited, errs.unreachable]).size, `${locale}：三种错误文案互不相同`).toBe(3);
    }
  });
});

async function readDefaultDeviceName(env: PairingBoardEnv, profile: DeviceProfileId): Promise<string> {
  const target = await openDevicePage(env.browser, profile, { locale: "zh-CN" });
  try {
    await target.page.goto(`${env.origin}/`);
    const nameInput = target.page.getByRole("textbox", { name: DEVICE_NAME_INPUT_NAME });
    await nameInput.waitFor({ state: "visible", timeout: 5_000 });
    return (await nameInput.inputValue()).trim();
  } finally {
    await target.close();
  }
}

it("第 6 条：默认设备名按设备类型给出，改名后再配对后台 devices 表记录改后的名字", async () => {
  await withPairingBoard(async (env) => {
    const iphoneName = await readDefaultDeviceName(env, "iphone_standalone");
    const androidName = await readDefaultDeviceName(env, "android_chrome");
    const desktopName = await readDefaultDeviceName(env, "desktop_chrome");

    expect(iphoneName, "iPhone 默认设备名体现 iPhone").toMatch(/iphone/iu);
    expect(androidName, "安卓默认设备名体现 Android 或安卓").toMatch(/android|安卓/iu);
    expect(desktopName, "电脑默认设备名体现电脑或浏览器").toMatch(/mac|chrome|chromium|desktop|电脑|桌面|浏览器/iu);
    expect(desktopName, "电脑默认名不是通用兜底 Paired device").not.toBe("Paired device");
    expect(new Set([iphoneName, androidName, desktopName]).size, "三类设备默认名互不相同").toBe(3);

    const customName = "Pocket Backup 577";
    const pairing = await env.mintPairing();
    const target = await openDevicePage(env.browser, "iphone_standalone", { locale: "zh-CN" });
    try {
      await target.page.goto(`${env.origin}/`);
      const nameInput = target.page.getByRole("textbox", { name: DEVICE_NAME_INPUT_NAME });
      await nameInput.waitFor({ state: "visible", timeout: 5_000 });
      await nameInput.fill(customName);
      await submitShortCode(target.page, pairing.shortCode);
      await waitForSignedIn(target.page);
    } finally {
      await target.close();
    }

    expect(env.listPairedDeviceNames(), "后台 devices 表记录改后的设备名").toContain(customName);

    const code = await env.mintCode();
    const autoTarget = await openDevicePage(env.browser, "desktop_chrome", { locale: "zh-CN" });
    try {
      await autoTarget.page.goto(`${env.origin}/#code=${encodeURIComponent(code)}`);
      await waitForSignedIn(autoTarget.page);
    } finally {
      await autoTarget.close();
    }

    const storedNames = env.listPairedDeviceNames();
    expect(storedNames, "自动换码也带上按设备类型给出的默认设备名").toContain(desktopName);
  });
});
