import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  COMPOSER_BROWSER_HELPERS,
  boxesOverlap,
  findSeparatorsAboveCapsule,
  readComposerGeometry,
  settleFrames,
  withComposerBoard,
  type ComposerLocale,
} from "./board-composer-test-fixture.ts";

// #401 验收标准第 1–4、6 条（#1015 更新为上下卡片布局与 36px 按钮）：
// 宽屏 1280px 卡片上限与无分隔线、36px 圆形按钮与双语可读名字、纯空白停用与发送可用性（m1）、多行长高与滚轮、503 原位报错、390 窄屏零重叠。
const WIDE = { width: 1440, height: 900 } as const;
const NARROW = { width: 390, height: 844 } as const;
const READING_COL_PX = 1280;
const COMPOSER_BTN_PX = 36;
const TEXTAREA_MAX_PX = 180;
const SEND_PATH = "/api/agents/m1:t1/messages";
const SEND_ERROR_MESSAGE = "AI 状态已变化，当前不允许发话或传图。";
const NEAR_COMPOSER_PX = 40;

const EXPECTED_NAMES: Readonly<
  Record<ComposerLocale, { readonly paste: string; readonly attach: string; readonly stop: string; readonly send: string }>
> = {
  "zh-CN": { paste: "粘贴剪贴板内容", attach: "加附件", stop: "叫停", send: "发送" },
  en: { paste: "Paste from clipboard", attach: "Add attachment", stop: "Stop", send: "Send" },
};

const ButtonShapeSchema = z.object({ width: z.number(), height: z.number(), minCornerRadius: z.number() });
type ButtonShape = z.infer<typeof ButtonShapeSchema>;

const TextareaStateSchema = z.object({
  resize: z.string(), height: z.number(), scrollTop: z.number(), scrollHeight: z.number(), clientHeight: z.number(),
});
type TextareaState = z.infer<typeof TextareaStateSchema>;

const InlineErrorSchema = z.object({
  rendered: z.string(),
  textColor: z.string(),
  dangerFg: z.string(),
  lineCount: z.number(),
  text: z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() }),
  capsule: z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() }),
  backgrounds: z.array(z.object({ color: z.string(), alpha: z.number(), image: z.string() })),
});
type InlineError = z.infer<typeof InlineErrorSchema>;

async function readNamedButtonShape(page: Page, label: string): Promise<ButtonShape> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {${COMPOSER_BROWSER_HELPERS}
    const btns = Array.from(document.querySelectorAll('[data-testid="message-composer"] .composer-capsule button'));
    const el = btns.find((b) => b.getAttribute("aria-label") === ${JSON.stringify(label)});
    if (!el) throw new Error("missing button " + ${JSON.stringify(label)});
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    const toPx = (v, basis) => v.endsWith("%") ? (parseFloat(v) / 100) * basis : parseFloat(v);
    const corner = (value) => {
      const [h, v = h] = value.trim().split(/\\s+/);
      return Math.min(toPx(h, r.width), toPx(v, r.height));
    };
    const corners = [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius].map(corner);
    return { width: r.width, height: r.height, minCornerRadius: Math.min(...corners) };
  })()`);
  return ButtonShapeSchema.parse(raw);
}

async function readButtonShape(page: Page, testId: string): Promise<ButtonShape> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {${COMPOSER_BROWSER_HELPERS}
    const el = byTestId(${JSON.stringify(testId)});
    if (el === null) throw new Error("missing ${testId}");
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    const toPx = (v, basis) => v.endsWith("%") ? (parseFloat(v) / 100) * basis : parseFloat(v);
    const corner = (value) => {
      const [h, v = h] = value.trim().split(/\\s+/);
      return Math.min(toPx(h, r.width), toPx(v, r.height));
    };
    const corners = [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius].map(corner);
    return { width: r.width, height: r.height, minCornerRadius: Math.min(...corners) };
  })()`);
  return ButtonShapeSchema.parse(raw);
}

