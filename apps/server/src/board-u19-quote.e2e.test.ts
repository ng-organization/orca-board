import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  U19_AI_CODE_LINES,
  U19_AI_PARAGRAPH,
  U19_HIST_OWNER_BODY,
  U19_HIST_QUOTE_FIRST_LINE,
  U19_MOBILE,
  U19_SAFE_BOTTOM_PX,
  U19_SAFE_TOP_PX,
  assertU19MobileSafeViewport,
  setU19SafeAndViewport,
  withU19Board,
} from "./board-u19-test-fixture.ts";

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });
const SelectionGeometrySchema = z.object({ selectedText: z.string(), lineCount: z.number(), bounding: BoxSchema, lastLine: BoxSchema });
const QuoteStripMetricsSchema = z.object({
  stripBox: BoxSchema, itemHeight: z.number(), textHeight: z.number(), text: z.string(), textareaTop: z.number(), hasRemoveButton: z.boolean(),
  removeButtonBox: BoxSchema.nullable(),
});
const BubbleQuoteMetricsSchema = z.object({
  bubbleText: z.string(), hasRawGtPrefix: z.boolean(), quoteText: z.string(),
  quoteBox: BoxSchema.nullable(), bodyBox: BoxSchema.nullable(),
  quoteColor: z.string(), bodyColor: z.string(), quoteFontSize: z.number(), bodyFontSize: z.number(), hasLeftAccentBar: z.boolean(),
});
const CodeBlockActionsSchema = z.object({
  codeBlockBox: BoxSchema, preBox: BoxSchema, copyBox: BoxSchema.nullable(), quoteBox: BoxSchema.nullable(),
});

async function selectMultilineInParagraph(
  page: Page,
  paragraphNeedle: string,
  targetRatio: number,
): Promise<z.infer<typeof SelectionGeometrySchema>> {
  const raw: unknown = await page.evaluate(`((needle, ratio) => {
    const box = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    const blocks = document.querySelector('[data-testid="conversation-blocks"]');
    if (!blocks) throw new Error("missing conversation-blocks");
    const para = Array.from(blocks.querySelectorAll("p")).find((p) => (p.textContent ?? "").includes(needle));
    if (!para) throw new Error("missing target paragraph");
    para.scrollIntoView({ block: "center" });
    const walker = document.createTreeWalker(para, NodeFilter.SHOW_TEXT);
    const textNode = walker.nextNode();
    if (!textNode || !textNode.nodeValue) throw new Error("missing text node");
    const len = textNode.nodeValue.length;
    const pRect = para.getBoundingClientRect();
    const goalX = pRect.left + pRect.width * ratio;
    let bestEnd = Math.min(len, 24);
    let bestDiff = Infinity;
    for (let end = 6; end <= len; end += 1) {
      const probe = document.createRange();
      probe.setStart(textNode, 0);
      probe.setEnd(textNode, end);
      const rects = Array.from(probe.getClientRects()).filter((r) => r.width > 1 && r.height > 1);
      const uniqueRows = [];
      for (const r of rects) {
        if (!uniqueRows.some((u) => Math.abs(u.top - r.top) < 4)) uniqueRows.push(r);
      }
      if (uniqueRows.length < 2) continue;
      const last = rects[rects.length - 1];
      const diff = Math.abs(last.right - goalX);
      if (diff < bestDiff) { bestDiff = diff; bestEnd = end; }
    }
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, bestEnd);
    const sel = window.getSelection();
    if (!sel) throw new Error("missing selection");
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    para.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1);
    const rows = [];
    for (const r of rects) if (!rows.some((u) => Math.abs(u.top - r.top) < 4)) rows.push(r);
    return {
      selectedText: sel.toString(),
      lineCount: rows.length,
      bounding: box(range.getBoundingClientRect()),
      lastLine: box(rects[rects.length - 1]),
    };
  })(${JSON.stringify(paragraphNeedle)}, ${String(targetRatio)})`);
  await settleFrames(page);
  return SelectionGeometrySchema.parse(raw);
}

