// @vitest-environment happy-dom
// 验收：「模型与用量」里账号额度这一行，没查到写「查不到」加原因，这种 AI 不报写「不报」，还没拿到写「正在读取」；「—」只留给工具没报的那个窗口。
// 真的对话页，假的额度接口。
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_QUOTA_REASONS, NEW_REASONS, quotaMatched, quotaNotReported, quotaUnavailable, renderQuotaPage, type QuotaAnswer,
} from "../../testing/unknown-reason/account-quota-page-test-fixture.tsx";
import { INTERNAL_TEXT_RE, LOCALES, inBothLocales } from "../../testing/unknown-reason/unknown-reason-test-fixture.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const UNKNOWN = { "zh-CN": "查不到", en: "Unavailable" } as const;
const NEW_WORDS: ReadonlySet<string> = new Set(NEW_REASONS);
const OLD_REASONS = AGENT_QUOTA_REASONS.filter((reason) => !NEW_WORDS.has(reason));

/** 打开详情，读「账号额度」后面的字。 */
async function quotaRow(answer: QuotaAnswer, locale: (typeof LOCALES)[number] = "zh-CN", provider?: string): Promise<string> {
  const page = await renderQuotaPage(answer, locale, provider);
  await page.openDetails();
  return page.quotaText();
}

/** 「查不到」后面跟着的原因；没写「查不到」就报错。 */
function reasonIn(text: string, locale: (typeof LOCALES)[number]): string {
  expect(text).toContain(UNKNOWN[locale]);
  expect(text).not.toContain("—");
  expect(text).not.toMatch(INTERNAL_TEXT_RE);
  return text.replace(UNKNOWN[locale], "").replace("·", "").trim();
}

/** 每个原因各开一次页面，收回写出来的原因。 */
async function reasonsShown(locale: (typeof LOCALES)[number]): Promise<readonly string[]> {
  const seen: string[] = [];
  for (const reason of AGENT_QUOTA_REASONS) {
    seen.push(reasonIn(await quotaRow(quotaUnavailable(reason), locale), locale));
    cleanup();
  }
  return seen;
}

describe("没查到", () => {
  it.each(inBothLocales(NEW_REASONS))("[页面] 新词 $reason（$locale）：写「查不到」加原因，不是「—」", async ({ reason, locale }) => {
    expect(reasonIn(await quotaRow(quotaUnavailable(reason), locale), locale)).not.toBe("");
  });

  it.each(inBothLocales(OLD_REASONS))("[照旧][页面] 原来的词 $reason（$locale）、没有账号：写「查不到」加原因", async ({ reason, locale }) => {
    expect(reasonIn(await quotaRow(quotaUnavailable(reason), locale), locale)).not.toBe("");
  });

  it.each(LOCALES)("[页面] 不同的原因写的是不同的话（%s）", async (locale) => {
    const seen = await reasonsShown(locale);
    expect(new Set(seen).size, seen.join("\n")).toBe(AGENT_QUOTA_REASONS.length);
  });

  it("[照旧][页面] 没查到、没有账号：只写原因，不带账号标签的位置", async () => {
    expect(await quotaRow(quotaUnavailable("rate_limited", { source: "account_pool" }))).toBe("查不到 · 请求受限");
  });

  it("[照旧][页面] 认出了账号、这个账号查不到：账号和原因都写", async () => {
    const text = await quotaRow(quotaUnavailable("login_expired", { accountId: "3", slotNumber: 3, shortName: "claude-ltd", source: "account_pool" }));
    expect(text).toContain("claude-ltd");
    expect(text).toContain("查不到 · 登录已过期");
  });
});

describe("不报、还没拿到、取失败", () => {
  it.each([{ locale: "zh-CN", said: "不报账号额度" }, { locale: "en", said: /not report/iu }] as const)(
    "[页面] 这种 AI 本来就没有额度（$locale）：写不报，不说查不到，也不是「—」", async ({ locale, said }) => {
      const text = await quotaRow(quotaNotReported(), locale, "other");
      expect(text).toMatch(said);
      expect(text).not.toContain(UNKNOWN[locale]);
      expect(text).not.toContain("—");
    },
  );

  it.each([{ locale: "zh-CN", said: "正在读取额度…" }, { locale: "en", said: "Loading quota…" }] as const)(
    "[页面] 还没拿到结果（$locale）：写正在读取额度", async ({ locale, said }) => {
      expect(await quotaRow("pending", locale)).toBe(said);
    },
  );

  it.each([
    { what: "连不上看板后台", answer: "offline", said: /连不上/u },
    { what: "看板后台返回错误", answer: 500, said: /错/u },
  ] as const)("[页面] 第一次就取失败，$what：写「查不到」加这个原因", async ({ answer, said }) => {
    expect(reasonIn(await quotaRow(answer), "zh-CN")).toMatch(said);
  });

  it("[页面] 取失败的两种原因，英文也写得不一样", async () => {
    const offline = reasonIn(await quotaRow("offline", "en"), "en");
    cleanup();
    const broken = reasonIn(await quotaRow(500, "en"), "en");
    expect([offline, broken]).not.toContain("");
    expect(offline).not.toBe(broken);
  });

  it.each(["offline", 500] as const)("[照旧][页面] 手上有旧结果，再取失败（%s）：照旧显示旧的", async (failure) => {
    const page = await renderQuotaPage(quotaMatched(42));
    page.answer(failure);
    await page.returnToForeground();
    await page.openDetails();
    expect(page.quotaText()).toContain("42%");
    expect(page.quotaText()).not.toContain("查不到");
  });

  it("[照旧][页面] 登录失效、版本不一致，照旧走原来的处理", async () => {
    const loggedOut = await renderQuotaPage(401);
    expect(loggedOut.onUnauthorized).toHaveBeenCalled();
    cleanup();
    const outdated = await renderQuotaPage(426);
    expect(outdated.onVersionMismatch).toHaveBeenCalled();
    expect(outdated.onUnauthorized).not.toHaveBeenCalled();
  });
});

describe("查到了的照旧", () => {
  it("[照旧][页面] 账号池的、对话自报的、「不限」", async () => {
    expect(await quotaRow(quotaMatched(42))).toMatch(/backup.*42%.*11%/u);
    cleanup();
    const selfReported = { accountId: null, slotNumber: null, shortName: null, source: "session_self_reported", staleAt: "2026-12-23T01:15:00.000Z" };
    expect(await quotaRow(quotaMatched(42, selfReported))).toMatch(/对话自报.*42%/u);
    cleanup();
    expect(await quotaRow(quotaMatched(42, { sevenDay: { status: "unlimited" } }))).toMatch(/42%.*不限/u);
  });

  it("[照旧][页面] 查到了账号、工具没报 7 天窗口：那一格是「—」", async () => {
    const text = await quotaRow(quotaMatched(42, { sevenDay: { status: "not_reported" } }));
    expect(text).toMatch(/42%.*—$/u);
    expect(text).not.toMatch(/查不到|不报/u);
  });
});
