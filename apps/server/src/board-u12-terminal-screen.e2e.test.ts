import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { openAgentConversation, type U5Locale } from "./board-conversation-u5-test-fixture.ts";
import { eventually, waitScreenShows } from "./board-live-terminal-test-fixture.ts";
import {
  U12_AGENT_ADDR,
  U12_AGENT_ID,
  U12_AGENT_NAME,
  U12_AGENT_SCREEN_MARK,
  U12_LAST_REPLY_MARK,
  U12_MOBILE,
  hasVisibleComposerInput,
  openConversationMenuEntry,
  readStageHeader,
  readViewportBounds,
  withU12Board,
  type StageHeaderInfo,
} from "./board-u12-test-fixture.ts";

// #649 U12 验收测试（验收项 1：终端画面）：
// 从对话页右上「⋯」进入，页头左边返回箭头回对话、大字为 AI 名字、小字为「终端画面 · 只读」、
// 底部不放输入框、390×844 无横向滚动且终端列数为手机宽度（20–65）。

const MENU_TERMINAL_PATTERN: Readonly<Record<U5Locale, RegExp>> = {
  "zh-CN": /^终端画面$/u,
  en: /^Terminal screen$/iu,
};

const EXPECTED_SUBTITLE: Readonly<Record<U5Locale, RegExp>> = {
  "zh-CN": /^终端画面\s*·\s*只读$/u,
  en: /^Terminal screen\s*·\s*Read-only$/iu,
};

const BACK_LABEL_RE: Readonly<Record<U5Locale, RegExp>> = {
  "zh-CN": /返回/u,
  en: /back/iu,
};

function findLeftBackButton(header: StageHeaderInfo, locale: U5Locale): StageHeaderInfo["buttons"][number] | null {
  const candidates = header.buttons.filter(
    (b) => b.testId !== "mobile-drawer-trigger" && !b.hasMenuPopup && b.right <= header.titleLeft + 16,
  );
  const matching = candidates.find((b) => BACK_LABEL_RE[locale].test(`${b.ariaLabel} ${b.title} ${b.text}`));
  return matching ?? null;
}

async function clickHeaderBackButton(page: Page, locale: U5Locale): Promise<void> {
  const stageHeader = page.locator("header").filter({ visible: true }).first();
  const backBtn = stageHeader
    .locator('button:not([data-testid="mobile-drawer-trigger"]):not([aria-haspopup="menu"])')
    .filter({ visible: true })
    .first();
  await backBtn.waitFor({ state: "visible", timeout: 4_000 });
  const accessible = `${(await backBtn.getAttribute("aria-label")) ?? ""} ${(await backBtn.getAttribute("title")) ?? ""} ${await backBtn.innerText()}`;
  expect(accessible, `${locale} 页头返回按钮具备返回语义`).toMatch(BACK_LABEL_RE[locale]);
  await backBtn.click();
}

it("#649 验收 1（终端画面）：从对话页「⋯」进入后页头显示返回箭头、AI 名与「终端画面 · 只读」，底部无输入框，390×844 零横向滚动且列数在 20–65，点返回回对话页", async () => {
  await withU12Board(async ({ core, openPage }) => {
    for (const locale of ["zh-CN", "en"] as const) {
      const page = await openPage({ viewport: U12_MOBILE, locale });
      await openAgentConversation(page, U12_AGENT_ID);
      await page.getByText(U12_LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 8_000 });

      await openConversationMenuEntry(page, MENU_TERMINAL_PATTERN[locale]);
      await page.getByTestId("terminal-screen-view").waitFor({ state: "visible", timeout: 5_000 });
      await waitScreenShows(page, U12_AGENT_SCREEN_MARK, 4_000);

      const header = await readStageHeader(page);
      expect.soft(header.titleText, `${locale} 终端画面页头大字为 AI 名字`).toBe(U12_AGENT_NAME);
      expect.soft(header.metaTop, `${locale} 小字应位于 AI 名字下方`).toBeGreaterThanOrEqual(header.titleBottom - 2);
      expect.soft(header.metaText, `${locale} 终端画面页头小字为「终端画面 · 只读」`).toMatch(EXPECTED_SUBTITLE[locale]);

      const backButton = findLeftBackButton(header, locale);
      expect.soft(await hasVisibleComposerInput(page), `${locale} 终端画面底部不应出现输入框`).toBe(false);

      const resizedToMobile = await eventually(() => {
        const cols = core.sizeOf(U12_AGENT_ADDR).cols;
        return cols >= 20 && cols <= 65;
      }, 3_000);
      expect.soft(resizedToMobile, `${locale} 390×844 终端列数应在 20–65（实测 ${String(core.sizeOf(U12_AGENT_ADDR).cols)}）`).toBe(true);

      const bounds = await readViewportBounds(page);
      expect.soft(bounds.scrollWidth, `${locale} 390×844 终端画面无横向滚动`).toBeLessThanOrEqual(bounds.clientWidth + 1);

      expect(backButton, `${locale} 终端画面页头左侧应有返回箭头按钮（非三条杠）`).not.toBeNull();
      await clickHeaderBackButton(page, locale);
      await page.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByText(U12_LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 5_000 });
      expect.soft(await page.getByTestId("terminal-screen-view").filter({ visible: true }).count(), `${locale} 点返回箭头后退出终端画面`).toBe(0);
      await page.context().close();
    }
  });
});
