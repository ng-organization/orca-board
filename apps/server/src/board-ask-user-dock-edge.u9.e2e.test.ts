import {
  ListQuestionsOutputSchema,
  type ListQuestionsOutput,
  type PendingQuestion,
} from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  ALPHA,
  issueHookToken,
  openConversation,
  recordAnswerPosts,
  withQuestionsBoard,
} from "./board-conversation-questions-test-fixture.ts";
import { openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { registerSeg5Question, waitSeg5QuestionOnce } from "./board-seg5-test-fixture.ts";

// #646 U9 验收测试（单选「其他」自由输入互斥提交 + 手机 390×844 键盘弹起时「其他」输入框可见；
// 手动起的 AI answerableOnBoard: false 只读题目与选项、无提交按钮、显示去终端回答的提示与「看终端画面」切入只读终端）。
const MOBILE = { width: 390, height: 844 } as const;
const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;
const KEYBOARD_HEIGHT = 520;

const SINGLE_QUESTION_TEXT = "这次缓存清理策略选哪一种？";
const SINGLE_OPT_REC = "只清过期索引";
const SINGLE_OPT_ALL = "清空整个缓存目录";
const SINGLE_OTHER_TEXT = "先保留最近三天索引，其余全部清理";

const SINGLE_ASK = {
  source: "hook",
  kind: "ask_user",
  askUser: {
    items: [
      {
        question: SINGLE_QUESTION_TEXT,
        multiSelect: false,
        allowFreeText: true,
        options: [
          { label: SINGLE_OPT_REC, recommended: true },
          { label: SINGLE_OPT_ALL },
        ],
      },
    ],
  },
} as const;

const MANUAL_QUESTION_TEXT = "发布脚本执行前，需要跳过哪一项检查？";
const MANUAL_OPT_REC = "不跳过，全部运行";
const MANUAL_OPT_FAST = "只跳过构建产物校验";

const InputVisibilitySchema = z.object({
  found: z.boolean(),
  top: z.number(),
  bottom: z.number(),
  fontSize: z.number(),
  shellHeight: z.number(),
  scrollY: z.number(),
});

const ManualOptionInspectSchema = z.object({
  found: z.boolean(),
  hasRecommended: z.boolean(),
  interactive: z.boolean(),
  selected: z.boolean(),
});

const INSPECT_OTHER_INPUT_JS = `(() => {
  const view = document.querySelector('[data-testid="conversation-view"]');
  const shell = document.querySelector(".board-shell");
  if (!view || !shell) return { found: false, top: -1, bottom: -1, fontSize: 0, shellHeight: 0, scrollY: window.scrollY };
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none"; };
  const input = Array.from(view.querySelectorAll('input[type="text"], input:not([type]), textarea')).find(visible) ?? null;
  const sr = shell.getBoundingClientRect();
  if (!input) return { found: false, top: -1, bottom: -1, fontSize: 0, shellHeight: sr.height, scrollY: window.scrollY };
  const r = input.getBoundingClientRect();
  return { found: true, top: r.top, bottom: r.bottom, fontSize: parseFloat(getComputedStyle(input).fontSize) || 0, shellHeight: sr.height, scrollY: window.scrollY };
})()`;

const INSPECT_MANUAL_OPTION_JS = `((label) => {
  const view = document.querySelector('[data-testid="conversation-view"]');
  if (!view) return { found: false, hasRecommended: false, interactive: false, selected: false };
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none"; };
  const norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
  const hits = Array.from(view.querySelectorAll("*")).filter((el) => visible(el) && norm(el.textContent).includes(label));
  const leaf = hits.filter((el) => !hits.some((other) => other !== el && el.contains(other)))[0] ?? null;
  if (!leaf) return { found: false, hasRecommended: false, interactive: false, selected: false };
  const row = leaf.closest('label, button, [role="radio"], [role="checkbox"], [role="option"], li') ?? leaf.parentElement;
  if (!row) return { found: false, hasRecommended: false, interactive: false, selected: false };
  const controls = [row, ...Array.from(row.querySelectorAll('button, input, [role="radio"], [role="checkbox"], [role="option"]'))]
    .filter((el) => el.matches('button, input, [role="radio"], [role="checkbox"], [role="option"]'));
  const interactive = controls.some((ctrl) => {
    if (ctrl instanceof HTMLButtonElement || ctrl instanceof HTMLInputElement) return !ctrl.disabled;
    return ctrl.getAttribute("aria-disabled") !== "true";
  });
  const input = row.querySelector('input[type="radio"], input[type="checkbox"]');
  const inputChecked = input instanceof HTMLInputElement ? input.checked : false;
  const ariaSelected = row.getAttribute("aria-checked") === "true" || row.getAttribute("aria-pressed") === "true";
  return { found: true, hasRecommended: norm(row.textContent).includes("推荐"), interactive, selected: inputChecked || ariaSelected };
})`;

async function setMobileWithSafeArea(page: Page): Promise<void> {
  await page.setViewportSize({ ...MOBILE });
  await page.evaluate(`(() => {
    document.documentElement.style.setProperty("--space-safe-top", "${String(SAFE_TOP_PX)}px");
    document.documentElement.style.setProperty("--space-safe-bottom", "${String(SAFE_BOTTOM_PX)}px");
  })()`);
  await settleFrames(page);
}

async function setVisualViewport(
  page: Page,
  options: { readonly height: number; readonly offsetTop: number; readonly emitEvents: boolean },
): Promise<void> {
  await page.evaluate(`(() => {
    const vv = window.visualViewport;
    if (vv === null || vv === undefined) throw new Error("missing window.visualViewport");
    let st = window.__orcaU9VvState;
    if (st === undefined) {
      st = { height: window.innerHeight, offsetTop: 0 };
      window.__orcaU9VvState = st;
      Object.defineProperty(vv, "height", { configurable: true, get: () => st.height });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => st.offsetTop });
      Object.defineProperty(vv, "pageTop", { configurable: true, get: () => st.offsetTop });
    }
    st.height = ${String(options.height)};
    st.offsetTop = ${String(options.offsetTop)};
    if (${options.emitEvents ? "true" : "false"}) {
      vv.dispatchEvent(new Event("resize"));
      vv.dispatchEvent(new Event("scroll"));
    }
  })()`);
  await settleFrames(page);
}

async function readOtherInputGeometry(page: Page): Promise<z.infer<typeof InputVisibilitySchema>> {
  await settleFrames(page);
  return InputVisibilitySchema.parse(await page.evaluate(INSPECT_OTHER_INPUT_JS));
}

function appendObservedAskUserForAlpha(base: ListQuestionsOutput): ListQuestionsOutput {
  const sample = base.questions[0];
  const observed: PendingQuestion = {
    id: "q:obs_m1_t1",
    questionNumber: base.totalCount + 1,
    source: "observed",
    answerableOnBoard: false,
    kind: "ask_user",
    agentId: ALPHA.agentId,
    agentName: ALPHA.name,
    provider: "claude_code",
    machineCode: "m1",
    machineLabel: sample?.machineLabel ?? null,
    projectId: sample?.projectId ?? null,
    projectName: sample?.projectName ?? null,
    isWorkerRole: false,
    askedAt: "2026-12-10T08:01:00.000Z",
    askUser: {
      items: [
        {
          question: MANUAL_QUESTION_TEXT,
          multiSelect: false,
          allowFreeText: true,
          options: [
            { label: MANUAL_OPT_REC, recommended: true },
            { label: MANUAL_OPT_FAST },
          ],
        },
      ],
    },
  };
  const nextQuestions = [...base.questions, observed];
  const groups = base.groups.length > 0
    ? base.groups.map((g, idx) => (idx === 0 ? { ...g, questions: [...g.questions, observed] } : g))
    : [{ projectId: observed.projectId, projectName: observed.projectName, oldestAskedAt: observed.askedAt, questions: [observed] }];
  return ListQuestionsOutputSchema.parse({ serverTime: base.serverTime, totalCount: nextQuestions.length, questions: nextQuestions, groups });
}

function getOtherTextInput(view: Locator): Locator {
  return view.locator('input[type="text"], input:not([type]), textarea').filter({ visible: true }).first();
}

it("#646 U9 验收 3（单选「其他」自由输入互斥提交 & 手机 390×844 键盘弹起时「其他」输入框仍完整在可见区）", async () => {
  let questionId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    questionId = await registerSeg5Question(server, issueHookToken(server, ALPHA), SINGLE_ASK);
  }, async ({ page, server }) => {
    const posts = recordAnswerPosts(page);
    await setMobileWithSafeArea(page);
    await openAgentConversation(page, ALPHA.agentId);
    const view = page.getByTestId("conversation-view");
    await view.getByText(SINGLE_QUESTION_TEXT, { exact: true }).waitFor({ state: "visible" });
    expect(await page.getByTestId("composer-textarea").filter({ visible: true }).count(), "单选答题时输入框被替换").toBe(0);
    expect(await view.locator('[data-testid^="question-card-"]').count(), "对话流内无旧问题卡片").toBe(0);

    await view.getByText(SINGLE_OPT_REC, { exact: true }).click();
    const otherInput = getOtherTextInput(view);
    await otherInput.waitFor({ state: "visible" });
    await otherInput.click();
    await setVisualViewport(page, { height: KEYBOARD_HEIGHT, offsetTop: 0, emitEvents: true });

    const openGeo = await readOtherInputGeometry(page);
    expect(openGeo.found, "键盘弹起时「其他」输入框仍可见").toBe(true);
    expect(openGeo.fontSize, "「其他」输入框字号 ≥ 16px").toBeGreaterThanOrEqual(15.9);
    expect(openGeo.top, `键盘弹起时「其他」顶边 (${openGeo.top.toFixed(1)}px) ≥ 0`).toBeGreaterThanOrEqual(0);
    expect(openGeo.bottom, `键盘弹起时「其他」底边 (${openGeo.bottom.toFixed(1)}px) ≤ 520px`).toBeLessThanOrEqual(KEYBOARD_HEIGHT);

    await otherInput.fill(SINGLE_OTHER_TEXT);
    const typedGeo = await readOtherInputGeometry(page);
    expect(typedGeo.top, "打字后「其他」顶边仍在可见区").toBeGreaterThanOrEqual(0);
    expect(typedGeo.bottom, "打字后「其他」底边仍在可见区").toBeLessThanOrEqual(KEYBOARD_HEIGHT);

    await page.evaluate("if (document.activeElement instanceof HTMLElement) document.activeElement.blur()");
    await setVisualViewport(page, { height: MOBILE.height, offsetTop: 0, emitEvents: true });
    const closedGeo = await readOtherInputGeometry(page);
    expect(Math.abs(closedGeo.shellHeight - MOBILE.height), "键盘收起后外壳高度恢复 844px").toBeLessThanOrEqual(2);
    expect(closedGeo.scrollY, "键盘收起后页面 scrollY 归零").toBeLessThanOrEqual(1);

    const hookWait = waitSeg5QuestionOnce(server, issueHookToken(server, ALPHA), questionId);
    await view.getByRole("button", { name: /^提交(?:回答)?$/u }).click();
    const expectedAnswer = {
      kind: "ask_user",
      answers: [{ question: SINGLE_QUESTION_TEXT, selectedLabels: [], freeText: SINGLE_OTHER_TEXT }],
    };
    expect(await hookWait, "单选填「其他」提交后服务端收到 selectedLabels: [] 与 freeText").toMatchObject({ status: "answered", answer: expectedAnswer });
    expect(posts, "前端按单选互斥规则仅提交 freeText").toEqual([{ questionId, body: { answer: expectedAnswer } }]);
    await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
  });
});

