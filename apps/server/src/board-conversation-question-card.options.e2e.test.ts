import { expect, it } from "vitest";
import { readTokenColor } from "./board-shell-test-fixture.ts";
import { measureOption } from "./board-conversation-question-card-test-fixture.ts";
import { BETA, issueHookToken, openConversation, withQuestionsBoard, type BoardLocale } from "./board-conversation-questions-test-fixture.ts";
import { registerSeg5Question } from "./board-seg5-test-fixture.ts";

// #432 验收标准 4（选项，按 #646 U9 底部就地答题面板同步）：
// 选项位于底部答题区（ask-user-dock-<id>），所有选项行无边框、与选项区同宽；
// 未选中项为透明底色，选中项高亮为 --color-bg-selected，推荐项同一行带「推荐」/ Recommended 小标。
const WIDTH_TOLERANCE_PX = 0.5;
const ASK_OPTIONS = [
  { label: "Ship behind a flag", recommended: true, description: "Turn it on for one project first" },
  { label: "Ship to everyone" },
  { label: "Wait a week" },
] as const;
/** Dictionary `questions.ask_recommended_badge`. */
const RECOMMENDED_WORD: Readonly<Record<BoardLocale, string>> = { "zh-CN": "推荐", en: "Recommended" };

it.each(["zh-CN", "en"] as const)(
  "#432 验收标准 4（选项，按 #646 U9 底部答题区同步）：选项行无边框且与选项区同宽，推荐项带「推荐」，选中项底色为 --color-bg-selected（%s）",
  async (locale) => {
    let askId = "";
    await withQuestionsBoard(locale, async (server) => {
      askId = await registerSeg5Question(server, issueHookToken(server, BETA), {
        source: "hook", kind: "ask_user",
        askUser: { items: [{ question: "Which rollout plan should we take?", multiSelect: false, allowFreeText: false, options: ASK_OPTIONS }] },
      });
    }, async ({ page }) => {
      const view = await openConversation(page, BETA);
      await view.getByTestId(`ask-user-dock-${askId}`).waitFor({ state: "visible" });
      await page.mouse.move(1279, 799);
      const optionIds = [...ASK_OPTIONS.keys()].map((index) => `ask-option-${askId}-0-${String(index)}`);
      const selectedBg = await readTokenColor(page, "--color-bg-selected");

      for (const optionId of optionIds) {
        const option = await measureOption(page, optionId, optionIds);
        expect(option.borderWidths, `${locale} 选项 ${optionId} 四边边框宽 0`).toEqual([0, 0, 0, 0]);
        expect(option.background, `${locale} 未选中选项 ${optionId} 背景透明`).toBe("rgba(0, 0, 0, 0)");
        expect(
          Math.abs(option.width - option.areaContentWidth),
          `${locale} 选项 ${optionId} 宽 ${String(option.width)}px 等于选项区宽 ${String(option.areaContentWidth)}px`,
        ).toBeLessThanOrEqual(WIDTH_TOLERANCE_PX);
      }

      const recommended = await measureOption(page, optionIds[0] ?? "", optionIds);
      expect(recommended.shownText, `${locale} 推荐项同一行里看得到「${RECOMMENDED_WORD[locale]}」`).toContain(RECOMMENDED_WORD[locale]);

      const secondId = optionIds[1] ?? "";
      await view.getByTestId(secondId).click();
      await page.mouse.move(1279, 799);
      const selectedOption = await measureOption(page, secondId, optionIds);
      expect(selectedOption.background, `${locale} 选中选项背景等于 --color-bg-selected`).toBe(selectedBg);
    });
  },
);
