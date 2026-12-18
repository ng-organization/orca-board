import {
  ListQuestionsOutputSchema,
  type ListQuestionsOutput,
  type PendingQuestion,
} from "@orca-board/contract";
import type { Page, Route } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  ALPHA,
  MANUAL,
  issueHookToken,
  openConversation,
  withQuestionsBoard,
} from "./board-conversation-questions-test-fixture.ts";
import { cancelSeg5Question, registerSeg5Question } from "./board-seg5-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #645 U8 验收测试（手动起的 AI answerableOnBoard: false 批准区与「看终端画面」、反馈细条与珊瑚红出错细条及「知道了」关闭）：
// 不测 U9（ask_user）和 U18（login）。
const MANUAL_CMD = "pnpm run release:dry-run";
const MANUAL_SUGGESTION_LABEL = "以后都允许运行 pnpm run release:dry-run";
const MANUAL_NOTICE_TEXT = "这个 AI 不是用 orca run 起的，请回终端答";

const StripMetricsSchema = z.object({
  found: z.boolean(),
  stripTop: z.number(),
  stripBottom: z.number(),
  stripHeight: z.number(),
  bottomAreaTop: z.number(),
  headerBottom: z.number(),
  isCoralText: z.boolean(),
  hasCoralSurfaceOrBorder: z.boolean(),
});
type StripMetrics = z.infer<typeof StripMetricsSchema>;

interface FeedbackFailureCase {
  readonly label: string;
  readonly isError: boolean;
  readonly messagePattern: RegExp;
  readonly beforeAnswerArrives: (route: Route, server: RunningServer, questionId: string) => Promise<void>;
}

const FEEDBACK_CASES: readonly FeedbackFailureCase[] = [
  {
    label: "已撤回（cancelled）",
    isError: false,
    messagePattern: /已撤回|已被撤回/u,
    beforeAnswerArrives: async (route, server, questionId) => {
      await cancelSeg5Question(server, issueHookToken(server, ALPHA), questionId);
      await route.continue();
    },
  },
  {
    label: "已被答过（QUESTION_ALREADY_RESOLVED answered）",
    isError: false,
    messagePattern: /已在别处回答|已被答过/u,
    beforeAnswerArrives: async (route) => {
      await route.fetch();
      await route.continue();
    },
  },
  {
    label: "提交出错（500）",
    isError: true,
    messagePattern: /内部发生未预期错误|出错|失败/u,
    beforeAnswerArrives: async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ defined: false, status: 500, code: "INTERNAL_SERVER_ERROR", message: "Internal server error" }),
      });
    },
  },
];

const READ_FEEDBACK_STRIP_JS = `((patternSource, expectErrorDock) => {
  const view = document.querySelector('[data-testid="conversation-view"]');
  const header = view?.querySelector("header") ?? null;
  if (!view || !header) throw new Error("missing conversation view or header");
  const blocks = view.querySelector('[data-testid="conversation-blocks"]');
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none"; };
  const norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
  const re = new RegExp(patternSource, "u");
  const empty = { found: false, stripTop: 0, stripBottom: 0, stripHeight: 0, bottomAreaTop: 0, headerBottom: 0, isCoralText: false, hasCoralSurfaceOrBorder: false };
  const dismissBtn = Array.from(view.querySelectorAll('button, [role="button"]')).find((b) => visible(b) && norm(b.textContent) === "知道了") ?? null;
  if (!dismissBtn) return empty;
  let strip = dismissBtn.parentElement;
  while (strip !== null && strip !== view && !re.test(norm(strip.textContent))) strip = strip.parentElement;
  if (!strip || strip === view || strip.contains(header) || (blocks && strip.contains(blocks))) return empty;
  const bottomAnchor = expectErrorDock
    ? Array.from(view.querySelectorAll('button, [role="button"]')).find((b) => visible(b) && norm(b.textContent) === "允许这一次") ?? null
    : document.querySelector('[data-testid="composer-textarea"]');
  if (!bottomAnchor) throw new Error("missing bottom area anchor");
  let bottomBox = bottomAnchor;
  for (let cur = bottomAnchor; cur !== null && cur !== view; cur = cur.parentElement) {
    if (cur.contains(strip)) break;
    bottomBox = cur;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 1; canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const toRgba = (c) => {
    if (!ctx || !c || c === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
    ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
  };
  const blend = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
  const textEls = Array.from(strip.querySelectorAll("*")).filter((el) => visible(el) && !dismissBtn.contains(el) && re.test(norm(el.textContent)));
  const textLeaf = textEls.filter((el) => !textEls.some((o) => o !== el && el.contains(o)))[0] ?? strip;
  const tc = toRgba(getComputedStyle(textLeaf).color);
  const isCoralText = tc.a > 0.2 && tc.r >= 180 && (tc.r - tc.g) >= 35 && (tc.r - tc.b) >= 35;
  const st = getComputedStyle(strip), bgC = toRgba(st.backgroundColor);
  const renderedBg = bgC.a > 0.01 ? blend(bgC, { r: 16, g: 17, b: 20, a: 1 }) : { r: 16, g: 17, b: 20, a: 1 };
  const hasCoralBg = bgC.a > 0.01 && (renderedBg.r - renderedBg.g) >= 8 && (renderedBg.r - renderedBg.b) >= 8;
  const hasCoralBorder = ["Top", "Right", "Bottom", "Left"].some((side) => {
    if (parseFloat(st["border" + side + "Width"]) <= 0 || st["border" + side + "Style"] === "none") return false;
    const bc = toRgba(st["border" + side + "Color"]);
    return bc.a > 0.05 && (bc.r - bc.g) >= 12 && (bc.r - bc.b) >= 12;
  });
  const sr = strip.getBoundingClientRect();
  return {
    found: true, stripTop: sr.top, stripBottom: sr.bottom, stripHeight: sr.height,
    bottomAreaTop: bottomBox.getBoundingClientRect().top, headerBottom: header.getBoundingClientRect().bottom,
    isCoralText, hasCoralSurfaceOrBorder: hasCoralBg || hasCoralBorder,
  };
})`;

