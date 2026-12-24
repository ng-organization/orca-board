import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { resolveLocalMachineDisplayName } from "./adapters/config.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { NARROW, withConversationBoard } from "./board-conversation-style-test-fixture.ts";
import {
  U5_DESKTOP,
  U5_MOBILE,
  conversationHeaderMenuTrigger,
  openAgentConversation,
  withU5Board,
  type U5Locale,
  type U5TerminalSpec,
  type U5Viewport,
} from "./board-conversation-u5-test-fixture.ts";
import { readLeftColumnBox, readTokenColor } from "./board-shell-test-fixture.ts";

// #642 验收测试（页头）：小字三段与无角色省略、三种等你可见字/读屏/悬停、状态字色仅在等你和出错、
// 48 字长名省略不撑宽、旧平铺按钮收进「⋯」且停止键暂留、#613 手机安全区视口锁与电脑 1280×800 不回归。

const LONG_NAME = "conversation-header-very-long-agent-name-u5-0642";
const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;
const KEYBOARD_OPEN_HEIGHT = 520;
const DESKTOP_CONTENT_MAX_PX = 1280;

const HEADER_TERMINALS: readonly U5TerminalSpec[] = [
  { address: "t1", name: "liaison-bot", project: "alpha-repo", state: "working", provider: "claude-code", labels: { role: "liaison" } },
  { address: "t2", name: "reply-bot", project: "alpha-repo", state: "done", provider: "claude-code" },
  { address: "t3", name: "idle-agy", project: "alpha-repo", state: "idle", provider: "agy" },
  { address: "t4", name: "unknown-bot", project: "alpha-repo", state: "unreported", provider: "claude-code" },
  { address: "t5", name: "wait-approve", project: "alpha-repo", state: "permission", provider: "claude-code" },
  { address: "t6", name: "wait-answer", project: "alpha-repo", state: "question", provider: "claude-code" },
  { address: "t7", name: "wait-login", project: "alpha-repo", state: "auth", provider: "claude-code" },
  { address: "t8", name: "error-bot", project: "alpha-repo", state: "error", provider: "claude-code" },
  { address: "t9", name: LONG_NAME, project: "alpha-repo", state: "working", provider: "claude-code", labels: { role: "worker" } },
];

const HeaderSnapshotSchema = z.object({
  titleText: z.string(), titleBottom: z.number(), titleHeight: z.number(),
  titleTextOverflow: z.string(), titleWhiteSpace: z.string(), titleOverflowX: z.string(),
  titleScrollWidth: z.number(), titleClientWidth: z.number(),
  metaText: z.string(), metaTop: z.number(), statusColor: z.string(), providerColor: z.string(),
  statusAriaLabels: z.array(z.string()), statusTitles: z.array(z.string()),
  buttonRights: z.array(z.number()), buttonTexts: z.array(z.string()),
});
type HeaderSnapshot = z.infer<typeof HeaderSnapshotSchema>;

const ViewportSafeSchema = z.object({
  innerHeight: z.number(), scrollHeight: z.number(), scrollWidth: z.number(), clientWidth: z.number(),
  scrollY: z.number(), headerTop: z.number(), lastBottom: z.number(), textareaTop: z.number(), textareaBottom: z.number(),
});

const ColorTokensSchema = z.object({
  waiting: z.string(),
  error: z.string(),
  working: z.string(),
  reply: z.string(),
  done: z.string(),
  unreported: z.string(),
});
type ColorTokens = z.infer<typeof ColorTokensSchema>;

interface StatusCase {
  readonly id: string;
  readonly name: string;
  readonly provider: Readonly<Record<U5Locale, string>>;
  readonly visibleWord: Readonly<Record<U5Locale, string>>;
  readonly expectedMeta: Readonly<Record<U5Locale, RegExp>>;
  readonly fullDetail: Readonly<Record<U5Locale, string>> | null;
  readonly forbiddenVisible: Readonly<Record<U5Locale, RegExp>> | null;
  readonly colorKind: keyof ColorTokens;
}

