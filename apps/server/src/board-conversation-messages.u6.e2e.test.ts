import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { buildU6HistoryRecords } from "./board-conversation-u6-records-test-fixture.ts";
import {
  U6_DESKTOP,
  U6_MOBILE,
  listTogglesBetween,
  openU6Conversation,
  withU6Board,
  type U6TerminalSpec,
} from "./board-conversation-u6-test-fixture.ts";
import { readLeftColumnBox, readTokenColor } from "./board-shell-test-fixture.ts";

// #643 U6 验收测试（消息气泡、正文 16px/1.6 排版、空状态补画 7-2、改文件差异补画 4、#613 安全区与 1280×800 不回归）。

const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;
const KEYBOARD_OPEN_HEIGHT = 520;
const DESKTOP_CONTENT_MAX_PX = 1280;

const MSG_TERMINALS: readonly U6TerminalSpec[] = [
  { address: "t1", name: "u6-history-bot", project: "u6-repo", state: "idle", records: buildU6HistoryRecords() },
  { address: "t5", name: "u6-empty-bot", project: "u6-repo", state: "idle", turn: 0 },
];

const MsgLayoutSchema = z.object({
  ownerBubbleLeft: z.number(), ownerBubbleRight: z.number(), ownerBubbleBordered: z.boolean(),
  aiLeft: z.number(), aiRight: z.number(), aiWidth: z.number(), aiFontSize: z.number(), aiLineHeight: z.number(),
  aiPaintedCount: z.number(), aiBorderedCount: z.number(),
});

const EmptyLayoutSchema = z.object({
  text: z.string(), emptyCenterX: z.number(), bodyCenterX: z.number(),
  emptyTop: z.number(), bodyTop: z.number(), composerVisible: z.boolean(),
});

const DiffInspectSchema = z.object({
  addVisible: z.boolean(), delVisible: z.boolean(), addMono: z.boolean(),
  addColorHit: z.boolean(), addBgHit: z.boolean(), delColorHit: z.boolean(), delBgHit: z.boolean(),
  nestedFourSidedBorders: z.number(),
});

const ViewportSafeSchema = z.object({
  innerHeight: z.number(), scrollHeight: z.number(), scrollWidth: z.number(), clientWidth: z.number(),
  scrollY: z.number(), headerTop: z.number(), lastBottom: z.number(), textareaTop: z.number(), textareaBottom: z.number(),
});