async function assertManualOptionsReadOnly(page: Page, view: Locator): Promise<void> {
  for (const optLabel of [MANUAL_OPT_REC, MANUAL_OPT_FAST]) {
    const before = ManualOptionInspectSchema.parse(await page.evaluate(`${INSPECT_MANUAL_OPTION_JS}(${JSON.stringify(optLabel)})`));
    expect(before.found, `手动 AI 底部答题区照样显示选项「${optLabel}」`).toBe(true);
    expect(before.interactive, `手动 AI 选项「${optLabel}」不可选（只读/禁用）`).toBe(false);
    await view.getByText(optLabel, { exact: true }).click({ force: true });
    const after = ManualOptionInspectSchema.parse(await page.evaluate(`${INSPECT_MANUAL_OPTION_JS}(${JSON.stringify(optLabel)})`));
    expect(after.selected, `点击手动 AI 选项「${optLabel}」不会进入选中状态`).toBe(false);
  }
  const recState = ManualOptionInspectSchema.parse(await page.evaluate(`${INSPECT_MANUAL_OPTION_JS}(${JSON.stringify(MANUAL_OPT_REC)})`));
  expect(recState.hasRecommended, "手动 AI 推荐项照样显示「推荐」小标").toBe(true);
}

it("#646 U9 验收 4（手动起的 AI answerableOnBoard: false：底部答题区照显题目与选项但不可选、无提交按钮、显示去终端回答的提示与「看终端画面」切入只读终端）", async () => {
  await withQuestionsBoard("zh-CN", () => Promise.resolve(), async ({ page }) => {
    const posts = recordAnswerPosts(page);
    await page.route((url) => url.pathname === "/api/questions", async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      const upstream = await route.fetch();
      const parsed = ListQuestionsOutputSchema.parse(await upstream.json());
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(appendObservedAskUserForAlpha(parsed)) });
    });
    await Promise.all([
      page.waitForResponse((res) => new URL(res.url()).pathname === "/api/questions" && res.ok()),
      page.reload(),
    ]);
    await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible" });

    const view = await openConversation(page, ALPHA);
    await view.getByText(MANUAL_QUESTION_TEXT, { exact: true }).waitFor({ state: "visible" });
    expect(await view.getByTestId("terminal-screen-view").count(), "点击前尚未进入终端画面").toBe(0);
    expect(await page.getByTestId("composer-textarea").filter({ visible: true }).count(), "手动 AI 底部答题区占输入框位置").toBe(0);
    expect(await view.locator('[data-testid^="question-card-"]').count(), "手动 AI 对话流内无旧问题卡片").toBe(0);
    expect(await view.getByTestId("conversation-questions").count(), "手动 AI conversation-questions 无提问卡片").toBe(0);

    await assertManualOptionsReadOnly(page, view);
    expect(await view.locator('input[type="text"]:enabled, input:not([type]):enabled, textarea:enabled').filter({ visible: true }).count(), "手动 AI 不提供可编辑自由输入框").toBe(0);
    expect(await view.getByRole("button", { name: /^(?:提交(?:回答)?|下一题)$/u }).count(), "手动 AI 不显示提交作答按钮").toBe(0);
    expect(await view.getByText(/终端.*回答/u).isVisible(), "手动 AI 的提问卡叫人去终端回答，不写批准或拒绝").toBe(true);

    const terminalBtn = view.getByRole("button", { name: "看终端画面" });
    expect(await terminalBtn.isVisible(), "手动 AI 显示「看终端画面」按钮").toBe(true);
    await terminalBtn.click();
    await view.getByTestId("terminal-screen-view").waitFor({ state: "visible" });
    expect(await view.getByTestId("terminal-live-screen").getAttribute("aria-readonly"), "点击「看终端画面」后切入可输入终端画面").toBeNull();
    expect(await view.getByTestId("terminal-input-proxy").count(), "终端画面挂载输入代理").toBe(1);
    expect(posts, "手动 AI 过程未向后台提交作答请求").toEqual([]);
  });
});