async function readTextarea(page: Page): Promise<TextareaState> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {${COMPOSER_BROWSER_HELPERS}
    const el = byTestId("composer-textarea");
    if (el === null) throw new Error("missing composer-textarea");
    return {
      resize: getComputedStyle(el).resize, height: el.getBoundingClientRect().height,
      scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
    };
  })()`);
  return TextareaStateSchema.parse(raw);
}

async function readInlineError(page: Page, message: string): Promise<InlineError> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {${COMPOSER_BROWSER_HELPERS}
    const message = ${JSON.stringify(message)};
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node = null;
    for (let n = walker.nextNode(); n !== null && node === null; n = walker.nextNode()) if (n.data.includes(message)) node = n;
    if (node === null) throw new Error("error text not on the page");
    const host = node.parentElement;
    const textarea = byTestId("composer-textarea");
    let row = host;
    while (row.parentElement !== null && !row.parentElement.contains(textarea)) row = row.parentElement;
    const backgrounds = [];
    for (let el = host; ; el = el.parentElement) {
      const s = getComputedStyle(el);
      backgrounds.push({ color: s.backgroundColor, alpha: alphaOf(s.backgroundColor), image: s.backgroundImage });
      if (el === row) break;
    }
    const generated = (el, pseudo) => {
      const c = getComputedStyle(el, pseudo).content;
      const m = /^"([\\s\\S]*)"$/.exec(c ?? "");
      return m === null ? "" : m[1];
    };
    const renderedText = (el) => {
      if (getComputedStyle(el).display === "none") return "";
      let out = generated(el, "::before");
      for (const child of el.childNodes) out += child.nodeType === 3 ? child.data : child.nodeType === 1 ? renderedText(child) : "";
      return out + generated(el, "::after");
    };
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0).sort((a, b) => a.top - b.top);
    let lineCount = 0;
    let lineBottom = -Infinity;
    for (const r of rects) { if (r.top >= lineBottom - 2) { lineCount += 1; lineBottom = r.bottom; } else lineBottom = Math.max(lineBottom, r.bottom); }
    const probe = document.createElement("span");
    probe.style.color = "var(--color-danger-fg)";
    document.body.appendChild(probe);
    const dangerFg = getComputedStyle(probe).color;
    probe.remove();
    const t = range.getBoundingClientRect();
    return {
      rendered: renderedText(row), textColor: getComputedStyle(host).color, dangerFg, lineCount,
      text: { left: t.left, top: t.top, right: t.right, bottom: t.bottom }, capsule: box(capsuleOf()), backgrounds,
    };
  })()`);
  return InlineErrorSchema.parse(raw);
}

const linesOf = (count: number): string => [...Array(count).keys()].map((i) => `第 ${String(i + 1)} 行`).join("\n");

function assertCircularButton(shape: ButtonShape, label: string): void {
  expect.soft(shape.width, `${label} 宽 ${String(COMPOSER_BTN_PX)}px`).toBeCloseTo(COMPOSER_BTN_PX, 0);
  expect.soft(shape.height, `${label} 高 ${String(COMPOSER_BTN_PX)}px`).toBeCloseTo(COMPOSER_BTN_PX, 0);
  expect.soft(shape.minCornerRadius, `${label} 四个圆角都不小于 ${String(COMPOSER_BTN_PX / 2)}px`)
    .toBeGreaterThanOrEqual(COMPOSER_BTN_PX / 2 - 0.01);
}