async function readMessageLayout(page: Page): Promise<z.infer<typeof MsgLayoutSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    if (view === null) throw new Error("missing conversation-view");
    const isClear = (c) => c === "transparent" || /^rgba\\(.*,\\s*0\\)$/.test(c);
    const hasBorder = (el) => { const s = getComputedStyle(el); return ["Top", "Right", "Bottom", "Left"].some((k) => (parseFloat(s["border" + k + "Width"]) || 0) > 0); };
    const findHost = (needle) => {
      const w = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n !== null; n = w.nextNode()) if (n.data.includes(needle) && n.parentElement !== null && n.parentElement.closest("header, textarea") === null) return n.parentElement;
      throw new Error("missing text node: " + needle);
    };
    const [ownerHost, aiHost] = [findHost("U6_OWNER_BUBBLE_MSG"), findHost("U6_FINAL_REPLY_MARK")];
    const scroll = view.querySelector('[data-testid="conversation-scroll"]') ?? view;
    ownerHost.scrollIntoView({ block: "center", behavior: "instant" });
    let bubble = null;
    for (let cur = ownerHost; cur !== null && cur !== scroll; cur = cur.parentElement) if (!isClear(getComputedStyle(cur).backgroundColor)) { bubble = cur; break; }
    if (bubble === null) throw new Error("owner message has no painted bubble");
    const ob = bubble.getBoundingClientRect();
    aiHost.scrollIntoView({ block: "center", behavior: "instant" });
    const [aiBox, aiCs] = [aiHost.getBoundingClientRect(), getComputedStyle(aiHost)];
    let aiPainted = 0; let aiBordered = 0;
    for (let cur = aiHost; cur !== null && cur !== scroll; cur = cur.parentElement) {
      if (cur.getBoundingClientRect().width > scroll.clientWidth + 2) break;
      if (!isClear(getComputedStyle(cur).backgroundColor)) aiPainted += 1;
      if (hasBorder(cur)) aiBordered += 1;
      if (cur.tagName === "ARTICLE") break;
    }
    return {
      ownerBubbleLeft: ob.left, ownerBubbleRight: ob.right, ownerBubbleBordered: hasBorder(bubble),
      aiLeft: aiBox.left, aiRight: aiBox.right, aiWidth: aiBox.width,
      aiFontSize: parseFloat(aiCs.fontSize) || 0, aiLineHeight: parseFloat(aiCs.lineHeight) || 0,
      aiPaintedCount: aiPainted, aiBorderedCount: aiBordered,
    };
  })()`);
  return MsgLayoutSchema.parse(raw);
}

async function readEmptyStateLayout(page: Page): Promise<z.infer<typeof EmptyLayoutSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    if (view === null) throw new Error("missing conversation-view");
    const [header, ta, scroll] = [view.querySelector("header"), view.querySelector('[data-testid="composer-textarea"]'), view.querySelector('[data-testid="conversation-scroll"]') ?? view];
    const target = view.querySelector('[data-testid="conversation-empty"]')
      ?? [...view.querySelectorAll("h2, h3, h4, p, div")].find((el) => el.closest("header") === null && (el.textContent ?? "").includes("还没有对话内容")) ?? null;
    if (target === null) throw new Error("missing empty state element");
    const [er, br, tr] = [target.getBoundingClientRect(), scroll.getBoundingClientRect(), ta !== null ? ta.getBoundingClientRect() : null];
    return {
      text: (target.textContent ?? "").replace(/\\s+/g, " ").trim(),
      emptyCenterX: (er.left + er.right) / 2, bodyCenterX: (br.left + br.right) / 2,
      emptyTop: er.top, bodyTop: header !== null ? header.getBoundingClientRect().bottom : br.top,
      composerVisible: tr !== null && tr.width > 0 && tr.height > 0,
    };
  })()`);
  return EmptyLayoutSchema.parse(raw);
}

async function inspectExpandedDiff(
  page: Page,
  tokens: { readonly addFg: string; readonly addBg: string; readonly delFg: string; readonly delBg: string },
): Promise<z.infer<typeof DiffInspectSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`((tk) => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    if (view === null) throw new Error("missing conversation-view");
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const fourSided = (el) => { const s = getComputedStyle(el); return ["Top", "Right", "Bottom", "Left"].every((k) => (parseFloat(s["border" + k + "Width"]) || 0) > 0); };
    const findVis = (needle) => {
      const w = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n !== null; n = w.nextNode()) if (n.data.includes(needle) && n.parentElement !== null && visible(n.parentElement)) return n.parentElement;
      return null;
    };
    const [addEl, delEl] = [findVis("u6-add-1"), findVis("old-u6-del-1")];
    const chain = (el) => {
      const arr = [];
      for (let cur = el; cur !== null && cur !== view; cur = cur.parentElement) { arr.push(cur); if (cur.getAttribute("data-block-id") !== null || cur.parentElement === view) break; }
      return arr;
    };
    const [addChain, delChain] = [addEl !== null ? chain(addEl) : [], delEl !== null ? chain(delEl) : []];
    const common = addChain.find((el) => delChain.includes(el)) ?? null;
    let nested = 0;
    if (common !== null) {
      const boxEls = [common, ...common.querySelectorAll("*")].filter((el) => visible(el) && fourSided(el));
      nested = boxEls.filter((el) => boxEls.some((other) => other !== el && other.contains(el))).length;
    }
    return {
      addVisible: addEl !== null, delVisible: delEl !== null,
      addMono: addEl !== null && /mono|menlo|consolas|courier|sfmono/iu.test(getComputedStyle(addEl).fontFamily),
      addColorHit: addChain.some((el) => getComputedStyle(el).color === tk.addFg),
      addBgHit: addChain.some((el) => getComputedStyle(el).backgroundColor === tk.addBg),
      delColorHit: delChain.some((el) => getComputedStyle(el).color === tk.delFg),
      delBgHit: delChain.some((el) => getComputedStyle(el).backgroundColor === tk.delBg),
      nestedFourSidedBorders: nested,
    };
  })(${JSON.stringify(tokens)})`);
  return DiffInspectSchema.parse(raw);
}

