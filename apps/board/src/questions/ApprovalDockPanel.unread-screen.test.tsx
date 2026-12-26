// @vitest-environment happy-dom
// #1588 画面没读到的卡：AI 问的话还在正文位置，只出现一次，底下照旧请人回终端答。
import { PendingQuestionSchema } from "@orca-board/contract";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { resolveApprovalExplanation, resolveApprovalManualNoticeText } from "./approval-readonly-reason.ts";
import { ApprovalDockPanel } from "./ApprovalDockPanel.tsx";

const SAID = "answer: 可以继续吗？ (先停下 · 继续)";

afterEach(cleanup);

it.each(["question", "permission"])("%s 卡没读到画面：正文还是 AI 问的话", (toolName) => {
  const question = PendingQuestionSchema.parse({
    id: "q:obs_unread_01", questionNumber: 3, source: "observed", answerableOnBoard: false,
    kind: "approval", agentId: "m1:t2", agentName: "手动助手", provider: "claude_code",
    machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111", projectName: "orca-board",
    isWorkerRole: false, askedAt: "2026-12-10T10:01:00.000Z",
    approval: { toolName, summary: "screen-unavailable", command: null, inputPreview: SAID, suggestions: [] },
  });
  if (question.approval === undefined) throw new Error("missing approval detail");
  render(
    <ApprovalDockPanel
      locale="zh-CN" question={question} detail={question.approval} isSubmitting={false} quotes={[]}
      onRemoveQuote={() => undefined} onSubmitAnswer={() => undefined} onOpenTerminal={() => undefined}
    />,
  );
  const panel = screen.getByTestId("approval-dock-q:obs_unread_01");
  const paragraphs = Array.from(panel.querySelectorAll("p"), (el) => el.textContent.trim()).filter((s) => s.length > 0);
  expect(paragraphs).toEqual([SAID, toolName === "question" ? "请在终端回答" : "请在终端批准或拒绝"]);
  expect(panel.querySelector("pre")).toBeNull();
});

it("只有没读到画面的卡拿带着的话当正文，空白的话不算", () => {
  const sentence = (reason: "screen-unavailable" | "pending", inputPreview: string | null): string =>
    resolveApprovalExplanation("zh-CN", { toolName: "question", summary: reason, command: null, inputPreview, suggestions: [] }, reason);
  expect(sentence("screen-unavailable", "  ")).toBe(sentence("screen-unavailable", null));
  expect(sentence("pending", SAID)).toBe(sentence("pending", null));
});

it("提问卡没写为什么只读，也叫人去终端回答，不写批准或拒绝", () => {
  const detail = { toolName: "question", summary: null, command: null, inputPreview: SAID, suggestions: [] };
  expect(resolveApprovalManualNoticeText("zh-CN", detail, null)).toBe("请在终端回答");
  expect(resolveApprovalManualNoticeText("en", detail, null)).toBe("Answer in terminal");
});
