import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  ALPHA,
  BETA,
  QUIET,
  issueHookToken,
  openConversation,
  withQuestionsBoard,
  type FixtureAi,
} from "./board-conversation-questions-test-fixture.ts";
import { openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { registerSeg5Question, waitSeg5QuestionOnce } from "./board-seg5-test-fixture.ts";
import { waitPastDockCardSwapGuard } from "./testing/dock-card-swap-guard-test-fixture.ts";

// #645 U8 验收测试（底部批准区替换输入框、390×844 布局几何与样式、批准/拒绝交互、多条排队）：
// 仅从外面看得到的 DOM 角色、可见文字、计算样式与几何尺寸验收，不绑定内部 CSS 类名。
const MOBILE = { width: 390, height: 844 } as const;
const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;
const LONG_SINGLE_LINE_CMD =
  "pnpm --filter @orca-board/board exec vitest run apps/server/src/board-approval-dock.u8.e2e.test.ts --reporter=verbose --u8-overflow-check-0123456789abcdef";
const SUGGESTION_LABEL = "以后这条命令都允许";
const SESSION_SUGGESTION = {
  index: 0,
  label: SUGGESTION_LABEL,
  destination: "session" as const,
  payload: {
    type: "addRules" as const,
    rules: [{ toolName: "Bash", ruleContent: "pnpm test" }],
    behavior: "allow" as const,
    destination: "session" as const,
  },
};

const ApprovalDockMetricsSchema = z.object({
  innerWidth: z.number(), innerHeight: z.number(), scrollWidth: z.number(), panelBottom: z.number(),
  hasAmberBorder: z.boolean(), hasTopLeftAmberDot: z.boolean(), explanationText: z.string(),
  commandFontFamily: z.string(), commandOverflowX: z.string(),
  commandScrollWidth: z.number(), commandClientWidth: z.number(),
  buttonNames: z.array(z.string()), allowBgContrast: z.number(), denyBgContrast: z.number(),
});
type ApprovalDockMetrics = z.infer<typeof ApprovalDockMetricsSchema>;

const DecisionRecordMetricsSchema = z.object({ found: z.boolean(), text: z.string(), isGrayText: z.boolean() });

const COLOR_UTIL_JS = String.raw`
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
`;

const READ_DOCK_METRICS_JS = `((cmdNeedle) => {${COLOR_UTIL_JS}
  const view = document.querySelector('[data-testid="conversation-view"]');
  if (!view) throw new Error("conversation-view missing");
  const header = view.querySelector("header"), blocks = view.querySelector('[data-testid="conversation-blocks"]');
  const btns = Array.from(view.querySelectorAll('button, [role="button"]')).filter(visible);
  const allowBtn = btns.find((b) => norm(b.textContent) === "允许这一次"), denyBtn = btns.find((b) => norm(b.textContent) === "拒绝");
  if (!allowBtn || !denyBtn) throw new Error("missing allow/deny buttons");
  const cmdMatches = Array.from(view.querySelectorAll("*")).filter((el) => visible(el) && (el.textContent ?? "").includes(cmdNeedle));
  const cmdEl = cmdMatches.filter((el) => !cmdMatches.some((other) => other !== el && el.contains(other)))[0] ?? null;
  if (!cmdEl) throw new Error("missing command element");
  let root = cmdEl;
  while (root !== null && (!root.contains(allowBtn) || !root.contains(denyBtn))) root = root.parentElement;
  if (!root) throw new Error("no common ancestor for approval dock");
  let panel = root;
  while (panel !== null && panel !== view && !isDrawn(panel)) panel = panel.parentElement;
  if (!panel || panel === view || (header && panel.contains(header)) || (blocks && panel.contains(blocks))) panel = root;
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
  let cmdBox = cmdEl;
  for (let cur = cmdEl; cur !== null && cur !== panel; cur = cur.parentElement) { if (getComputedStyle(cur).overflowX === "auto") { cmdBox = cur; break; } }
  const panelBtns = Array.from(panel.querySelectorAll('button, [role="button"]')).filter(visible);
  const explanationParts = [], walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const parent = node.parentElement, txt = norm(node.data);
    if (!txt || !parent || !visible(parent) || parent.closest('button, [role="button"]') !== null || cmdBox.contains(parent)) continue;
    explanationParts.push(txt);
  }
  const panelBg = opaqueBgOf(panel);
  const allowBg = blend(toRgba(getComputedStyle(allowBtn).backgroundColor), panelBg);
  const denyBg = blend(toRgba(getComputedStyle(denyBtn).backgroundColor), panelBg);
  return {
    innerWidth: window.innerWidth, innerHeight: window.innerHeight, scrollWidth: document.documentElement.scrollWidth,
    panelBottom: panelRect.bottom, hasAmberBorder, hasTopLeftAmberDot, explanationText: explanationParts.join(" "),
    commandFontFamily: getComputedStyle(cmdEl).fontFamily, commandOverflowX: getComputedStyle(cmdBox).overflowX,
    commandScrollWidth: cmdBox.scrollWidth, commandClientWidth: cmdBox.clientWidth,
    buttonNames: panelBtns.map((b) => norm(b.textContent)), allowBgContrast: contrast(allowBg, panelBg), denyBgContrast: contrast(denyBg, panelBg),
  };
})`;

const READ_DECISION_RECORD_JS = `((statusWord, cmd) => {${COLOR_UTIL_JS}
  const blocks = document.querySelector('[data-testid="conversation-blocks"]') ?? document.querySelector('[data-testid="conversation-view"]');
  if (!blocks) return { found: false, text: "", isGrayText: false };
  const candidates = Array.from(blocks.querySelectorAll("*")).filter((el) => {
    if (!visible(el) || el.closest('[data-testid="message-composer"]') !== null) return false;
    const txt = norm(el.textContent);
    return txt.includes(statusWord) && txt.includes(cmd);
  });
  const leaf = candidates.filter((el) => !candidates.some((other) => other !== el && el.contains(other)))[0] ?? null;
  if (!leaf) return { found: false, text: "", isGrayText: false };
  const c = toRgba(getComputedStyle(leaf).color);
  const isGrayText = c.a > 0.2 && Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b) <= 40 && Math.max(c.r, c.g, c.b) <= 215;
  return { found: true, text: norm(leaf.textContent), isGrayText };
})`;

async function setMobileWithSafeArea(page: Page): Promise<void> {
  await page.setViewportSize({ ...MOBILE });
  await page.evaluate(`(() => {
    document.documentElement.style.setProperty("--space-safe-top", "${String(SAFE_TOP_PX)}px");
    document.documentElement.style.setProperty("--space-safe-bottom", "${String(SAFE_BOTTOM_PX)}px");
  })()`);
  await settleFrames(page);
}

async function switchConversation(page: Page, ai: FixtureAi): Promise<void> {
  await openAgentConversation(page, ai.agentId);
  const view = page.getByTestId("conversation-view");
  await view.getByRole("heading", { name: ai.name, exact: true }).waitFor({ state: "visible" });
  if (ai.lastReply !== null) await view.getByText(ai.lastReply).waitFor({ state: "visible" });
}

async function readApprovalDockMetrics(page: Page, commandText: string): Promise<ApprovalDockMetrics> {
  await settleFrames(page);
  return ApprovalDockMetricsSchema.parse(await page.evaluate(`${READ_DOCK_METRICS_JS}(${JSON.stringify(commandText)})`));
}

async function readDecisionRecord(page: Page, statusWord: string, commandText: string) {
  await settleFrames(page);
  return DecisionRecordMetricsSchema.parse(
    await page.evaluate(`${READ_DECISION_RECORD_JS}(${JSON.stringify(statusWord)}, ${JSON.stringify(commandText)})`),
  );
}

async function expectNoLegacyApprovalChrome(page: Page): Promise<void> {
  const view = page.getByTestId("conversation-view");
  expect(await page.getByTestId("composer-textarea").filter({ visible: true }).count(), "等批准时找不到输入框").toBe(0);
  expect(await view.locator('[data-testid^="question-card-"]').count(), "对话里不再放旧批准卡片").toBe(0);
  expect(await view.getByTestId("composer-lock-banner").count(), "不再重复叠挂旧 composer-lock-banner").toBe(0);
}

it("#645 U8 验收 1（底部批准区替换输入框、390×844 安全区几何、无黄框+小黄点、等宽横向滚动命令、按钮数量与视觉权重）", async () => {
  await withQuestionsBoard("zh-CN", async (server) => {
    await registerSeg5Question(server, issueHookToken(server, ALPHA), {
      source: "hook", kind: "approval",
      approval: { toolName: "Bash", summary: "准备在 orca-board 目录运行单行超长测试命令。", command: LONG_SINGLE_LINE_CMD, inputPreview: null, suggestions: [] },
    });
    await registerSeg5Question(server, issueHookToken(server, BETA), {
      source: "hook", kind: "approval",
      approval: { toolName: "Bash", summary: "准备运行测试套件确认样式调整没有影响已有用例。", command: "pnpm test", inputPreview: null, suggestions: [SESSION_SUGGESTION] },
    });
  }, async ({ page }) => {
    await setMobileWithSafeArea(page);
    await switchConversation(page, ALPHA);
    const view = page.getByTestId("conversation-view");
    await view.getByRole("button", { name: "允许这一次", exact: true }).waitFor({ state: "visible" });

    await expectNoLegacyApprovalChrome(page);
    const mNoSug = await readApprovalDockMetrics(page, LONG_SINGLE_LINE_CMD);
    const bottomGap = mNoSug.innerHeight - mNoSug.panelBottom;
    expect(bottomGap, `批准区底边离屏底 ${bottomGap.toFixed(1)}px 应在 34–50px`).toBeGreaterThanOrEqual(33.5);
    expect(bottomGap, `批准区底边离屏底 ${bottomGap.toFixed(1)}px 应在 34–50px`).toBeLessThanOrEqual(50.5);
    expect(mNoSug.scrollWidth, "超长命令不撑破页面宽度").toBeLessThanOrEqual(mNoSug.innerWidth + 1);
    expect(mNoSug.hasAmberBorder, "批准区容器不加警告琥珀色黄框").toBe(false);
    expect(mNoSug.hasTopLeftAmberDot, "批准区左上角有可见小黄/琥珀点").toBe(true);
    expect(mNoSug.explanationText.length, "批准区显示一句说明").toBeGreaterThanOrEqual(4);
    expect(mNoSug.commandFontFamily, "命令原文使用等宽字体").toMatch(/mono|menlo|consolas|courier|sfmono/iu);
    expect(mNoSug.commandOverflowX, "命令框 overflow-x 应为 auto").toBe("auto");
    expect(mNoSug.commandScrollWidth, "超长单行命令在命令框内可横向滚动").toBeGreaterThan(mNoSug.commandClientWidth);
    expect(mNoSug.buttonNames, "无 suggestions 时恰好 2 个操作按钮").toEqual(["允许这一次", "拒绝"]);
    expect(mNoSug.allowBgContrast, "主按钮「允许这一次」背景与容器有明显区分").toBeGreaterThan(1.5);
    expect(mNoSug.denyBgContrast, "「拒绝」视觉背景对比度不高于主按钮「允许这一次」").toBeLessThan(mNoSug.allowBgContrast);

    await switchConversation(page, BETA);
    await view.getByRole("button", { name: "允许这一次", exact: true }).waitFor({ state: "visible" });
    await expectNoLegacyApprovalChrome(page);
    const mWithSug = await readApprovalDockMetrics(page, "pnpm test");
    expect(mWithSug.buttonNames.length, "有 1 条 suggestions 时恰好 3 个操作按钮").toBe(3);
    expect(mWithSug.buttonNames[0] ?? "", "第 1 个按钮为允许这一次").toBe("允许这一次");
    expect(mWithSug.buttonNames[1] ?? "", "第 2 个按钮为允许并应用（仅本次会话）").toMatch(new RegExp(`允许并应用.*${SUGGESTION_LABEL}.*仅本次会话`, "u"));
    expect(mWithSug.buttonNames[2] ?? "", "第 3 个按钮为拒绝").toBe("拒绝");
    expect(mWithSug.denyBgContrast, "三按钮状态下「拒绝」背景对比度仍低于主按钮").toBeLessThan(mWithSug.allowBgContrast);
  });
});

it("#645 U8 验收 2（点拒绝恢复输入框+占位字+灰字记录；点允许收起+灰字记录+无旧横幅）", async () => {
  let denyQuestionId = "";
  let allowQuestionId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    denyQuestionId = await registerSeg5Question(server, issueHookToken(server, ALPHA), {
      source: "hook", kind: "approval",
      approval: { toolName: "Bash", summary: "Run test suite", command: "pnpm test", inputPreview: null, suggestions: [] },
    });
    allowQuestionId = await registerSeg5Question(server, issueHookToken(server, BETA), {
      source: "hook", kind: "approval",
      approval: { toolName: "Bash", summary: "Run beta build", command: "pnpm run build:beta", inputPreview: null, suggestions: [] },
    });
  }, async ({ page, server }) => {
    const alphaView = await openConversation(page, ALPHA);
    const denyBtn = alphaView.getByRole("button", { name: "拒绝", exact: true });
    await denyBtn.waitFor({ state: "visible" });
    await expectNoLegacyApprovalChrome(page);
    const denyWait = waitSeg5QuestionOnce(server, issueHookToken(server, ALPHA), denyQuestionId);
    await denyBtn.click();
    expect(await denyWait, "拒绝请求到达后台").toMatchObject({ status: "answered", answer: { kind: "approval", decision: "deny" } });
    await denyBtn.waitFor({ state: "detached" });

    const textarea = page.getByTestId("composer-textarea");
    await textarea.waitFor({ state: "visible" });
    expect(await textarea.isDisabled(), "点拒绝后输入框马上恢复可用").toBe(false);
    expect(await textarea.getAttribute("placeholder"), "点拒绝后输入框占位字为「告诉这个 AI 该怎么做…」").toBe("告诉这个 AI 该怎么做…");
    const denyRecord = await readDecisionRecord(page, "已拒绝", "pnpm test");
    expect(denyRecord.found, "点拒绝后对话流留下一行含「已拒绝」与命令原文的记录").toBe(true);
    expect(denyRecord.isGrayText, "拒绝记录为灰字").toBe(true);
    expect(await alphaView.getByText("已提交答案").count(), "不弹出旧的「已提交答案」横幅").toBe(0);

    const betaView = await openConversation(page, BETA);
    const allowBtn = betaView.getByRole("button", { name: "允许这一次", exact: true });
    await allowBtn.waitFor({ state: "visible" });
    await expectNoLegacyApprovalChrome(page);
    const allowWait = waitSeg5QuestionOnce(server, issueHookToken(server, BETA), allowQuestionId);
    await allowBtn.click();
    expect(await allowWait, "允许请求到达后台").toMatchObject({ status: "answered", answer: { kind: "approval", decision: "allow" } });
    await allowBtn.waitFor({ state: "detached" });

    await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
    const allowRecord = await readDecisionRecord(page, "已批准", "pnpm run build:beta");
    expect(allowRecord.found, "点允许后对话流留下一行含「已批准」与命令原文的记录").toBe(true);
    expect(allowRecord.isGrayText, "批准记录为灰字").toBe(true);
    expect(await betaView.getByText("已提交答案").count(), "不弹出旧的「已提交答案」横幅").toBe(0);
    expect(await betaView.getByTestId("questions-feedback-banner").count(), "答完不弹出旧反馈横幅").toBe(0);
  });
});

