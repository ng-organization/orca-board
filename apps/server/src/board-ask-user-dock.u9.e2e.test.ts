import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { ALPHA, issueHookToken, openConversation, recordAnswerPosts, withQuestionsBoard } from "./board-conversation-questions-test-fixture.ts";
import { openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { registerSeg5Question, waitSeg5QuestionOnce } from "./board-seg5-test-fixture.ts";

// #646 U9 验收测试（底部就地答题替换输入框、390×844 安全区布局几何、桌面端无横向溢出、
// 两题单选+多选切换/草稿保留/推荐小标/其他输入与服务端 payload 一致）。
const MOBILE = { width: 390, height: 844 } as const;
const DESKTOP = { width: 1280, height: 800 } as const;
const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;

const Q1_TEXT = "工单页打开以后，默认怎么刷新数据？";
const Q1_OPT_REC = "进页面拉一次，支持下拉刷新";
const Q1_OPT_AUTO = "每 60 秒在后台自动刷新";
const Q1_OPT_MANUAL = "只在点刷新按钮时才拉取";

const Q2_TEXT = "CI 页出问题时，哪些情况要在左栏入口亮小点？";
const Q2_OPT_REC = "主分支工作流跑失败";
const Q2_OPT_OFFLINE = "自托管机器掉线";
const Q2_OPT_QUEUE = "排队超过 10 分钟还没跑上";
const Q2_OTHER_TEXT = "发布流水线超时";

const TWO_QUESTIONS_ASK = {
  source: "hook",
  kind: "ask_user",
  askUser: {
    items: [
      {
        question: Q1_TEXT, multiSelect: false, allowFreeText: true,
        options: [{ label: Q1_OPT_REC, recommended: true }, { label: Q1_OPT_AUTO }, { label: Q1_OPT_MANUAL }],
      },
      {
        question: Q2_TEXT, multiSelect: true, allowFreeText: true,
        options: [{ label: Q2_OPT_REC, recommended: true }, { label: Q2_OPT_OFFLINE }, { label: Q2_OPT_QUEUE }],
      },
    ],
  },
} as const;

const DockMetricsSchema = z.object({
  innerWidth: z.number(), innerHeight: z.number(), clientWidth: z.number(), scrollWidth: z.number(), scrollHeight: z.number(),
  panelTop: z.number(), panelBottom: z.number(), lastReplyBottom: z.number().nullable(),
  hasAmberBorder: z.boolean(), hasTopLeftAmberDot: z.boolean(),
  otherLabelVisible: z.boolean(), otherInputFontSize: z.number(), otherIsLastOption: z.boolean(),
});
type DockMetrics = z.infer<typeof DockMetricsSchema>;
const OptionStateSchema = z.object({ found: z.boolean(), hasRecommended: z.boolean(), selected: z.boolean() });
const NavContrastSchema = z.object({ prevBgContrast: z.number(), submitBgContrast: z.number() });

const DOM_COLOR_HELPERS_JS = String.raw`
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
  const isAmber = (c) => c.a > 0.01 && c.r >= 90 && c.r > c.g && c.g > c.b && (c.r - c.b) >= 45 && (c.g - c.b) >= 20;
  const lum = (c) => { const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const contrast = (a, b) => { const la = lum(a), lb = lum(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };
  const opaqueBgOf = (el) => {
    let base = { r: 16, g: 17, b: 20, a: 1 };
    const chain = [];
    for (let cur = el; cur !== null; cur = cur.parentElement) chain.unshift(cur);
    for (const node of chain) { const c = toRgba(getComputedStyle(node).backgroundColor); if (c.a > 0.01) base = blend(c, base); }
    return base;
  };
  const isDrawn = (el) => {
    const s = getComputedStyle(el);
    const bordered = ["Top", "Right", "Bottom", "Left"].some((side) => parseFloat(s["border" + side + "Width"]) > 0 && s["border" + side + "Style"] !== "none" && toRgba(s["border" + side + "Color"]).a > 0.01);
    return toRgba(s.backgroundColor).a > 0.01 || s.backgroundImage !== "none" || bordered || s.boxShadow !== "none";
  };
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none"; };
  const norm = (s) => (s ?? "").replace(/\s+/g, " ").trim();
  const findLeafByText = (root, needle) => {
    const hits = Array.from(root.querySelectorAll("*")).filter((el) => visible(el) && norm(el.textContent).includes(needle));
    return hits.filter((el) => !hits.some((other) => other !== el && el.contains(other)))[0] ?? null;
  };
  const resolveAskPanel = (view, anchorText, actionPattern) => {
    const header = view.querySelector("header"), blocks = view.querySelector('[data-testid="conversation-blocks"]');
    const anchor = findLeafByText(view, anchorText);
    const re = new RegExp(actionPattern, "u");
    const btn = Array.from(view.querySelectorAll('button, [role="button"]')).find((b) => visible(b) && re.test(norm(b.textContent))) ?? null;
    if (!anchor || !btn) throw new Error("missing ask-user anchor or primary button");
    let root = anchor;
    while (root !== null && !root.contains(btn)) root = root.parentElement;
    if (!root) throw new Error("no common ancestor for ask-user dock");
    let panel = root;
    while (panel !== null && panel !== view && !isDrawn(panel)) panel = panel.parentElement;
    if (!panel || panel === view || (header && panel.contains(header)) || (blocks && panel.contains(blocks))) panel = root;
    return { panel, btn };
  };
`;

const READ_ASK_DOCK_METRICS_JS = `((progressText, optionLabels, lastReplyMark) => {${DOM_COLOR_HELPERS_JS}
  const view = document.querySelector('[data-testid="conversation-view"]');
  if (!view) throw new Error("conversation-view missing");
  const { panel } = resolveAskPanel(view, progressText, "^下一题$");
  const panelRect = panel.getBoundingClientRect(), panelStyle = getComputedStyle(panel);
  const hasAmberBorder = ["Top", "Right", "Bottom", "Left"].some((side) =>
    parseFloat(panelStyle["border" + side + "Width"]) > 0 && panelStyle["border" + side + "Style"] !== "none" && isAmber(toRgba(panelStyle["border" + side + "Color"])));
  const hasTopLeftAmberDot = Array.from(panel.querySelectorAll("*")).some((el) => {
    if (!visible(el) || el.closest('button, [role="button"]') !== null) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.width > 16 || r.height < 4 || r.height > 16 || Math.abs(r.width - r.height) > 4) return false;
    if (r.left > panelRect.left + panelRect.width * 0.35 || r.top > panelRect.top + 56) return false;
    const st = getComputedStyle(el), inSvg = el.tagName.toLowerCase() === "svg" || el.closest("svg") !== null;
    return isAmber(toRgba(st.backgroundColor)) || (inSvg && (isAmber(toRgba(st.fill)) || isAmber(toRgba(st.color))));
  });
  const otherInput = Array.from(panel.querySelectorAll('input[type="text"], input:not([type]), textarea')).find(visible) ?? null;
  const otherLabel = findLeafByText(panel, "其他");
  const optionTops = optionLabels.map((lbl) => findLeafByText(panel, lbl)?.getBoundingClientRect().top ?? -1);
  const maxOptTop = Math.max(...optionTops);
  const otherTop = otherInput ? otherInput.getBoundingClientRect().top : -1;
  const replyEl = lastReplyMark ? findLeafByText(view, lastReplyMark) : null;
  return {
    innerWidth: window.innerWidth, innerHeight: window.innerHeight,
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight,
    panelTop: panelRect.top, panelBottom: panelRect.bottom,
    lastReplyBottom: replyEl ? replyEl.getBoundingClientRect().bottom : null,
    hasAmberBorder, hasTopLeftAmberDot,
    otherLabelVisible: otherLabel !== null,
    otherInputFontSize: otherInput ? (parseFloat(getComputedStyle(otherInput).fontSize) || 0) : 0,
    otherIsLastOption: otherInput !== null && maxOptTop >= 0 && otherTop >= maxOptTop,
  };
})`;

const READ_OPTION_STATE_JS = `((label) => {${DOM_COLOR_HELPERS_JS}
  const view = document.querySelector('[data-testid="conversation-view"]');
  if (!view) return { found: false, hasRecommended: false, selected: false };
  const leaf = findLeafByText(view, label);
  if (!leaf) return { found: false, hasRecommended: false, selected: false };
  const row = leaf.closest('label, button, [role="radio"], [role="checkbox"], [role="option"], li') ?? leaf.parentElement;
  if (!row) return { found: false, hasRecommended: false, selected: false };
  const input = row.querySelector('input[type="radio"], input[type="checkbox"]') ?? (row.tagName === "LABEL" ? row.control : null);
  const inputChecked = input instanceof HTMLInputElement && (input.type === "radio" || input.type === "checkbox") ? input.checked : false;
  const ariaSelected = row.getAttribute("aria-checked") === "true" || row.getAttribute("aria-pressed") === "true" || row.getAttribute("data-selected") === "true" || row.getAttribute("data-checked") === "true";
  return { found: true, hasRecommended: norm(row.textContent).includes("推荐"), selected: inputChecked || ariaSelected };
})`;

const READ_NAV_CONTRAST_JS = `((progressText) => {${DOM_COLOR_HELPERS_JS}
  const view = document.querySelector('[data-testid="conversation-view"]');
  if (!view) throw new Error("conversation-view missing");
  const { panel, btn: submitBtn } = resolveAskPanel(view, progressText, "^提交(?:回答)?$");
  const prevBtn = Array.from(panel.querySelectorAll('button, [role="button"]')).find((b) => visible(b) && norm(b.textContent) === "上一题") ?? null;
  if (!prevBtn) throw new Error("missing prev button");
  const panelBg = opaqueBgOf(panel);
  const prevBg = blend(toRgba(getComputedStyle(prevBtn).backgroundColor), panelBg);
  const submitBg = blend(toRgba(getComputedStyle(submitBtn).backgroundColor), panelBg);
  return { prevBgContrast: contrast(prevBg, panelBg), submitBgContrast: contrast(submitBg, panelBg) };
})`;

async function setMobileWithSafeArea(page: Page): Promise<void> {
  await page.setViewportSize({ ...MOBILE });
  await page.evaluate(`(() => {
    document.documentElement.style.setProperty("--space-safe-top", "${String(SAFE_TOP_PX)}px");
    document.documentElement.style.setProperty("--space-safe-bottom", "${String(SAFE_BOTTOM_PX)}px");
  })()`);
  await settleFrames(page);
}

async function expectNoLegacyAskChrome(page: Page): Promise<void> {
  const view = page.getByTestId("conversation-view");
  expect(await page.getByTestId("composer-textarea").filter({ visible: true }).count(), "待回答问题时输入框被替换").toBe(0);
  expect(await view.locator('[data-testid^="question-card-"]').count(), "对话流内不再渲染旧问题卡片").toBe(0);
  expect(await view.getByTestId("conversation-questions").count(), "conversation-questions 不再渲染提问卡片").toBe(0);
  expect(await view.getByTestId("composer-lock-banner").count(), "不重复叠挂旧 composer-lock-banner").toBe(0);
}

async function readDockMetrics(page: Page): Promise<DockMetrics> {
  await settleFrames(page);
  return DockMetricsSchema.parse(
    await page.evaluate(`${READ_ASK_DOCK_METRICS_JS}(${JSON.stringify("第 1 题 / 共 2 题")}, ${JSON.stringify([Q1_OPT_REC, Q1_OPT_AUTO, Q1_OPT_MANUAL])}, ${JSON.stringify(ALPHA.lastReply)})`),
  );
}

async function readOptionState(page: Page, label: string): Promise<z.infer<typeof OptionStateSchema>> {
  await settleFrames(page);
  return OptionStateSchema.parse(await page.evaluate(`${READ_OPTION_STATE_JS}(${JSON.stringify(label)})`));
}

function getOtherTextInput(view: Locator): Locator {
  return view.locator('input[type="text"], input:not([type]), textarea').filter({ visible: true }).first();
}

async function assertMobileDockLayout(page: Page): Promise<void> {
  const m = await readDockMetrics(page);
  const bottomGap = m.innerHeight - m.panelBottom;
  expect(bottomGap, `答题区底边离屏底 ${bottomGap.toFixed(1)}px 应在 34–50px`).toBeGreaterThanOrEqual(33.5);
  expect(bottomGap, `答题区底边离屏底 ${bottomGap.toFixed(1)}px 应在 34–50px`).toBeLessThanOrEqual(50.5);
  expect(m.scrollWidth, "手机端不横向溢出").toBeLessThanOrEqual(m.clientWidth + 1);
  expect(m.scrollHeight, "手机锁视口页不纵向溢出").toBeLessThanOrEqual(m.innerHeight + 1);
  expect(m.hasAmberBorder, "答题区容器不加黄色边框").toBe(false);
  expect(m.hasTopLeftAmberDot, "答题区顶栏左侧有可见黄色小点").toBe(true);
  expect(m.otherLabelVisible, "答题区最后一项显示「其他」").toBe(true);
  expect(m.otherIsLastOption, "「其他」位于全部常规选项之后").toBe(true);
  expect(m.otherInputFontSize, "「其他」输入框字号 ≥ 16px 防止 iOS 自动放大").toBeGreaterThanOrEqual(15.9);
  expect(m.lastReplyBottom !== null && m.panelTop >= m.lastReplyBottom - 1, "答题区位于消息流下方").toBe(true);
}

it("#646 U9 验收 1（底部就地答题替换输入框、390×844 安全区几何与样式、无旧问题卡片、1280×800 桌面端无横向溢出）", async () => {
  await withQuestionsBoard("zh-CN", async (server) => {
    await registerSeg5Question(server, issueHookToken(server, ALPHA), TWO_QUESTIONS_ASK);
  }, async ({ page }) => {
    await setMobileWithSafeArea(page);
    await openAgentConversation(page, ALPHA.agentId);
    const view = page.getByTestId("conversation-view");
    await view.getByText("第 1 题 / 共 2 题", { exact: true }).waitFor({ state: "visible" });

    await expectNoLegacyAskChrome(page);
    await assertMobileDockLayout(page);

    await page.setViewportSize({ ...DESKTOP });
    await settleFrames(page);
    const desktop = z.object({ scrollWidth: z.number(), clientWidth: z.number() }).parse(
      await page.evaluate("({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth })"),
    );
    expect(desktop.scrollWidth, "1280×800 桌面端无横向溢出").toBeLessThanOrEqual(desktop.clientWidth + 1);
    await expectNoLegacyAskChrome(page);
  });
});

async function assertStepOneAndAdvance(page: Page, view: Locator): Promise<void> {
  await view.getByText("第 1 题 / 共 2 题", { exact: true }).waitFor({ state: "visible" });
  expect(await view.getByText(Q1_TEXT, { exact: true }).isVisible(), "初始显示第 1 题题目").toBe(true);
  expect(await view.getByText(Q2_TEXT, { exact: true }).count(), "第 1 题时不同时展开第 2 题").toBe(0);
  expect((await readOptionState(page, Q1_OPT_REC)).hasRecommended, "第 1 题推荐项带「推荐」小标").toBe(true);
  await getOtherTextInput(view).waitFor({ state: "visible" });

  await view.getByText(Q1_OPT_AUTO, { exact: true }).click();
  expect((await readOptionState(page, Q1_OPT_AUTO)).selected, "第 1 题选中状态生效").toBe(true);
  await view.getByRole("button", { name: "下一题", exact: true }).click();
}

async function assertStepTwoAndBackDraft(page: Page, view: Locator): Promise<void> {
  await view.getByText("第 2 题 / 共 2 题", { exact: true }).waitFor({ state: "visible" });
  expect(await view.getByText("可多选", { exact: true }).isVisible(), "第 2 题顶栏提示「可多选」").toBe(true);
  expect(await view.getByText(Q2_TEXT, { exact: true }).isVisible(), "切到第 2 题题目").toBe(true);
  expect((await readOptionState(page, Q2_OPT_REC)).hasRecommended, "第 2 题推荐项带「推荐」小标").toBe(true);

  const navContrast = NavContrastSchema.parse(await page.evaluate(`${READ_NAV_CONTRAST_JS}(${JSON.stringify("第 2 题 / 共 2 题")})`));
  expect(navContrast.submitBgContrast, "「提交」主按钮背景与面板有明显区分").toBeGreaterThan(1.5);
  expect(navContrast.prevBgContrast, "「上一题」比「提交」主按钮更不显眼").toBeLessThan(navContrast.submitBgContrast);

  await view.getByRole("button", { name: "上一题", exact: true }).click();
  await view.getByText("第 1 题 / 共 2 题", { exact: true }).waitFor({ state: "visible" });
  expect((await readOptionState(page, Q1_OPT_AUTO)).selected, "点「上一题」退回后第 1 题草稿仍在").toBe(true);
  await view.getByRole("button", { name: "下一题", exact: true }).click();
  await view.getByText("第 2 题 / 共 2 题", { exact: true }).waitFor({ state: "visible" });
}

it("#646 U9 验收 2（两题夹具完整流程：1/2 单选推荐+其他 → 2/2 可多选+上一题 → 退回草稿仍在 → 多选来回勾选+其他打字提交恢复输入框）", async () => {
  let questionId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    questionId = await registerSeg5Question(server, issueHookToken(server, ALPHA), TWO_QUESTIONS_ASK);
  }, async ({ page, server }) => {
    const posts = recordAnswerPosts(page);
    const view = await openConversation(page, ALPHA);
    await expectNoLegacyAskChrome(page);
    await assertStepOneAndAdvance(page, view);
    await assertStepTwoAndBackDraft(page, view);

    await view.getByText(Q2_OPT_REC, { exact: true }).click();
    await view.getByText(Q2_OPT_OFFLINE, { exact: true }).click();
    expect((await readOptionState(page, Q2_OPT_REC)).selected, "多选勾选第 1 项生效").toBe(true);
    expect((await readOptionState(page, Q2_OPT_OFFLINE)).selected, "多选勾选第 2 项生效").toBe(true);
    await view.getByText(Q2_OPT_REC, { exact: true }).click();
    expect((await readOptionState(page, Q2_OPT_REC)).selected, "多选再次点击可取消勾选").toBe(false);
    await view.getByText(Q2_OPT_QUEUE, { exact: true }).click();
    await getOtherTextInput(view).fill(Q2_OTHER_TEXT);

    const hookWait = waitSeg5QuestionOnce(server, issueHookToken(server, ALPHA), questionId);
    await view.getByRole("button", { name: /^提交(?:回答)?$/u }).click();
    const expectedAnswer = {
      kind: "ask_user",
      answers: [
        { question: Q1_TEXT, selectedLabels: [Q1_OPT_AUTO] },
        { question: Q2_TEXT, selectedLabels: [Q2_OPT_OFFLINE, Q2_OPT_QUEUE], freeText: Q2_OTHER_TEXT },
      ],
    };
    expect(await hookWait, "服务端收到的答案与 ask-user-draft 格式一致").toMatchObject({ status: "answered", answer: expectedAnswer });
    expect(posts, "前端仅提交一次且 payload 与 ask-user-draft 一致").toEqual([{ questionId, body: { answer: expectedAnswer } }]);

    const textarea = page.getByTestId("composer-textarea");
    await textarea.waitFor({ state: "visible" });
    expect(await textarea.isDisabled(), "提交后底部恢复为可用输入框").toBe(false);
  });
});
