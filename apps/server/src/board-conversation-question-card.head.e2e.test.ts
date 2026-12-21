import { expect, it } from "vitest";
import { resolveLocalMachineDisplayName } from "./adapters/config.ts";
import { measureLoginLockBanner } from "./board-conversation-question-card-test-fixture.ts";
import {
  LOGIN,
  LOGIN_QUESTION_ID,
  openConversation,
  withQuestionsBoard,
  type BoardLocale,
} from "./board-conversation-questions-test-fixture.ts";

// #432 验收标准 4，按 #645 U8 / #646 U9 / #654 U18 同步：
// 对话流内已不再放 question-card，要登录的问题迁至底部锁住说明（composer-lock-banner）。
// 验证桌面视口下：底部登录锁住说明不溢出、含电脑标识、等宽次行原因叠在主句下方、全宽「看终端画面」按钮叠在最下方。
const LOCAL_MACHINE = resolveLocalMachineDisplayName(null);
const TERMINAL_BUTTON_TEXT: Readonly<Record<BoardLocale, string>> = {
  "zh-CN": "看终端画面",
  en: "Terminal screen",
};

it.each(["zh-CN", "en"] as const)(
  "#432 验收标准 4（按 #654 U18 同步）：桌面对话页底部登录锁住区无旧问题卡与输入框，说明含电脑标识、等宽原因与全宽终端按钮上下叠排且不溢出（%s）",
  async (locale) => {
    await withQuestionsBoard(locale, () => Promise.resolve(), async ({ page }) => {
      const view = await openConversation(page, LOGIN);
      await view.getByTestId("composer-lock-banner").waitFor({ state: "visible" });
      expect(await view.getByTestId(`question-card-${LOGIN_QUESTION_ID}`).count()).toBe(0);
      await page.mouse.move(1279, 799);

      const lock = await measureLoginLockBanner(page);
      const where = `${locale} ${LOGIN.name} 对话底部登录锁住区`;
      expect(lock.questionCardCount, `${where}：对话流无旧问题卡`).toBe(0);
      expect(lock.composerTextareaCount, `${where}：锁住时不渲染输入框`).toBe(0);
      expect(lock.htmlOverflowPx, `${where}：页面无横向溢出`).toBeLessThanOrEqual(1);
      expect(lock.bannerScrollWidth, `${where}：锁住框不横向溢出`).toBeLessThanOrEqual(lock.bannerClientWidth + 1);
      expect(lock.noticeText, `${where}：主句包含电脑显示名`).toContain(LOCAL_MACHINE);
      expect(lock.noticeText, `${where}：主句不含内部代号 m1`).not.toMatch(/\bm1\b/u);
      expect(lock.reasonText, `${where}：次行显示等宽原因原文`).toBe("Session expired");
      expect(lock.reasonFontFamily.toLowerCase(), `${where}：原因原文用等宽字体`).toContain("mono");
      expect(lock.reasonTop, `${where}：原因原文排在主句下方`).toBeGreaterThanOrEqual(lock.noticeBottom - 2);
      expect(lock.reasonFontSize, `${where}：原因字号不大于主句`).toBeLessThanOrEqual(lock.noticeFontSize + 0.5);
      expect(lock.buttonText, `${where}：显示看终端画面按钮`).toBe(TERMINAL_BUTTON_TEXT[locale]);
      expect(lock.buttonTop, `${where}：操作按钮排在原因下方`).toBeGreaterThanOrEqual(lock.reasonBottom - 2);
      expect(Math.abs(lock.buttonWidth - lock.innerContentWidth), `${where}：操作按钮占满锁住框内容宽`).toBeLessThanOrEqual(2);
    });
  },
);