it("#645 U8 验收 3（同一 AI 2 个待批准请求：底部只显示最早的一个，答完第一个才显示第二个）", async () => {
  const firstCmd = "echo U8_FIRST_APPROVAL_CMD";
  const secondCmd = "echo U8_SECOND_APPROVAL_CMD";
  let firstId = "";
  let secondId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    const token = issueHookToken(server, QUIET);
    firstId = await registerSeg5Question(server, token, {
      source: "hook", kind: "approval",
      approval: { toolName: "Bash", summary: "First approval", command: firstCmd, inputPreview: null, suggestions: [] },
    });
    secondId = await registerSeg5Question(server, token, {
      source: "hook", kind: "approval",
      approval: { toolName: "Bash", summary: "Second approval", command: secondCmd, inputPreview: null, suggestions: [] },
    });
  }, async ({ page, server }) => {
    const view = await openConversation(page, QUIET);
    const allowBtn = view.getByRole("button", { name: "允许这一次", exact: true });
    await allowBtn.waitFor({ state: "visible" });
    await expectNoLegacyApprovalChrome(page);
    expect(await view.getByText(firstCmd).isVisible(), "底部先显示最早的第 1 条批准命令").toBe(true);
    expect(await view.getByText(secondCmd).count(), "第 2 条批准命令此时尚未显示").toBe(0);

    const firstWait = waitSeg5QuestionOnce(server, issueHookToken(server, QUIET), firstId);
    await allowBtn.click();
    expect(await firstWait, "第 1 条批准已提交").toMatchObject({ status: "answered" });

    await view.getByText(secondCmd).waitFor({ state: "visible" });
    const swappedAtMs = await page.evaluate(() => performance.now());
    expect(await page.getByTestId("composer-textarea").filter({ visible: true }).count(), "第 2 条仍待批准时输入框继续隐藏").toBe(0);
    await waitPastDockCardSwapGuard(page, swappedAtMs);
    const secondWait = waitSeg5QuestionOnce(server, issueHookToken(server, QUIET), secondId);
    await allowBtn.click();
    expect(await secondWait, "第 2 条批准已提交").toMatchObject({ status: "answered" });

    await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
    expect((await readDecisionRecord(page, "已批准", firstCmd)).found, "第 1 条批准记录留在对话流").toBe(true);
    expect((await readDecisionRecord(page, "已批准", secondCmd)).found, "第 2 条批准记录留在对话流").toBe(true);
  });
});