async function waitQuoteFloatButtonBox(page: Page): Promise<z.infer<typeof BoxSchema>> {
  const btn = page.getByTestId("reply-quote-button");
  await btn.waitFor({ state: "visible", timeout: 4_000 });
  await settleFrames(page);
  const raw = await btn.boundingBox();
  if (raw === null) throw new Error("missing reply-quote-button bounding box");
  return { left: raw.x, top: raw.y, right: raw.x + raw.width, bottom: raw.y + raw.height, width: raw.width, height: raw.height };
}

async function readQuoteStripMetrics(page: Page): Promise<z.infer<typeof QuoteStripMetricsSchema>> {
  await settleFrames(page);
  return QuoteStripMetricsSchema.parse(await page.evaluate(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const ta = document.querySelector('[data-testid="composer-textarea"]');
    const strip = document.querySelector('[data-testid="composer-quote-strip"]')
      ?? document.querySelector('[data-testid="message-composer"] [role="region"]');
    if (!ta || !strip) throw new Error("missing quote strip or textarea");
    const item = strip.querySelector('[data-testid="composer-quote-0"]') ?? strip;
    const textEl = Array.from(item.querySelectorAll("p, span, div")).find((el) =>
      el.closest("button") === null && (el.textContent ?? "").trim().length > 4 && el.getBoundingClientRect().width > 20
    ) ?? item;
    const closeBtn = Array.from(item.querySelectorAll("button")).find((b) =>
      /移除引用|关闭|remove quote|close/iu.test((b.getAttribute("aria-label") || b.textContent || "").trim())
    );
    return {
      stripBox: box(strip),
      itemHeight: item.getBoundingClientRect().height,
      textHeight: textEl.getBoundingClientRect().height,
      text: (item.innerText || item.textContent || "").replace(/\\s+/g, " ").trim(),
      textareaTop: ta.getBoundingClientRect().top,
      hasRemoveButton: closeBtn !== undefined,
      removeButtonBox: closeBtn === undefined ? null : box(closeBtn),
    };
  })()`));
}

async function readOwnerBubbleQuoteMetrics(
  page: Page,
  bodyNeedle: string,
  quoteSnippet: string,
): Promise<z.infer<typeof BubbleQuoteMetricsSchema>> {
  await settleFrames(page);
  return BubbleQuoteMetricsSchema.parse(await page.evaluate(`((bodyNeedle, quoteSnippet) => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const isClear = (c) => c === "transparent" || /^rgba\\(.*,\\s*0\\)$/.test(c);
    const articles = Array.from(document.querySelectorAll('[data-testid="conversation-blocks"] article'));
    const article = articles.find((a) => (a.textContent ?? "").includes(bodyNeedle)) ?? null;
    if (!article) throw new Error("missing owner bubble for " + bodyNeedle);
    const bubble = Array.from(article.querySelectorAll("div")).find((d) => !isClear(getComputedStyle(d).backgroundColor)) ?? article;
    const bubbleText = (bubble.innerText || bubble.textContent || "").trim();
    const hasRawGtPrefix = bubbleText.split(/\\r?\\n/).some((line) => line.trimStart().startsWith(">"));
    const leaves = Array.from(bubble.querySelectorAll("p, div, span, blockquote")).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 4 && r.height > 4 && (el.textContent ?? "").trim().length > 0;
    });
    const bodyEl = leaves.filter((el) => (el.textContent ?? "").includes(bodyNeedle) && !(el.textContent ?? "").includes(quoteSnippet)).at(-1) ?? null;
    const quoteEl = leaves.filter((el) => (el.textContent ?? "").includes(quoteSnippet) && !(el.textContent ?? "").includes(bodyNeedle)).at(-1) ?? null;
    const quoteHost = quoteEl?.closest("div, blockquote") ?? quoteEl?.parentElement ?? quoteEl;
    const hasBorderBar = (el) => el !== null && Number.parseFloat(getComputedStyle(el).borderLeftWidth) >= 1;
    const hasChildBar = quoteHost !== null && Array.from(quoteHost.querySelectorAll("span, div")).some((s) => {
      const r = s.getBoundingClientRect();
      return r.width >= 1 && r.width <= 6 && r.height >= 8 && !isClear(getComputedStyle(s).backgroundColor);
    });
    return {
      bubbleText,
      hasRawGtPrefix,
      quoteText: quoteEl !== null ? (quoteEl.textContent ?? "").replace(/\\s+/g, " ").trim() : "",
      quoteBox: quoteEl !== null ? box(quoteEl) : null,
      bodyBox: bodyEl !== null ? box(bodyEl) : null,
      quoteColor: quoteEl !== null ? getComputedStyle(quoteEl).color : "",
      bodyColor: bodyEl !== null ? getComputedStyle(bodyEl).color : "",
      quoteFontSize: quoteEl !== null ? Number.parseFloat(getComputedStyle(quoteEl).fontSize) : 0,
      bodyFontSize: bodyEl !== null ? Number.parseFloat(getComputedStyle(bodyEl).fontSize) : 0,
      hasLeftAccentBar: hasBorderBar(quoteEl) || hasBorderBar(quoteHost) || hasChildBar,
    };
  })(${JSON.stringify(bodyNeedle)}, ${JSON.stringify(quoteSnippet)})`));
}

async function readCodeBlockActions(page: Page, codeNeedle: string): Promise<z.infer<typeof CodeBlockActionsSchema>> {
  await settleFrames(page);
  return CodeBlockActionsSchema.parse(await page.evaluate(`((needle) => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const pre = Array.from(document.querySelectorAll('[data-testid="conversation-blocks"] pre')).find((el) => (el.textContent ?? "").includes(needle));
    if (!pre) throw new Error("missing code block pre");
    let host = pre.parentElement ?? pre;
    const findAction = (root, re) => Array.from(root.querySelectorAll('button, [role="button"]')).find((b) =>
      b.checkVisibility() && re.test((b.innerText || b.getAttribute("aria-label") || "").trim())
    ) ?? null;
    while (host && host.parentElement && !host.matches("article")) {
      if (findAction(host, /复制|copy/iu) && findAction(host, /引用|quote/iu)) break;
      host = host.parentElement;
    }
    const copyBtn = findAction(host, /复制|copy/iu);
    const quoteBtn = findAction(host, /引用|quote/iu);
    return {
      codeBlockBox: box(host),
      preBox: box(pre),
      copyBox: copyBtn ? box(copyBtn) : null,
      quoteBox: quoteBtn ? box(quoteBtn) : null,
    };
  })(${JSON.stringify(codeNeedle)})`));
}

function assertBubbleQuoteLine(m: z.infer<typeof BubbleQuoteMetricsSchema>, label: string): void {
  expect(m.hasRawGtPrefix, `${label}: 前端气泡正文不再裸露 > 引用符号`).toBe(false);
  expect(m.quoteBox, `${label}: 气泡内应单独渲染一行引用预览`).not.toBeNull();
  expect(m.bodyBox, `${label}: 气泡内应渲染用户回复正文`).not.toBeNull();
  const qBox = m.quoteBox ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  const bBox = m.bodyBox ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  expect(qBox.bottom, `${label}: 引用小字行位于用户回复正文上方`).toBeLessThanOrEqual(bBox.top + 4);
  expect(qBox.height, `${label}: 气泡内引用为单行紧凑高度`).toBeLessThanOrEqual(30);
  expect(m.quoteFontSize, `${label}: 引用字号不大于正文字号`).toBeLessThanOrEqual(m.bodyFontSize);
  expect(m.quoteColor !== m.bodyColor, `${label}: 引用行颜色与正文区分（灰色小字）`).toBe(true);
  expect(m.hasLeftAccentBar, `${label}: 引用行左侧带细竖线`).toBe(true);
}

it("#655 U19 验收 4（引用选区定位与单行引用小条 补画 5-1 与决定第 83 条）：选区末行右下定位、单行小条带「引用 · 」前缀且可关、挂引用条满足安全区", async () => {
  await withU19Board({ viewport: U19_MOBILE, locale: "zh-CN" }, async ({ page }) => {
    await setU19SafeAndViewport(page, { top: U19_SAFE_TOP_PX, bottom: U19_SAFE_BOTTOM_PX });

    const leftSel = await selectMultilineInParagraph(page, U19_AI_PARAGRAPH.slice(0, 12), 0.28);
    expect(leftSel.lineCount, "选区应跨多行").toBeGreaterThanOrEqual(2);
    const leftBtn = await waitQuoteFloatButtonBox(page);
    const leftCenter = leftSel.bounding.left + leftSel.bounding.width / 2;
    expect(leftBtn.top >= leftSel.lastLine.bottom - 2 && leftBtn.top <= leftSel.lastLine.bottom + 48, "偏左末行：按钮在末行下方而非选区上方").toBe(true);
    expect(leftBtn.left >= leftSel.lastLine.right - 8 && leftBtn.left <= leftSel.lastLine.right + 40, `偏左末行：按钮左沿 ${leftBtn.left.toFixed(1)} 贴近末行右端 ${leftSel.lastLine.right.toFixed(1)}`).toBe(true);
    expect(leftBtn.left, "偏左末行：按钮不按整段居中").toBeLessThan(leftCenter - 20);

    const rightSel = await selectMultilineInParagraph(page, U19_AI_PARAGRAPH.slice(0, 12), 0.76);
    expect(rightSel.lineCount, "选区应跨多行").toBeGreaterThanOrEqual(2);
    const rightBtn = await waitQuoteFloatButtonBox(page);
    const rightCenter = rightSel.bounding.left + rightSel.bounding.width / 2;
    const rightBtnCenter = rightBtn.left + rightBtn.width / 2;
    expect(rightBtn.top >= rightSel.lastLine.bottom - 2 && rightBtn.top <= rightSel.lastLine.bottom + 48, "偏右末行：按钮在末行下方").toBe(true);
    expect(rightBtnCenter, "偏右末行：按钮中心明显偏向末行右端而非整段居中").toBeGreaterThan(rightCenter + 35);
    expect(rightBtn.right, "按钮不超出视口右边缘").toBeLessThanOrEqual(U19_MOBILE.width + 1);

    await page.getByTestId("reply-quote-button").click();
    const strip = await readQuoteStripMetrics(page);
    expect(strip.stripBox.bottom, "引用小条位于输入框上方").toBeLessThanOrEqual(strip.textareaTop + 4);
    expect(strip.text, "引用小条带「引用 · 」前缀").toMatch(/引用\s*·/u);
    expect(strip.itemHeight, `单行引用小条高度 ${strip.itemHeight.toFixed(1)}px <= 44px`).toBeLessThanOrEqual(44);
    expect(strip.textHeight, `单行引用文本高度 ${strip.textHeight.toFixed(1)}px 不折行`).toBeLessThanOrEqual(28);
    expect(strip.hasRemoveButton, "引用小条带关闭按钮").toBe(true);
    expect(strip.removeButtonBox?.width ?? 0, "手机上移除引用的点按区至少 44 宽").toBeGreaterThanOrEqual(43.5);
    expect(strip.removeButtonBox?.height ?? 0, "手机上移除引用的点按区至少 44 高").toBeGreaterThanOrEqual(43.5);

    await assertU19MobileSafeViewport(page, "390×844 挂起单行引用小条");
    await page.getByRole("button", { name: /移除引用|关闭|Remove quote/iu }).first().click();
    await expect.poll(() => page.getByTestId("composer-quote-strip").count(), { message: "点关闭键移掉引用小条", timeout: 3_000 }).toBe(0);
  });
});

it("#655 U19 验收 5（引用发出后气泡渲染 补画 5-2 与决定第 83 条）：发给后台保留 > 格式，前端历史与新发用户气泡正文上方均显示带左细竖线的一行灰色小字引用", async () => {
  await withU19Board({ viewport: U19_MOBILE, locale: "zh-CN" }, async ({ page, sentTexts }) => {
    const histMetrics = await readOwnerBubbleQuoteMetrics(page, U19_HIST_OWNER_BODY, U19_HIST_QUOTE_FIRST_LINE.slice(0, 8));
    assertBubbleQuoteLine(histMetrics, "历史带引用用户气泡");

    const sel = await selectMultilineInParagraph(page, U19_AI_PARAGRAPH.slice(0, 12), 0.65);
    await waitQuoteFloatButtonBox(page);
    await page.getByTestId("reply-quote-button").click();

    const replyBody = "就这样定，右栏顺便提一下钉住";
    const textarea = page.getByTestId("composer-textarea");
    await textarea.fill(replyBody);
    await page.getByTestId("composer-send-button").click();

    await expect.poll(() => sentTexts().length, { message: "发话接口收到带引用消息", timeout: 4_000 }).toBe(1);
    const payload = sentTexts()[0] ?? "";
    expect(payload, "发给后台的文字格式保持 > Markdown 引用不变").toMatch(/^>\s/u);
    expect(payload, "发给后台的文字包含引用原文开头").toContain(sel.selectedText.slice(0, 10));
    expect(payload, "发给后台的文字以用户正文收尾").toContain(`\n\n${replyBody}`);

    await page.getByTestId("conversation-blocks").getByText(replyBody).first().waitFor({ state: "visible", timeout: 4_000 });
    const sentMetrics = await readOwnerBubbleQuoteMetrics(page, replyBody, sel.selectedText.slice(0, 8));
    assertBubbleQuoteLine(sentMetrics, "新发带引用用户气泡");
  });
});

it("#655 U19 验收 6（代码块引用 补画 5-3 与决定第 83 条）：AI 回复代码块右上角有「复制」与「引用」键，点引用挂单行小条并以 fenced code block 格式发送", async () => {
  await withU19Board({ viewport: U19_MOBILE, locale: "zh-CN" }, async ({ page, sentTexts }) => {
    const firstCodeLine = U19_AI_CODE_LINES[0] ?? "export function trimQuote";
    const actions = await readCodeBlockActions(page, firstCodeLine);
    expect(actions.copyBox, "代码块右上角应有「复制」键").not.toBeNull();
    expect(actions.quoteBox, "代码块右上角应有「引用」键").not.toBeNull();
    const copyBox = actions.copyBox ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    const quoteBox = actions.quoteBox ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    expect(Math.abs(copyBox.top - quoteBox.top), "「复制」与「引用」并排在代码块顶栏同一行").toBeLessThanOrEqual(8);
    expect(Math.min(copyBox.left, quoteBox.left), "按钮位于代码块右上角区域").toBeGreaterThan(actions.codeBlockBox.left + actions.codeBlockBox.width / 3);
    expect(Math.max(copyBox.bottom, quoteBox.bottom), "按钮位于代码正文上方头部区域").toBeLessThanOrEqual(actions.preBox.top + 8);

    const codeQuoteBtn = page.getByTestId("conversation-blocks").locator('button, [role="button"]').filter({ hasText: /^引用$|^Quote$/iu }).first();
    await codeQuoteBtn.click();

    const strip = await readQuoteStripMetrics(page);
    expect(strip.text, "代码块引用挂进带「引用 · 」前缀的单行小条").toMatch(/引用\s*·/u);
    expect(strip.text, "单行引用小条含代码首行内容").toContain("trimQuote");
    expect(strip.itemHeight, "代码块引用小条高度保持单行 <= 44px").toBeLessThanOrEqual(44);

    const replyBody = "这里截断长度改成 24";
    await page.getByTestId("composer-textarea").fill(replyBody);
    await page.getByTestId("composer-send-button").click();

    await expect.poll(() => sentTexts().length, { message: "代码块引用消息发出", timeout: 4_000 }).toBe(1);
    const payload = sentTexts()[0] ?? "";
    expect(payload, "发给后台包含 fenced code block 起始围栏").toMatch(/^>\s*```/u);
    for (const line of U19_AI_CODE_LINES) {
      expect(payload, `发给后台包含完整代码行：${line}`).toContain(`> ${line}`);
    }
    expect(payload, "发给后台包含用户回复正文").toContain(`\n\n${replyBody}`);
    await expect.poll(() => page.getByTestId("composer-quote-strip").count(), { message: "发送后引用小条清空", timeout: 3_000 }).toBe(0);
  });
});
