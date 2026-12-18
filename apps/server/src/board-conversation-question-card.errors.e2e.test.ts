import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { readTokenColor } from "./board-shell-test-fixture.ts";
import { listErrorNotice, measureNotice, reloadWithQuestionList } from "./board-conversation-question-card-test-fixture.ts";
import {
  ALPHA,
  MANUAL,
  issueHookToken,
  openConversation,
  withQuestionsBoard,
} from "./board-conversation-questions-test-fixture.ts";
import { registerSeg5Question } from "./board-seg5-test-fixture.ts";

// #432 验收标准 4（出错提示），按 #645 U8（补画 7-3）同步：
// 问题列表拉取报错（questions-error-banner）与提交答案报错（questions-feedback-banner）
// 统一呈现为底部区域上方的珊瑚红细条（--color-danger-bg 底色、--color-danger-fg 文字），带「知道了」关闭按钮。
interface FailureCase {
  readonly label: string;
  readonly noticeTestId: string;
  readonly fail: (page: Page, approvalId: string) => Promise<void>;
}

const FAILURES: readonly FailureCase[] = [
  {
    label: "题目列表拉不下来",
    noticeTestId: "questions-error-banner",
    fail: async (page) => {
      await reloadWithQuestionList(page, "network_down");
      await openConversation(page, MANUAL);
      await listErrorNotice(page).waitFor({ state: "visible" });
    },
  },
  {
    label: "提交答案失败",
    noticeTestId: "questions-feedback-banner",
    fail: async (page, approvalId) => {
      const view = await openConversation(page, ALPHA);
      const dock = view.getByTestId(`approval-dock-${approvalId}`);
      await dock.waitFor({ state: "visible" });
      const answerPath = `/api/questions/${approvalId}/answer`;
      await page.route((url) => decodeURIComponent(url.pathname) === answerPath, (route) => route.abort("failed"));
      await dock.getByTestId(`question-allow-once-${approvalId}`).click();
      await view.getByTestId("questions-feedback-banner").waitFor({ state: "visible" });
    },
  },
];

it.each(FAILURES)("#432 验收标准 4（出错提示，按 #645 U8 珊瑚红细条同步）：$label 时，底部上方细条文字为 --color-danger-fg、带珊瑚红底色与「知道了」按钮", async (failure) => {
  let approvalId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    approvalId = await registerSeg5Question(server, issueHookToken(server, ALPHA), {
      source: "hook", kind: "approval",
      approval: { toolName: "Bash", summary: "Rotate the build cache", command: "pnpm run cache:rotate", inputPreview: null, suggestions: [] },
    });
  }, async ({ page }) => {
    await failure.fail(page, approvalId);
    await page.mouse.move(1279, 799);
    const dangerFg = await readTokenColor(page, "--color-danger-fg");
    const dangerBg = await readTokenColor(page, "--color-danger-bg");
    const notice = await measureNotice(page, failure.noticeTestId);
    const ownText = notice.pieces.filter((piece) => !piece.inButton);
    const message = ownText.filter((piece) => piece.text.trim() !== "");

    expect(message.length, "提示有文字").toBeGreaterThan(0);
    expect(message.map((piece) => piece.color), "提示文字颜色等于 --color-danger-fg").toEqual(message.map(() => dangerFg));
    expect(notice.painted.some((entry) => entry.includes(dangerBg)), "提示绘制 --color-danger-bg 珊瑚红底色").toBe(true);
    expect(
      await page.getByTestId("conversation-view").getByTestId(failure.noticeTestId).getByRole("button", { name: "知道了", exact: true }).isVisible(),
      "细条带「知道了」按钮",
    ).toBe(true);
  });
});
