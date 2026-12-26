import type { Route } from "playwright-core";
import { expect, it } from "vitest";
import {
  ALPHA,
  inboxWasEverShown,
  issueHookToken,
  openConversation,
  withQuestionsBoard,
  type BoardLocale,
} from "./board-conversation-questions-test-fixture.ts";
import { cancelSeg5Question, registerSeg5Question } from "./board-seg5-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #430 验收标准 6（答失败的提示）：在对话里点允许时，题刚好已被答掉 / 已撤回 / 后台出错，
// 对话里显示的提示文字跟集中答页现在显示的相同，中文、英文都查。
// 「已被答掉」「已撤回」由后台真实返回：答案到后台之前，先在后台把这道题答掉或撤回。

interface FailureCase {
  readonly label: string;
  readonly texts: Readonly<Record<BoardLocale, string>>;
  readonly beforeAnswerArrives: (route: Route, server: RunningServer, questionId: string) => Promise<void>;
}

const FAILURES: readonly FailureCase[] = [
  {
    label: "题已被答掉",
    texts: {
      "zh-CN": "这个问题已在别处回答，已为你刷新列表。",
      en: "This question was already answered elsewhere. The list has been refreshed.",
    },
    beforeAnswerArrives: async (route) => {
      await route.fetch();
      await route.continue();
    },
  },
  {
    label: "题已撤回",
    texts: {
      "zh-CN": "这个问题已被撤回或已在终端处理，已为你刷新列表。",
      en: "This question was withdrawn or handled in the terminal. The list has been refreshed.",
    },
    beforeAnswerArrives: async (route, server, questionId) => {
      await cancelSeg5Question(server, issueHookToken(server, ALPHA), questionId);
      await route.continue();
    },
  },
  {
    label: "后台出错",
    texts: {
      "zh-CN": "提交回答失败",
      en: "Failed to submit answer",
    },
    beforeAnswerArrives: async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ defined: false, status: 500, code: "INTERNAL_SERVER_ERROR", message: "Internal server error" }),
      });
    },
  },
];

const LOCALES: readonly BoardLocale[] = ["zh-CN", "en"];
const CASES = FAILURES.flatMap((failure) => LOCALES.map((locale) => ({ ...failure, locale })));

it.each(CASES)("#430 验收标准 6（答失败的提示）：$label（$locale）时对话里显示的提示跟集中答页的相同", async (failure) => {
  let questionId = "";
  await withQuestionsBoard(failure.locale, async (server) => {
    questionId = await registerSeg5Question(server, issueHookToken(server, ALPHA), {
      source: "hook",
      kind: "approval",
      approval: { toolName: "Bash", summary: "Rotate the build cache", command: "pnpm run cache:rotate", inputPreview: null, suggestions: [] },
    });
  }, async ({ page, server }) => {
    const view = await openConversation(page, ALPHA);
    const dock = view.getByTestId(`approval-dock-${questionId}`);
    await dock.waitFor({ state: "visible" });
    const answerPath = `/api/questions/${questionId}/answer`;
    await page.route((url) => decodeURIComponent(url.pathname) === answerPath, async (route) => {
      await failure.beforeAnswerArrives(route, server, questionId);
    });
    await dock.getByTestId(`question-allow-once-${questionId}`).click();

    await view.getByText(failure.texts[failure.locale]).waitFor({ state: "visible" });
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      const box = await view.getByTestId("questions-feedback-dismiss").boundingBox();
      expect(Math.min(box?.width ?? 0, box?.height ?? 0), `${String(width)} 宽时「知道了」的短边`).toBeGreaterThanOrEqual(43.5);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await inboxWasEverShown(page), "集中答页从打开看板起一次都没出现过").toBe(false);
    expect(await page.getByTestId(`agent-row-${ALPHA.agentId}`).getAttribute("aria-selected"), "还停在甲的对话页").toBe("true");
  });
});