async function readSafeMetrics(page: Page): Promise<z.infer<typeof ViewportSafeSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const d = document.documentElement;
    const header = document.querySelector('[data-testid="conversation-view"] header');
    const ta = document.querySelector('[data-testid="composer-textarea"]');
    const send = document.querySelector('[data-testid="composer-send-button"]');
    if (header === null || ta === null || send === null) throw new Error("missing conversation nodes");
    const [tr, sr] = [ta.getBoundingClientRect(), send.getBoundingClientRect()];
    const cap = ta.closest(".composer-capsule");
    const cr = cap !== null ? cap.getBoundingClientRect() : tr;
    return {
      innerHeight: window.innerHeight, scrollHeight: d.scrollHeight, scrollWidth: d.scrollWidth, clientWidth: d.clientWidth,
      scrollY: window.scrollY, headerTop: header.getBoundingClientRect().top,
      lastBottom: Math.max(cr.bottom, tr.bottom, sr.bottom), textareaTop: tr.top, textareaBottom: tr.bottom,
    };
  })()`);
  return ViewportSafeSchema.parse(raw);
}

async function setSafeAndVv(page: Page, opts: { readonly top?: number; readonly bottom?: number; readonly vvHeight?: number }): Promise<void> {
  await page.evaluate(`((opts) => {
    if (opts.top !== undefined) document.documentElement.style.setProperty("--space-safe-top", opts.top + "px");
    if (opts.bottom !== undefined) document.documentElement.style.setProperty("--space-safe-bottom", opts.bottom + "px");
    if (opts.vvHeight !== undefined) {
      const vv = window.visualViewport;
      if (vv === null || vv === undefined) throw new Error("missing visualViewport");
      let st = window.__orcaU6Vv;
      if (st === undefined) {
        st = { height: window.innerHeight, offsetTop: 0 };
        window.__orcaU6Vv = st;
        Object.defineProperty(vv, "height", { configurable: true, get: () => st.height });
        Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => st.offsetTop });
        Object.defineProperty(vv, "pageTop", { configurable: true, get: () => st.offsetTop });
      }
      st.height = opts.vvHeight;
      vv.dispatchEvent(new Event("resize"));
      vv.dispatchEvent(new Event("scroll"));
    }
  })(${JSON.stringify(opts)})`);
  await settleFrames(page);
}

it("#643 验收（消息气泡、正文 16px/1.6 排版与空状态补画 7-2）：手机与电脑均满足右贴气泡、无气泡全宽正文与居中空提示", async () => {
  await withU6Board({ terminals: MSG_TERMINALS }, async ({ openPage }) => {
    for (const [label, vp] of [["手机 390×844", U6_MOBILE], ["电脑 1280×800", U6_DESKTOP]] as const) {
      const page = await openPage(vp);
      await openU6Conversation(page, "m1:t1");
      await page.getByTestId("conversation-view").getByText("U6_FINAL_REPLY_MARK").waitFor({ state: "visible", timeout: 5_000 });
      const m = await readMessageLayout(page);
      expect.soft(m.ownerBubbleBordered, `${label} 交办人气泡无边框`).toBe(false);
      expect.soft(Math.abs(m.ownerBubbleRight - m.aiRight), `${label} 交办人气泡右沿贴阅读栏右沿`).toBeLessThanOrEqual(3);
      expect.soft(m.ownerBubbleLeft, `${label} 交办人气泡靠右显示`).toBeGreaterThan(m.aiLeft + 16);
      expect.soft(m.aiPaintedCount, `${label} AI 回复无气泡底色`).toBe(0);
      expect.soft(m.aiBorderedCount, `${label} AI 回复无边框`).toBe(0);
      expect.soft(m.aiFontSize, `${label} AI 回复正文字号为 16px`).toBeCloseTo(16, 0);
      expect.soft(m.aiLineHeight / Math.max(m.aiFontSize, 1), `${label} AI 回复行高比约 1.7（决定第 87 条）`).toBeGreaterThanOrEqual(1.62);
      expect.soft(m.aiLineHeight / Math.max(m.aiFontSize, 1), `${label} AI 回复行高比约 1.7（决定第 87 条）`).toBeLessThanOrEqual(1.78);
      const desktopIssues: string[] = [];
      if (vp.width === U6_DESKTOP.width) {
        if ((await readLeftColumnBox(page)) === null) desktopIssues.push("电脑左栏未常开");
        if (m.aiWidth > DESKTOP_CONTENT_MAX_PX + 2) desktopIssues.push(`电脑正文宽度 ${m.aiWidth.toFixed(1)}px > 1280px`);
      }
      expect.soft(desktopIssues, `${label} 电脑布局不回归`).toEqual([]);
      await openU6Conversation(page, "m1:t5");
      const empty = await readEmptyStateLayout(page);
      expect.soft(empty.text, `${label} 空状态含轻提示文字`).toMatch(/还没有对话内容/u);
      expect.soft(Math.abs(empty.emptyCenterX - empty.bodyCenterX), `${label} 空状态水平居中`).toBeLessThanOrEqual(12);
      expect.soft(empty.emptyTop, `${label} 空状态在正文区内`).toBeGreaterThan(empty.bodyTop + 20);
      expect.soft(empty.composerVisible, `${label} 空状态下方输入框可用`).toBe(true);
      await page.context().close();
    }
  });
});

it("#643 验收（改文件差异补画 4）：单文件与连着多文件收起一行含 +N/-M，点开绿增红删等宽无套框，再点收起", async () => {
  await withU6Board({ terminals: MSG_TERMINALS }, async ({ openPage }) => {
    const page = await openPage(U6_MOBILE);
    await openU6Conversation(page, "m1:t1");
    await page.getByTestId("conversation-view").getByText("U6_FINAL_REPLY_MARK").waitFor({ state: "visible", timeout: 5_000 });
    const [addFg, addBg, delFg, delBg] = await Promise.all([
      readTokenColor(page, "--color-diff-added-fg"), readTokenColor(page, "--color-diff-added-bg"),
      readTokenColor(page, "--color-diff-removed-fg"), readTokenColor(page, "--color-diff-removed-bg"),
    ]);
    const toggles = page.getByTestId("conversation-view").locator('button[aria-expanded], [role="button"][aria-expanded]');
    const single = await listTogglesBetween(page, "U6_DIFF_SINGLE_INTRO", "U6_DIFF_MULTI_INTRO");
    expect(single.length, "单文件改写收起态只占 1 个折叠条").toBe(1);
    const s0 = single[0];
    if (s0 === undefined) throw new Error("missing single diff toggle");
    expect(s0.expanded, "单文件默认收起").toBe("false");
    expect(s0.text, "单文件收起行含修改摘要与文件名").toMatch(/修改.*u6-single-diff\.css/u);
    expect(s0.text, "单文件收起行含 +3 与 -2").toMatch(/\+3.*[-\u2212]2/u);
    expect(s0.height, "单文件收起行保持单行紧凑").toBeLessThanOrEqual(48);
    expect(await page.getByText("u6-add-1").isVisible(), "收起态不展示增删行").toBe(false);

    await toggles.nth(s0.idx).click();
    const diff = await inspectExpandedDiff(page, { addFg, addBg, delFg, delBg });
    expect.soft(diff.addVisible && diff.delVisible, "点开后展示新增行与删除行").toBe(true);
    expect.soft(diff.addMono, "差异行使用等宽字体").toBe(true);
    expect.soft(diff.addColorHit && diff.addBgHit, "新增行使用 --color-diff-added-fg/bg").toBe(true);
    expect.soft(diff.delColorHit && diff.delBgHit, "删除行使用 --color-diff-removed-fg/bg").toBe(true);
    expect.soft(diff.nestedFourSidedBorders, "点开差异不套多层四边框").toBe(0);
    await toggles.nth(s0.idx).click();
    expect(await page.getByText("u6-add-1").isVisible(), "再点一次收起差异行").toBe(false);

    const multi = await listTogglesBetween(page, "U6_DIFF_MULTI_INTRO", "U6_FINAL_REPLY_MARK");
    expect(multi.length, "连着 2 个改文件收起时合成 1 行").toBe(1);
    const m0 = multi[0];
    if (m0 === undefined) throw new Error("missing multi diff toggle");
    expect(m0.text, "连着多文件收起显示修改了 2 个文件").toMatch(/修改了\s*2\s*个文件/u);
    await toggles.nth(m0.idx).click();
    const viewText = await page.getByTestId("conversation-view").innerText();
    expect.soft(viewText, "展开后含两个文件名与各自 +N/-M").toMatch(/u6-multi-a\.ts[\s\S]*\+2[\s\S]*[-\u2212]1/u);
    expect.soft(viewText, "展开后含第二个文件名与 +1/-3").toMatch(/u6-multi-b\.ts[\s\S]*\+1[\s\S]*[-\u2212]3/u);
    await toggles.nth(m0.idx).click();
    expect(await page.getByText("u6-multi-a-add1").isVisible(), "多文件再点一次收起").toBe(false);
    await page.context().close();
  });
});

it("#643 共用验收（#613 手机 390×844 安全区与视口锁定）：注入 59px/34px 无横向溢出且键盘 844→520 正常恢复", async () => {
  await withU6Board({ terminals: MSG_TERMINALS }, async ({ openPage }) => {
    const page = await openPage(U6_MOBILE);
    await openU6Conversation(page, "m1:t1");
    await page.getByTestId("conversation-view").getByText("U6_FINAL_REPLY_MARK").waitFor({ state: "visible", timeout: 5_000 });
    await setSafeAndVv(page, { top: SAFE_TOP_PX, bottom: SAFE_BOTTOM_PX });
    await page.evaluate("window.scrollTo(0, 200)");
    const m = await readSafeMetrics(page);
    const gap = m.innerHeight - m.lastBottom;
    expect.soft(m.scrollHeight, "锁视口 scrollHeight <= innerHeight + 1").toBeLessThanOrEqual(m.innerHeight + 1);
    expect.soft(m.scrollWidth, "无横向溢出 scrollWidth <= clientWidth + 1").toBeLessThanOrEqual(m.clientWidth + 1);
    expect.soft(m.scrollY, "文档纵向不滚动").toBeLessThanOrEqual(1);
    expect.soft(m.headerTop, "页头顶边在 59–79px").toBeGreaterThanOrEqual(SAFE_TOP_PX - 0.5);
    expect.soft(m.headerTop, "页头顶边在 59–79px").toBeLessThanOrEqual(SAFE_TOP_PX + 20.5);
    expect.soft(gap, "最下面内容离屏底 34–50px").toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 0.5);
    expect.soft(gap, "最下面内容离屏底 34–50px").toBeLessThanOrEqual(SAFE_BOTTOM_PX + 16.5);

    await page.getByTestId("composer-textarea").click();
    await setSafeAndVv(page, { vvHeight: KEYBOARD_OPEN_HEIGHT });
    const openM = await readSafeMetrics(page);
    expect.soft(openM.textareaTop, "键盘弹起时输入框在可见区顶部内").toBeGreaterThanOrEqual(0);
    expect.soft(openM.textareaBottom, "键盘弹起时输入框底边在 520px 内").toBeLessThanOrEqual(KEYBOARD_OPEN_HEIGHT + 1);

    await page.evaluate("if (document.activeElement instanceof HTMLElement) document.activeElement.blur()");
    await setSafeAndVv(page, { vvHeight: U6_MOBILE.height });
    const closedM = await readSafeMetrics(page);
    expect.soft(closedM.scrollHeight, "键盘收起后整页不高于视口").toBeLessThanOrEqual(U6_MOBILE.height + 1);
    expect.soft(closedM.scrollY, "键盘收起后 scrollY 回顶").toBeLessThanOrEqual(1);
    await page.context().close();
  });
});