const LOCAL_MACHINE_RE = resolveLocalMachineDisplayName(null).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const STATUS_CASES: readonly StatusCase[] = [
  { id: "m1:t1", name: "liaison-bot", provider: { "zh-CN": "Claude Code", en: "Claude Code" }, visibleWord: { "zh-CN": "处理中", en: "Processing" }, expectedMeta: { "zh-CN": new RegExp(`^对接\\s*·\\s*${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*处理中$`, "u"), en: new RegExp(`^Liaison\\s*·\\s*${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*Processing$`, "u") }, fullDetail: null, forbiddenVisible: null, colorKind: "working" },
  { id: "m1:t2", name: "reply-bot", provider: { "zh-CN": "Claude Code", en: "Claude Code" }, visibleWord: { "zh-CN": "待查看", en: "To review" }, expectedMeta: { "zh-CN": new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*待查看$`, "u"), en: new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*To review$`, "u") }, fullDetail: null, forbiddenVisible: null, colorKind: "reply" },
  { id: "m1:t3", name: "idle-agy", provider: { "zh-CN": "agy", en: "agy" }, visibleWord: { "zh-CN": "完成", en: "Done" }, expectedMeta: { "zh-CN": new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*agy\\s*·\\s*完成$`, "u"), en: new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*agy\\s*·\\s*Done$`, "u") }, fullDetail: null, forbiddenVisible: null, colorKind: "done" },
  { id: "m1:t4", name: "unknown-bot", provider: { "zh-CN": "Claude Code", en: "Claude Code" }, visibleWord: { "zh-CN": "未知", en: "Unknown" }, expectedMeta: { "zh-CN": new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*未知$`, "u"), en: new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*Unknown$`, "u") }, fullDetail: null, forbiddenVisible: null, colorKind: "unreported" },
  { id: "m1:t5", name: "wait-approve", provider: { "zh-CN": "Claude Code", en: "Claude Code" }, visibleWord: { "zh-CN": "等你", en: "Waiting" }, expectedMeta: { "zh-CN": new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*等你$`, "u"), en: new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*Waiting$`, "u") }, fullDetail: { "zh-CN": "等你 · 要批准", en: "Waiting · Approval" }, forbiddenVisible: { "zh-CN": /要批准/u, en: /Approval/iu }, colorKind: "waiting" },
  { id: "m1:t6", name: "wait-answer", provider: { "zh-CN": "Claude Code", en: "Claude Code" }, visibleWord: { "zh-CN": "等你", en: "Waiting" }, expectedMeta: { "zh-CN": new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*等你$`, "u"), en: new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*Waiting$`, "u") }, fullDetail: { "zh-CN": "等你 · 要回答", en: "Waiting · Answer" }, forbiddenVisible: { "zh-CN": /要回答/u, en: /Answer/iu }, colorKind: "waiting" },
  { id: "m1:t7", name: "wait-login", provider: { "zh-CN": "Claude Code", en: "Claude Code" }, visibleWord: { "zh-CN": "等你", en: "Waiting" }, expectedMeta: { "zh-CN": new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*等你$`, "u"), en: new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*Waiting$`, "u") }, fullDetail: { "zh-CN": "等你 · 要登录", en: "Waiting · Login" }, forbiddenVisible: { "zh-CN": /要登录/u, en: /Login/iu }, colorKind: "waiting" },
  { id: "m1:t8", name: "error-bot", provider: { "zh-CN": "Claude Code", en: "Claude Code" }, visibleWord: { "zh-CN": "出错", en: "Error" }, expectedMeta: { "zh-CN": new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*出错$`, "u"), en: new RegExp(`^${LOCAL_MACHINE_RE}\\s*·\\s*Claude Code\\s*·\\s*Error$`, "u") }, fullDetail: null, forbiddenVisible: null, colorKind: "error" },
];

async function readColorTokens(page: Page): Promise<ColorTokens> {
  const [waiting, error, working, reply, done, unreported] = await Promise.all([
    readTokenColor(page, "--color-status-waiting-fg"),
    readTokenColor(page, "--color-status-error-fg"),
    readTokenColor(page, "--color-status-working-fg"),
    readTokenColor(page, "--color-status-reply-fg"),
    readTokenColor(page, "--color-status-done-fg"),
    readTokenColor(page, "--color-status-unreported-fg"),
  ]);
  return ColorTokensSchema.parse({ waiting, error, working, reply, done, unreported });
}

async function readHeaderSnapshot(page: Page, expectedTitle: string, statusWord: string, providerWord: string): Promise<HeaderSnapshot> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`((expectedTitle, statusWord, providerWord) => {
    const header = document.querySelector('[data-testid="conversation-view"] header');
    if (header === null) throw new Error("missing conversation header");
    const norm = (s) => s.replace(/\\s+/g, " ").trim();
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const titleEl = header.querySelector("h1, h2, h3, [role='heading']")
      ?? [...header.querySelectorAll("*")].find((el) => el.childElementCount === 0 && visible(el) && norm(el.textContent ?? "") === expectedTitle) ?? null;
    if (titleEl === null) throw new Error("missing title element in header");
    const [tr, tcs, metaNodes] = [titleEl.getBoundingClientRect(), getComputedStyle(titleEl), []];
    const walker = document.createTreeWalker(header, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      const el = n.parentElement;
      if (el === null || !visible(el) || titleEl.contains(el) || el.closest('button, [role="button"]') !== null) continue;
      const txt = norm(n.data);
      if (txt.length > 0) metaNodes.push({ el, txt });
    }
    const statusMatch = metaNodes.find((m) => m.txt.includes(statusWord)) ?? null;
    const providerMatch = metaNodes.find((m) => m.txt.includes(providerWord)) ?? null;
    const [statusAriaLabels, statusTitles] = [[], []];
    for (let cur = statusMatch?.el ?? null; cur !== null && cur !== header; cur = cur.parentElement) {
      const [a, ti] = [cur.getAttribute("aria-label"), cur.getAttribute("title")];
      if (a !== null && a.trim().length > 0) statusAriaLabels.push(a.trim());
      if (ti !== null && ti.trim().length > 0) statusTitles.push(ti.trim());
    }
    const buttons = [...header.querySelectorAll('button, [role="button"]')].filter(visible);
    return {
      titleText: norm(titleEl.textContent ?? ""), titleBottom: tr.bottom, titleHeight: tr.height,
      titleTextOverflow: tcs.textOverflow, titleWhiteSpace: tcs.whiteSpace, titleOverflowX: tcs.overflowX,
      titleScrollWidth: titleEl.scrollWidth, titleClientWidth: titleEl.clientWidth,
      metaText: norm(metaNodes.map((m) => m.txt).join(" ")),
      metaTop: metaNodes.length > 0 ? Math.min(...metaNodes.map((m) => m.el.getBoundingClientRect().top)) : 0,
      statusColor: statusMatch !== null ? getComputedStyle(statusMatch.el).color : "",
      providerColor: providerMatch !== null ? getComputedStyle(providerMatch.el).color : "",
      statusAriaLabels, statusTitles,
      buttonRights: buttons.map((b) => b.getBoundingClientRect().right),
      buttonTexts: buttons.map((b) => norm(b.textContent ?? "")),
    };
  })(${JSON.stringify(expectedTitle)}, ${JSON.stringify(statusWord)}, ${JSON.stringify(providerWord)})`);
  return HeaderSnapshotSchema.parse(raw);
}

function checkStatusColorIssue(
  tag: string,
  colorKind: StatusCase["colorKind"],
  snap: HeaderSnapshot,
  tokens: ColorTokens,
): string | null {
  const expected = tokens[colorKind];
  return snap.statusColor === expected ? null : `${tag}: 状态颜色不匹配 ${colorKind}（${snap.statusColor} != ${expected}）`;
}

function collectStatusIssues(tc: StatusCase, locale: U5Locale, snap: HeaderSnapshot, tokens: ColorTokens): string[] {
  const issues: string[] = [];
  const tag = `${locale} ${tc.name}`;
  if (snap.titleText !== tc.name) issues.push(`${tag}: 标题为 ${snap.titleText}`);
  if (snap.metaTop < snap.titleBottom - 2) issues.push(`${tag}: 小字未位于名字下方`);
  if (!tc.expectedMeta[locale].test(snap.metaText)) issues.push(`${tag}: 小字不匹配 ${String(tc.expectedMeta[locale])}，实测「${snap.metaText}」`);
  if (tc.fullDetail !== null && tc.forbiddenVisible !== null) {
    const detail = tc.fullDetail[locale];
    if (tc.forbiddenVisible[locale].test(snap.metaText)) issues.push(`${tag}: 页头可见字重复了细分原因「${snap.metaText}」`);
    if (!snap.statusAriaLabels.some((s) => s.includes(detail))) issues.push(`${tag}: aria-label 缺「${detail}」，实测 ${JSON.stringify(snap.statusAriaLabels)}`);
    if (!snap.statusTitles.some((s) => s.includes(detail))) issues.push(`${tag}: title 缺「${detail}」，实测 ${JSON.stringify(snap.statusTitles)}`);
  }
  const colorIssue = checkStatusColorIssue(tag, tc.colorKind, snap, tokens);
  if (colorIssue !== null) issues.push(colorIssue);
  return issues;
}

async function readViewportSafeMetrics(page: Page): Promise<z.infer<typeof ViewportSafeSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const d = document.documentElement;
    const header = document.querySelector('[data-testid="conversation-view"] header');
    const ta = document.querySelector('[data-testid="composer-textarea"]');
    const actionBtn = document.querySelector('[data-testid="composer-send-button"], [data-testid="stop-agent-button"]');
    if (header === null || ta === null || actionBtn === null) throw new Error("missing conversation nodes");
    const [tr, sr] = [ta.getBoundingClientRect(), actionBtn.getBoundingClientRect()];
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

async function setSafeAndViewport(page: Page, opts: { readonly top?: number; readonly bottom?: number; readonly vvHeight?: number }): Promise<void> {
  await page.evaluate(`((opts) => {
    if (opts.top !== undefined) document.documentElement.style.setProperty("--space-safe-top", opts.top + "px");
    if (opts.bottom !== undefined) document.documentElement.style.setProperty("--space-safe-bottom", opts.bottom + "px");
    if (opts.vvHeight !== undefined) {
      const vv = window.visualViewport;
      if (vv === null || vv === undefined) throw new Error("missing visualViewport");
      let st = window.__orcaU5VvState;
      if (st === undefined) {
        st = { height: window.innerHeight, offsetTop: 0 };
        window.__orcaU5VvState = st;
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

async function collectHeaderControlsIssues(page: Page, label: string, snap: HeaderSnapshot, viewport: U5Viewport): Promise<string[]> {
  const issues: string[] = [];
  if ((await page.getByTestId("sessions-toggle-button").filter({ visible: true }).count()) !== 0) issues.push(`${label}: 旧历史会话按钮仍在页头`);
  if ((await page.getByTestId("toggle-terminal-screen-button").filter({ visible: true }).count()) !== 0) issues.push(`${label}: 旧看终端画面按钮仍在页头`);
  if (snap.buttonTexts.some((t) => /历史会话|看终端画面|终端画面/u.test(t))) issues.push(`${label}: 页头仍有平铺按钮文字 ${JSON.stringify(snap.buttonTexts)}`);
  if ((await conversationHeaderMenuTrigger(page).count()) !== 1) issues.push(`${label}: 缺少右上「⋯」菜单触发按钮`);
  if ((await page.getByTestId("conversation-view").locator('header [data-testid="stop-agent-button"]').count()) !== 0) issues.push(`${label}: 页头不应残留停止键`);
  if ((await page.getByTestId("stop-agent-button").filter({ visible: true }).count()) !== 1) issues.push(`${label}: 输入框右侧停止键未显示`);
  if (viewport.width === U5_DESKTOP.width) {
    if ((await readLeftColumnBox(page)) === null) issues.push(`${label}: 左栏未常开`);
    const convW = z.number().parse(await page.evaluate('document.querySelector(\'[data-testid="conversation-view"]\')?.getBoundingClientRect().width ?? 0'));
    if (convW > DESKTOP_CONTENT_MAX_PX + 1) issues.push(`${label}: 对话宽度 ${convW.toFixed(1)}px > 1280px`);
  }
  return issues;
}

async function collectLongNameIssues(page: Page, label: string, viewport: U5Viewport): Promise<string[]> {
  const snap = await readHeaderSnapshot(page, LONG_NAME, "处理中", "Claude Code");
  const issues: string[] = [];
  if (snap.titleTextOverflow !== "ellipsis") issues.push(`${label}: text-overflow=${snap.titleTextOverflow}`);
  if (snap.titleWhiteSpace !== "nowrap") issues.push(`${label}: white-space=${snap.titleWhiteSpace}`);
  if (!["hidden", "clip"].includes(snap.titleOverflowX)) issues.push(`${label}: overflow-x=${snap.titleOverflowX}`);
  if (snap.titleHeight > 36) issues.push(`${label}: 标题折行高度 ${snap.titleHeight.toFixed(1)}px`);
  if (viewport.width === U5_MOBILE.width && snap.titleScrollWidth <= snap.titleClientWidth) issues.push(`${label}: 手机宽下未触发省略`);
  const ov = z.object({ sw: z.number(), cw: z.number() }).parse(await page.evaluate("({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })"));
  if (ov.sw > ov.cw + 1) issues.push(`${label}: 横向溢出 ${String(ov.sw)} > ${String(ov.cw)}`);
  if (snap.buttonRights.some((r) => r > viewport.width + 0.5)) issues.push(`${label}: 页头按钮超出视口右边 ${JSON.stringify(snap.buttonRights)}`);
  return [...issues, ...(await collectHeaderControlsIssues(page, label, snap, viewport))];
}

// 中英文各一条、各起各的看板：合在一条里慢机器上要贴着时限跑（#1700）。
it.each(["zh-CN", "en"] as const)("#642 验收（页头小字三段与无角色省略、三种等你可见字与读屏悬停、状态文字颜色）：%s 下 8 个状态全部吻合", async (locale) => {
  await withU5Board({ terminals: HEADER_TERMINALS }, async ({ openPage }) => {
    const allIssues: string[] = [];
    const page = await openPage({ viewport: U5_DESKTOP, locale, blockMarkRead: true });
    const tokens = await readColorTokens(page);
    for (const tc of STATUS_CASES) {
      await openAgentConversation(page, tc.id);
      const snap = await readHeaderSnapshot(page, tc.name, tc.visibleWord[locale], tc.provider[locale]);
      allIssues.push(...collectStatusIssues(tc, locale, snap, tokens));
    }
    await page.context().close();
    expect(allIssues, "页头三段小字、等你细分读屏/悬停及状态颜色问题清单").toEqual([]);
  });
});

it("#642 验收（长名省略与旧平铺按钮收进菜单、停止键暂留）：48 字符长名在手机 390×844 与电脑 1280×800 单行省略不撑宽", async () => {
  await withU5Board({ terminals: HEADER_TERMINALS }, async ({ openPage }) => {
    const allIssues: string[] = [];
    for (const [label, viewport] of [["手机 390×844", U5_MOBILE], ["电脑 1280×800", U5_DESKTOP]] as const) {
      const page = await openPage({ viewport, locale: "zh-CN" });
      await openAgentConversation(page, "m1:t9");
      allIssues.push(...(await collectLongNameIssues(page, label, viewport)));
      await page.context().close();
    }
    expect(allIssues, "长名省略、旧按钮收进菜单、停止键暂留与电脑 1280×800 布局问题清单").toEqual([]);
  });
});

it("#642 共用验收（#613 手机 390×844 安全区与视口锁定）：新页头下注入 59px/34px 不回归且模拟键盘 844→520 正常恢复", async () => {
  await withConversationBoard({ size: NARROW }, async ({ page }) => {
    await setSafeAndViewport(page, { top: SAFE_TOP_PX, bottom: SAFE_BOTTOM_PX });
    await page.evaluate("window.scrollTo(0, 200)");
    const m = await readViewportSafeMetrics(page);
    const gap = m.innerHeight - m.lastBottom;

    expect.soft(m.scrollHeight, "锁视口页 scrollHeight <= innerHeight + 1").toBeLessThanOrEqual(m.innerHeight + 1);
    expect.soft(m.scrollWidth, "无横向溢出 scrollWidth <= clientWidth + 1").toBeLessThanOrEqual(m.clientWidth + 1);
    expect.soft(m.scrollY, "文档纵向不滚动").toBeLessThanOrEqual(1);
    expect.soft(m.headerTop, `页头顶边（${m.headerTop.toFixed(1)}px）在 59–79px`).toBeGreaterThanOrEqual(SAFE_TOP_PX - 0.5);
    expect.soft(m.headerTop, `页头顶边（${m.headerTop.toFixed(1)}px）在 59–79px`).toBeLessThanOrEqual(SAFE_TOP_PX + 20 + 0.5);
    expect.soft(gap, `最下面内容离屏底（${gap.toFixed(1)}px）在 34–50px`).toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 0.5);
    expect.soft(gap, `最下面内容离屏底（${gap.toFixed(1)}px）在 34–50px`).toBeLessThanOrEqual(SAFE_BOTTOM_PX + 16 + 0.5);
    expect.soft(await conversationHeaderMenuTrigger(page).count(), "手机安全区页头含「⋯」菜单触发按钮").toBe(1);

    await page.getByTestId("composer-textarea").click();
    await setSafeAndViewport(page, { vvHeight: KEYBOARD_OPEN_HEIGHT });
    const openM = await readViewportSafeMetrics(page);
    expect.soft(openM.textareaTop, "键盘弹起时输入框在可见区顶部内").toBeGreaterThanOrEqual(0);
    expect.soft(openM.textareaBottom, "键盘弹起时输入框底边在 520px 内").toBeLessThanOrEqual(KEYBOARD_OPEN_HEIGHT + 1);

    await page.evaluate("if (document.activeElement instanceof HTMLElement) document.activeElement.blur()");
    await setSafeAndViewport(page, { vvHeight: NARROW.height });
    const closedM = await readViewportSafeMetrics(page);
    const closedGap = closedM.innerHeight - closedM.lastBottom;
    expect.soft(closedM.scrollHeight, "键盘收起后整页不高于视口").toBeLessThanOrEqual(NARROW.height + 1);
    expect.soft(closedM.scrollY, "键盘收起后 scrollY 回到顶部").toBeLessThanOrEqual(1);
    expect.soft(closedGap, "键盘收起后底边距回到 34–50px").toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 0.5);
    expect.soft(closedGap, "键盘收起后底边距回到 34–50px").toBeLessThanOrEqual(SAFE_BOTTOM_PX + 16 + 0.5);
  });
});