async function verifyCapsuleButtonsAndAutoGrow(page: Page): Promise<void> {
  const g = await readComposerGeometry(page);
  expect.soft(g.capsule.width, `发话框宽度不超过 ${String(READING_COL_PX)}px`).toBeLessThanOrEqual(READING_COL_PX + 0.5);
  const leftGap = g.capsule.left - g.main.left;
  const rightGap = g.main.right - g.capsule.right;
  expect.soft(Math.abs(leftGap - rightGap), `发话框在主区左右留白相等（左 ${leftGap.toFixed(1)}px，右 ${rightGap.toFixed(1)}px）`)
    .toBeLessThanOrEqual(2);
  expect.soft(await findSeparatorsAboveCapsule(page, g), "胶囊上方 80px 内没有横跨主区的分隔线").toEqual([]);

  assertCircularButton(await readNamedButtonShape(page, EXPECTED_NAMES["zh-CN"].paste), "paste");
  assertCircularButton(await readNamedButtonShape(page, EXPECTED_NAMES["zh-CN"].attach), "attach");
  assertCircularButton(await readButtonShape(page, "stop-agent-button"), "stop-agent-button");
  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("一行字");
  assertCircularButton(await readButtonShape(page, "composer-send-button"), "composer-send-button");

  const oneLine = await readTextarea(page);
  expect.soft(oneLine.resize, "输入框不能手动拖高（resize: none）").toBe("none");
  await textarea.fill(linesOf(5));
  const fiveLines = await readTextarea(page);
  expect.soft(oneLine.height, `一行字时（${oneLine.height.toFixed(1)}px）比 5 行后（${fiveLines.height.toFixed(1)}px）矮`)
    .toBeLessThan(fiveLines.height - 0.5);

  await textarea.fill(linesOf(30));
  const thirtyLines = await readTextarea(page);
  expect.soft(thirtyLines.height, `30 行后高度不超过 ${String(TEXTAREA_MAX_PX)}px`).toBeLessThanOrEqual(TEXTAREA_MAX_PX + 0.5);
  expect(thirtyLines.scrollHeight, "30 行后内容比框高").toBeGreaterThan(thirtyLines.clientHeight);
  await page.evaluate(`(() => { document.querySelector('[data-testid="composer-textarea"]').scrollTop = 0; })()`);
  await textarea.hover();
  await page.mouse.wheel(0, 400);
  await expect.poll(async () => (await readTextarea(page)).scrollTop, { message: "30 行后滚轮能滚动输入框", timeout: 2_000 })
    .toBeGreaterThan(0);
  await textarea.fill("");
}

async function verifyNarrowGeometryAndSendError(page: Page): Promise<void> {
  await page.setViewportSize(NARROW);
  const ng = await readComposerGeometry(page);
  for (const [label, b] of [["发话框", ng.capsule], ["加图按钮", ng.addImage], ["输入框", ng.textarea], ["发送按钮", ng.send]] as const) {
    expect.soft(b.left, `${label}左沿不超出屏幕`).toBeGreaterThanOrEqual(-0.5);
    expect.soft(b.right, `${label}右沿不超出屏幕`).toBeLessThanOrEqual(NARROW.width + 0.5);
  }
  expect.soft(boxesOverlap(ng.addImage, ng.textarea), "加图按钮与输入框不重叠").toBe(false);
  expect.soft(boxesOverlap(ng.send, ng.textarea), "发送按钮与输入框不重叠").toBe(false);
  expect.soft(boxesOverlap(ng.addImage, ng.send), "加图与发送按钮不重叠").toBe(false);

  await page.setViewportSize(WIDE);
  await page.route((url) => decodeURIComponent(url.pathname) === SEND_PATH, (route) => route.fulfill({
    status: 409,
    contentType: "application/json",
    body: JSON.stringify({
      defined: true, status: 409, code: "AGENT_STATUS_NOT_SENDABLE", message: "AGENT_STATUS_NOT_SENDABLE",
      data: { params: { agentId: "m1:t1", currentStatus: "waiting", waitingKind: "approval" }, retryable: false, aiHint: "wait_for_sendable_status" },
    }),
  }));
  await page.getByTestId("composer-textarea").fill("这句会发失败");
  await page.getByTestId("composer-send-button").click();
  await page.getByText(SEND_ERROR_MESSAGE).waitFor({ state: "visible" });

  const shown = await readInlineError(page, SEND_ERROR_MESSAGE);
  const triangleAt = shown.rendered.indexOf("▲");
  expect.soft(triangleAt, `报错前面有 ▲（这一行渲染出的文字：「${shown.rendered}」）`).toBeGreaterThanOrEqual(0);
  expect.soft(triangleAt, "▲ 在报错文字前面").toBeLessThan(shown.rendered.indexOf(SEND_ERROR_MESSAGE));
  expect.soft(shown.textColor, "报错文字颜色等于 --color-danger-fg").toBe(shown.dangerFg);
  expect.soft(shown.backgrounds.filter((b) => b.alpha > 0 || b.image !== "none"), "报错这一行从文字到外框背景都透明（不是满红块）").toEqual([]);
  expect.soft(shown.lineCount, "报错文字一行显示").toBe(1);
  const gap = Math.max(0, shown.capsule.top - shown.text.bottom, shown.text.top - shown.capsule.bottom);
  expect.soft(gap, `报错紧挨发话框（上下相距不超过 ${String(NEAR_COMPOSER_PX)}px）`).toBeLessThanOrEqual(NEAR_COMPOSER_PX);
  const sharedWidth = Math.min(shown.text.right, shown.capsule.right) - Math.max(shown.text.left, shown.capsule.left);
  expect.soft(sharedWidth, "报错和发话框左右位置有重叠（在发话框旁边，不在别处）").toBeGreaterThan(0);
}

