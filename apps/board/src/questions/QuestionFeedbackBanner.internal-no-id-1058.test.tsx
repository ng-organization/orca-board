// @vitest-environment happy-dom
import { AgentIdSchema, QuestionIdSchema } from "@orca-board/contract";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { QuestionFeedbackBanner } from "./QuestionFeedbackBanner.tsx";

// 验收打回 #1058 AC-4：答题提交接口返回未预期的 INTERNAL_ERROR 时，横幅要写明是「提交回答」这一步失败，错误编号「若有」才显示。
// 后台目前还不会在 INTERNAL_ERROR 里带 #1022 的 params.errorId（#1022 未完成），所以交办人今天实际碰到的正是没带编号的
// 这一种：横幅不能退回无步骤说明的笼统旧文案「内部发生未预期错误。」。看板上只有提交答案会写这条错误反馈。

const OLD_GENERIC = { "zh-CN": "内部发生未预期错误。", en: "An unexpected internal error occurred." } as const;
const STEP = { "zh-CN": /提交|回答|作答|答题/u, en: /submit|answer/iu } as const;

afterEach(() => {
  cleanup();
});

it.each(["zh-CN", "en"] as const)("#1058 AC-4（打回）：提交回答返回不带错误编号的 INTERNAL_ERROR，%s 横幅仍写明是提交回答这一步失败，不是笼统旧文案", (locale) => {
  render(
    <QuestionFeedbackBanner
      locale={locale}
      feedback={{
        kind: "error",
        questionId: QuestionIdSchema.parse("q:obs_m1_t1"),
        agentId: AgentIdSchema.parse("m1:t1"),
        errorCode: "INTERNAL_ERROR",
      }}
      onDismiss={() => undefined}
    />,
  );
  const banner = screen.getByTestId("questions-feedback-banner");
  const dismiss = within(banner).getByTestId("questions-feedback-dismiss").textContent;
  const message = banner.textContent.replace(dismiss, "").trim();
  expect(message, "不退回无步骤说明的笼统旧文案").not.toBe(OLD_GENERIC[locale]);
  expect(message, "写明是提交回答这一步失败").toMatch(STEP[locale]);
});