function appendObservedApprovalForAlpha(base: ListQuestionsOutput): ListQuestionsOutput {
  const sample = base.questions[0];
  const observed: PendingQuestion = {
    id: "q:obs_m1_t1",
    questionNumber: base.totalCount + 1,
    source: "observed",
    answerableOnBoard: false,
    kind: "approval",
    agentId: ALPHA.agentId,
    agentName: ALPHA.name,
    provider: "claude_code",
    machineCode: "m1",
    machineLabel: sample?.machineLabel ?? null,
    projectId: sample?.projectId ?? null,
    projectName: sample?.projectName ?? null,
    isWorkerRole: false,
    askedAt: "2026-12-10T08:01:00.000Z",
    approval: {
      toolName: "Bash",
      summary: "等待终端批准执行发布演练命令。",
      command: MANUAL_CMD,
      inputPreview: null,
      suggestions: [
        {
          index: 0,
          label: MANUAL_SUGGESTION_LABEL,
          destination: "session",
          payload: {
            type: "addRules",
            rules: [{ toolName: "Bash", ruleContent: MANUAL_CMD }],
            behavior: "allow",
            destination: "session",
          },
        },
      ],
    },
  };
  const nextQuestions = [...base.questions, observed];
  const groups = base.groups.length > 0
    ? base.groups.map((g, idx) => (idx === 0 ? { ...g, questions: [...g.questions, observed] } : g))
    : [{ projectId: observed.projectId, projectName: observed.projectName, oldestAskedAt: observed.askedAt, questions: [observed] }];
  return ListQuestionsOutputSchema.parse({
    serverTime: base.serverTime,
    totalCount: nextQuestions.length,
    questions: nextQuestions,
    groups,
  });
}

async function readFeedbackStripMetrics(page: Page, patternSource: string, expectErrorDock: boolean): Promise<StripMetrics> {
  await settleFrames(page);
  return StripMetricsSchema.parse(
    await page.evaluate(`${READ_FEEDBACK_STRIP_JS}(${JSON.stringify(patternSource)}, ${JSON.stringify(expectErrorDock)})`),
  );
}