it("验收 1–4、6 归并：胶囊留白与无分隔线、36px 圆钮、纯空白停用发送（m1）、自动长高与滚轮、窄屏不重叠、503 原位报错", async () => {
  await withComposerBoard({ viewport: WIDE, locales: ["zh-CN"] }, async (board) => {
    const { page } = board;
    await verifyCapsuleButtonsAndAutoGrow(page);

    const textarea = page.getByTestId("composer-textarea");
    await textarea.fill(" ");
    const send = page.getByTestId("composer-send-button");
    expect(await send.isDisabled(), "纯空白输入时发送按钮停用").toBe(true);
    await textarea.fill("");
    await textarea.pressSequentially("好");
    await expect.poll(() => send.isDisabled(), { message: "输入一个字后发送按钮可用", timeout: 2_000 }).toBe(false);
    await send.click();
    await expect.poll(() => board.sentToTerminal(), { message: "点发送后终端收到这个字", timeout: 3_000 }).toEqual(["好"]);
    await expect.poll(() => textarea.inputValue(), { message: "发送完成后输入框清空", timeout: 3_000 }).toBe("");

    await verifyNarrowGeometryAndSendError(page);
  });
});

it("验收 2 可读名字：中英文下粘贴键、加附件键、停止键及打字后的发送键可读名字准确", async () => {
  await withComposerBoard({ viewport: WIDE, locales: ["zh-CN", "en"] }, async ({ page }, locale) => {
    const names = EXPECTED_NAMES[locale];
    for (const name of [names.paste, names.attach] as const) {
      const byName = page.getByTestId("message-composer").locator(".composer-capsule").getByRole("button", { name, exact: true });
      await expect.poll(() => byName.count(), { message: `${locale} 下有且只有一个可读名字为「${name}」的按钮`, timeout: 2_000 }).toBe(1);
    }
    const stopByName = page.getByRole("button", { name: names.stop, exact: true });
    await expect.poll(() => stopByName.count(), { message: `${locale} 下有且只有一个可读名字为「${names.stop}」的按钮`, timeout: 2_000 }).toBe(1);
    expect(await stopByName.getAttribute("data-testid"), `${locale}「${names.stop}」就是 stop-agent-button`).toBe("stop-agent-button");
    await page.getByTestId("composer-textarea").fill("a");
    const sendByName = page.getByRole("button", { name: names.send, exact: true });
    await expect.poll(() => sendByName.count(), { message: `${locale} 打字后有且只有一个「${names.send}」按钮`, timeout: 2_000 }).toBe(1);
    expect(await sendByName.getAttribute("data-testid"), `${locale}「${names.send}」就是 composer-send-button`).toBe("composer-send-button");
  });
});
