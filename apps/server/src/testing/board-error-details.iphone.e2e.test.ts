import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  countVisibleText, expectNoHorizontalOverflow, failConversationReads, openConversationIn, promptToggle, rowToggle, tapRecentErrorsShortcut,
  waitForDetailedPrompt, waitForRecentError, withErrorBoard,
} from "./board-error-details-test-fixture.ts";

// #1040 验收测试 AC-4（iPhone）：390×844、hasTouch，全程手指轻触（.tap()，对照 iphone-pitfalls.md 第 7 条，不靠悬停）。
// 轻触展开简短原因、轻触直达按钮打开「最近出错记录」页、轻触刷新，三步都要正常响应，且整页没有横向溢出
// （document.documentElement.scrollWidth 不超过 clientWidth / innerWidth）；中文、英文各跑一遍，新增文字照语言渲染。
// 原因用真实样子：全角标点 + 很长的单行不断词片段。
// 测不了、留给真机核对的项：iPhone 主屏幕独立窗口里侧栏页头图标按钮的间距、状态栏与安全区（坑 2、3）。

type PhoneLocale = "zh-CN" | "en-US";

const HAN = /\p{Script=Han}/u;
const GENERIC_OLD = ["内部发生未预期错误。", "An unexpected internal error occurred."] as const;
const PHONE_WIDTH = 390;
const PHONE_HEIGHT = 844;
const NARROW_WIDTH = 320;
const MIN_TAP_PX = 44;
const WAIT = { timeout: 8_000, interval: 100 } as const;
const EN_RECENT_ERRORS = /\berrors\b|\berror (?:log|history|list|records?)\b/iu;
const COPY: Readonly<Record<PhoneLocale, { readonly step: RegExp; readonly retry: RegExp; readonly shortcut: RegExp; readonly title: RegExp; readonly refresh: RegExp }>> = {
  "zh-CN": { step: /读取对话失败/u, retry: /重试/u, shortcut: /出错记录/u, title: /出错记录/u, refresh: /刷新/u },
  "en-US": { step: /conversation/iu, retry: /retr(?:y|ies|ied|ying)/iu, shortcut: EN_RECENT_ERRORS, title: EN_RECENT_ERRORS, refresh: /refresh/iu },
};
const LONG_MARK = "ps-snapshot-1040-long";
const LONG_CAUSE = `${LONG_MARK}：process-tree-snapshot-unavailable-after-repeated-invocation-timeouts-on-local-host-machine-0123456789abcdef（exit 1，signal none）`;
const FRESH_MARK = "fresh-1040";
const FRESH_CAUSE = `${FRESH_MARK}：terminal attach refused（second cause）`;

async function expectTapTargets(page: Page, buttons: Readonly<Record<string, Locator>>): Promise<void> {
  for (const width of [NARROW_WIDTH, PHONE_WIDTH]) {
    await page.setViewportSize({ width, height: PHONE_HEIGHT });
    for (const [name, button] of Object.entries(buttons)) {
      const box = await button.boundingBox();
      expect(Math.min(box?.width ?? 0, box?.height ?? 0), `${String(width)} 宽时「${name}」的短边`).toBeGreaterThanOrEqual(MIN_TAP_PX - 0.5);
    }
    await expectNoHorizontalOverflow(page, `${String(width)} 宽`);
  }
}

async function runPhoneFlow(locale: PhoneLocale): Promise<void> {
  const copy = COPY[locale];
  await withErrorBoard(async ({ server, failLocate, open }) => {
    failLocate("err-alpha", LONG_CAUSE);
    const page = await open("phone", locale);
    await openConversationIn(page, "m1:t1", "phone");
    const entry = await waitForRecentError(server, (e) => e.step === "conversations.get" && e.summary.includes(LONG_MARK));
    const facts = await waitForDetailedPrompt(page, { errorId: entry.errorId, step: copy.step, retry: copy.retry, generic: GENERIC_OLD });
    if (locale === "en-US") expect(facts.boxText ?? "", "英文下提示里没有中文").not.toMatch(HAN);
    expect(facts.boxRight ?? Number.POSITIVE_INFINITY, "提示框右边缘不出屏").toBeLessThanOrEqual(PHONE_WIDTH);
    await expectNoHorizontalOverflow(page, "提示出现后");
    await expectTapTargets(page, {
      看原因: promptToggle(page, entry.errorId),
      看出错记录: page.getByTestId("conversation-view").getByRole("button", { name: copy.shortcut }).filter({ visible: true }).first(),
    });

    await promptToggle(page, entry.errorId).tap({ timeout: 8_000 });
    await expect.poll(() => countVisibleText(page, entry.summary), { message: "轻触后看得见长单行简短原因", ...WAIT }).toBeGreaterThan(0);
    await expectNoHorizontalOverflow(page, "轻触展开长单行原因后");

    const view = await tapRecentErrorsShortcut(page, copy.shortcut, copy.title);
    await expect.poll(async () => (await view.innerText()).includes(entry.errorId), { message: `出错记录页列出 ${entry.errorId}`, ...WAIT }).toBe(true);
    await expectNoHorizontalOverflow(page, "轻触打开出错记录页后");
    await expectTapTargets(page, {
      刷新: view.getByRole("button", { name: copy.refresh }).filter({ visible: true }).first(),
      记录里的看原因: rowToggle(view, entry.errorId),
    });

    failLocate("err-beta", FRESH_CAUSE);
    await failConversationReads(server, "m1:t2", 1);
    failLocate("err-beta", null);
    const fresh = await waitForRecentError(server, (e) => e.summary.includes(FRESH_MARK));
    const refetch = page.waitForRequest((req) => req.url().includes("/api/board/recent-errors"), { timeout: 8_000 });
    await view.getByRole("button", { name: copy.refresh }).filter({ visible: true }).first().tap({ timeout: 8_000 });
    await refetch;
    await expect.poll(async () => (await view.innerText()).includes(fresh.errorId), { message: `轻触刷新后列出新的 ${fresh.errorId}`, ...WAIT }).toBe(true);
    await expectNoHorizontalOverflow(page, "轻触刷新后");

    await page.route((url) => url.pathname === "/api/board/recent-errors", (route) => route.fulfill({
      status: 500, contentType: "application/json",
      body: JSON.stringify({ defined: false, status: 500, code: "INTERNAL_SERVER_ERROR", message: "Internal server error" }),
    }));
    await view.getByRole("button", { name: copy.refresh }).filter({ visible: true }).first().tap({ timeout: 8_000 });
    const listFailure = view.getByRole("alert").filter({ visible: true }).first();
    await listFailure.waitFor({ state: "visible", timeout: 8_000 });
    await expectTapTargets(page, { 重试: listFailure.getByRole("button").first() });
    if (locale === "en-US") expect(await view.innerText(), "英文下出错记录页没有中文").not.toMatch(HAN);
  });
}

it("[AC-4] iPhone 390×844 中文：轻触展开长单行原因、轻触直达最近出错记录页、轻触刷新都正常响应，整页不横向溢出", async () => {
  await expect(runPhoneFlow("zh-CN")).resolves.toBeUndefined();
});

it("[AC-4] iPhone 390×844 英文：同一流程在英文下照样正常响应、不横向溢出，提示和出错记录页里没有中文", async () => {
  await expect(runPhoneFlow("en-US")).resolves.toBeUndefined();
});