it("#645 U8 验收 4（手动起的 AI answerableOnBoard: false：占输入框位置、照显命令与只读建议、无允许拒绝按钮、点「看终端画面」打开只读终端）", async () => {
  await withQuestionsBoard("zh-CN", () => Promise.resolve(), async ({ page }) => {
    await page.route((url) => url.pathname === "/api/questions", async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      const upstream = await route.fetch();
      const parsed = ListQuestionsOutputSchema.parse(await upstream.json());
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(appendObservedApprovalForAlpha(parsed)) });
    });
    await Promise.all([
      page.waitForResponse((res) => new URL(res.url()).pathname === "/api/questions" && res.ok()),
      page.reload(),
    ]);
    await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible" });

    // 先查真实后台处于 waiting/permission 的手动 AI：同样占输入框位置且不再叠挂旧 composer-lock-banner
    const manualView = await openConversation(page, MANUAL);
    await manualView.getByText(MANUAL_NOTICE_TEXT).waitFor({ state: "visible", timeout: 1_500 });
    expect(await page.getByTestId("composer-textarea").filter({ visible: true }).count(), "真实手动 AI 不显示输入框").toBe(0);
    expect(await manualView.locator('[data-testid^="question-card-"]').count(), "真实手动 AI 不放旧批准卡片").toBe(0);
    expect(await manualView.getByTestId("composer-lock-banner").count(), "真实手动 AI 不再叠挂旧 composer-lock-banner").toBe(0);
    expect(await manualView.getByRole("button", { name: "允许这一次", exact: true }).count(), "真实手动 AI 无允许按钮").toBe(0);
    expect(await manualView.getByRole("button", { name: "拒绝", exact: true }).count(), "真实手动 AI 无拒绝按钮").toBe(0);
    expect(await manualView.getByRole("button", { name: "看终端画面" }).isVisible(), "真实手动 AI 显示「看终端画面」按钮").toBe(true);

    // 再查带完整对话、命令原文与只读建议的手动 AI：验证命令、只读建议与点击「看终端画面」切换至只读终端
    const alphaView = await openConversation(page, ALPHA);
    await alphaView.getByText(MANUAL_NOTICE_TEXT).waitFor({ state: "visible" });
    expect(await alphaView.getByTestId("terminal-screen-view").count(), "点击前尚未进入终端画面").toBe(0);
    expect(await page.getByTestId("composer-textarea").filter({ visible: true }).count(), "手动 AI 占输入框位置、找不到输入框").toBe(0);
    expect(await alphaView.locator('[data-testid^="question-card-"]').count(), "手动 AI 对话流里无旧批准卡片").toBe(0);
    expect(await alphaView.getByText(MANUAL_CMD, { exact: true }).isVisible(), "命令原文照显示").toBe(true);
    expect(await alphaView.getByText(MANUAL_SUGGESTION_LABEL).isVisible(), "只读建议照显示").toBe(true);
    expect(await alphaView.getByRole("button", { name: "允许这一次", exact: true }).count(), "没有「允许这一次」按钮").toBe(0);
    expect(await alphaView.getByRole("button", { name: "拒绝", exact: true }).count(), "没有「拒绝」按钮").toBe(0);
    expect(await alphaView.getByRole("button", { name: /允许并应用/u }).count(), "只读建议不是可点的允许按钮").toBe(0);

    await alphaView.getByRole("button", { name: "看终端画面" }).click();
    await alphaView.getByTestId("terminal-screen-view").waitFor({ state: "visible" });
    expect(await alphaView.getByTestId("terminal-live-screen").getAttribute("aria-readonly"), "打开的是只读终端画面").toBe("true");
  });
});

it.each(FEEDBACK_CASES)("#645 U8 验收 5（反馈细条与出错细条）：$label 时在底部区域上方出现细条并可点「知道了」关闭", async (failure) => {
  let questionId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    questionId = await registerSeg5Question(server, issueHookToken(server, ALPHA), {
      source: "hook", kind: "approval",
      approval: { toolName: "Bash", summary: "Rotate build cache", command: "pnpm run cache:rotate", inputPreview: null, suggestions: [] },
    });
  }, async ({ page, server }) => {
    const view = await openConversation(page, ALPHA);
    const allowBtn = view.getByRole("button", { name: "允许这一次", exact: true });
    await allowBtn.waitFor({ state: "visible" });
    expect(await page.getByTestId("composer-textarea").filter({ visible: true }).count(), "提交前批准区占输入框位置").toBe(0);
    expect(await view.locator('[data-testid^="question-card-"]').count(), "提交前对话流里无旧批准卡片").toBe(0);

    const answerPath = `/api/questions/${questionId}/answer`;
    await page.route((url) => decodeURIComponent(url.pathname) === answerPath, async (route) => {
      await failure.beforeAnswerArrives(route, server, questionId);
    });
    await allowBtn.click();

    const dismissBtn = view.getByRole("button", { name: "知道了", exact: true });
    await dismissBtn.waitFor({ state: "visible" });
    const metrics = await readFeedbackStripMetrics(page, failure.messagePattern.source, failure.isError);
    expect(metrics.found, `${failure.label} 应显示带「知道了」按钮的反馈细条`).toBe(true);
    expect(metrics.stripTop, "细条在页头下方").toBeGreaterThanOrEqual(metrics.headerBottom - 1);
    expect(metrics.stripBottom, "细条位于底部区域上方").toBeLessThanOrEqual(metrics.bottomAreaTop + 4);
    expect(metrics.stripHeight, "反馈呈现为细条而非大卡片").toBeLessThanOrEqual(96);
    expect(metrics.isCoralText === failure.isError || !failure.isError, "提交出错时细条文字为珊瑚红").toBe(true);
    expect(metrics.hasCoralSurfaceOrBorder === failure.isError || !failure.isError, "提交出错时细条具有珊瑚红底色或边框").toBe(true);

    await dismissBtn.click();
    await dismissBtn.waitFor({ state: "detached" });
    expect(await view.getByText(failure.messagePattern).count(), "点击「知道了」后细条消失").toBe(0);
  });
});
