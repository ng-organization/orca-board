import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { readComposerGeometry, settleFrames } from "./board-composer-test-fixture.ts";
import { NARROW, withConversationBoard } from "./board-conversation-style-test-fixture.ts";

// #613 验收测试（第 1–7 条，适配 #641 U4 新外壳）：手机独立窗口视口、安全区单次让出、对话页头不压消息区、visualViewport 键盘响应、不锁缩放与桌面不回归。
const MOBILE = NARROW;
const DESKTOP = { width: 1280, height: 800 } as const;
const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;
const KEYBOARD_OPEN_HEIGHT = 520;
const TOKENS_CSS_PATH = resolve(import.meta.dirname, "../../board/src/shared/tokens.css");

const ORIGINAL_95_TOKENS: Readonly<Record<string, string>> = {
  "--color-bg-page": "#101114", "--color-bg-surface": "#17191d", "--color-bg-subtle": "#1d2026", "--color-bg-raised": "#232730", "--color-bg-raised-hover": "#323846", "--color-bg-hover": "#232730",
  "--color-bg-selected": "#1a3868", "--color-border-subtle": "#2a2e37", "--color-border-strong": "#3a404d", "--color-border-waiting": "#d99b38", "--color-text-primary": "#eeeeef", "--color-text-secondary": "#bcc0ca",
  "--color-text-muted": "#9da3b0", "--color-text-on-accent": "#0e1014", "--color-accent": "#76a8ff", "--color-accent-strong": "#5b93f7", "--color-accent-bg": "#16253d", "--color-accent-bg-hover": "#1d3150",
  "--color-accent-border": "#2d4a7a", "--color-accent-ring": "rgba(118, 168, 255, 0.24)", "--color-danger-fg": "#f6897e", "--color-danger-bg": "#331919", "--color-danger-border": "#6b2b2b", "--color-danger-solid": "#f0705f",
  "--color-warning-border": "#6e4f1d", "--color-warning-ring": "rgba(217, 155, 56, 0.28)", "--color-warning-badge-bg": "rgba(243, 189, 99, 0.16)", "--color-status-waiting-fg": "#f3bd63", "--color-status-waiting-bg": "#2f2310",
  "--color-status-working-fg": "#82b4ff", "--color-status-working-bg": "#15253d", "--color-status-reply-fg": "#7cdbc5", "--color-status-reply-bg": "#122a26", "--color-status-error-fg": "#f6897e", "--color-status-error-bg": "#331919",
  "--color-status-idle-fg": "#bcc0ca", "--color-status-idle-bg": "#22252d", "--color-status-unreported-fg": "#9da3b0", "--color-status-unreported-bg": "#1d2026", "--color-diff-added-fg": "#8be0a4", "--color-diff-added-bg": "#12291c",
  "--color-diff-removed-fg": "#f6897e", "--color-diff-removed-bg": "#311819", "--color-terminal-bg": "#0d0f12", "--color-terminal-fg": "#d2d4d9", "--color-terminal-selection-bg": "#264f78",
  "--color-terminal-ansi-0": "#1e222a", "--color-terminal-ansi-1": "#e06c75", "--color-terminal-ansi-2": "#73c991", "--color-terminal-ansi-3": "#e5c07b", "--color-terminal-ansi-4": "#61afef", "--color-terminal-ansi-5": "#c678dd",
  "--color-terminal-ansi-6": "#56b6c2", "--color-terminal-ansi-7": "#d2d4d9", "--color-terminal-ansi-8": "#5c6370", "--color-terminal-ansi-9": "#f4878f", "--color-terminal-ansi-10": "#8fe0aa", "--color-terminal-ansi-11": "#f2d394",
  "--color-terminal-ansi-12": "#85c7ff", "--color-terminal-ansi-13": "#da99ed", "--color-terminal-ansi-14": "#7ad3de", "--color-terminal-ansi-15": "#f4f5f7", "--color-shadow": "rgba(0, 0, 0, 0.45)",
  "--font-sans": "-apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, \"PingFang SC\", \"Microsoft YaHei\", sans-serif",
  "--font-mono": "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  "--font-size-xs": "11px", "--font-size-sm": "12px", "--font-size-body": "13px", "--font-size-md": "14px", "--font-size-lg": "15px", "--font-size-xl": "16px", "--line-height-tight": "1.2", "--line-height-body": "1.4",
  "--space-px": "1px", "--space-2xs": "2px", "--space-xs": "4px", "--space-sm": "6px", "--space-md": "8px", "--space-lg": "12px", "--space-xl": "16px", "--space-2xl": "24px", "--space-3xl": "32px",
  "--space-safe-bottom": "env(safe-area-inset-bottom, 0px)", "--radius-none": "0px", "--radius-sm": "3px", "--radius-md": "6px", "--radius-lg": "8px", "--radius-full": "9999px",
  "--size-border-width": "1px", "--size-tree-guide-width": "12px", "--size-tree-guide-stroke": "1px", "--size-label-tag-min-width": "18px", "--size-label-tag-max-width": "84px", "--size-status-dot-slot": "16px", "--size-status-dot": "12px",
};

const SafeAreaProbeSchema = z.object({ topDefined: z.boolean(), bottomDefined: z.boolean(), topPx: z.number(), bottomPx: z.number() });
const ShellViewportSchema = z.object({ innerHeight: z.number(), scrollHeight: z.number(), scrollWidth: z.number(), clientWidth: z.number(), scrollY: z.number(), shellHeight: z.number(), shellBottom: z.number() });
const HeaderBoxSchema = z.object({ top: z.number(), bottom: z.number(), primaryTop: z.number() });
const ComposerBottomSchema = z.object({ hintVisible: z.boolean(), lastBottom: z.number(), viewportHeight: z.number(), textareaTop: z.number(), textareaBottom: z.number(), sendBottom: z.number() });
const OverlapMetricsSchema = z.object({
  hasGlobalBoardHeader: z.boolean(), headerTop: z.number(), headerBottom: z.number(), scrollTopEdge: z.number(),
  scrollHeight: z.number(), clientHeight: z.number(), scrollTop: z.number(), overflowY: z.string(), firstBlockTop: z.number(), headerMessageHits: z.number(),
});
const DesktopLayoutSchema = z.object({
  sidebarWidth: z.number(), sidebarRight: z.number(), convLeft: z.number(), headerBottom: z.number(),
  scrollTopEdge: z.number(), scrollHeight: z.number(), innerHeight: z.number(), scrollWidth: z.number(), clientWidth: z.number(),
});
const ViewportMetaSchema = z.array(z.string());

function parseRootCustomProperties(css: string): ReadonlyMap<string, string> {
  const clean = css.replace(/\/\*[\s\S]*?\*\//gu, "");
  const tokens = new Map<string, string>();
  for (const match of clean.matchAll(/(?::root|@theme(?:\s+static)?)\s*\{([^}]*)\}/gu)) {
    for (const decl of (match[1] ?? "").split(";")) {
      const colon = decl.indexOf(":");
      if (colon <= 0) continue;
      const name = decl.slice(0, colon).trim();
      if (name.startsWith("--") && !name.includes("*")) tokens.set(name, decl.slice(colon + 1).trim());
    }
  }
  return tokens;
}

const normalizeEnv = (value: string): string => value.replace(/\s*,\s*/gu, ", ").replace(/\s+/gu, " ").trim();

async function setSafeAreaInsets(page: Page, topPx: number, bottomPx: number): Promise<void> {
  await page.evaluate(`(() => {
    const s = document.documentElement.style;
    s.setProperty("--space-safe-top", "${String(topPx)}px");
    s.setProperty("--space-safe-bottom", "${String(bottomPx)}px");
  })()`);
  await settleFrames(page);
}

async function readSafeAreaProbe(page: Page): Promise<z.infer<typeof SafeAreaProbeSchema>> {
  await settleFrames(page);
  return SafeAreaProbeSchema.parse(await page.evaluate(`(() => {
    const root = document.documentElement, cs = getComputedStyle(root);
    const measure = (token) => {
      const p = document.createElement("div");
      p.style.paddingTop = "var(" + token + ", -1px)";
      root.appendChild(p);
      const px = parseFloat(getComputedStyle(p).paddingTop);
      p.remove();
      return px;
    };
    return {
      topDefined: cs.getPropertyValue("--space-safe-top").trim() !== "", bottomDefined: cs.getPropertyValue("--space-safe-bottom").trim() !== "",
      topPx: measure("--space-safe-top"), bottomPx: measure("--space-safe-bottom"),
    };
  })()`));
}

async function readShellViewport(page: Page): Promise<z.infer<typeof ShellViewportSchema>> {
  await settleFrames(page);
  return ShellViewportSchema.parse(await page.evaluate(`(() => {
    const shell = document.querySelector(".board-shell");
    if (shell === null) throw new Error("missing .board-shell");
    const r = shell.getBoundingClientRect(), d = document.documentElement;
    return { innerHeight: window.innerHeight, scrollHeight: d.scrollHeight, scrollWidth: d.scrollWidth, clientWidth: d.clientWidth, scrollY: window.scrollY, shellHeight: r.height, shellBottom: r.bottom };
  })()`));
}

async function readTopHeaderBox(page: Page): Promise<z.infer<typeof HeaderBoxSchema>> {
  await settleFrames(page);
  return HeaderBoxSchema.parse(await page.evaluate(`(() => {
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const drawerHeader = [...document.querySelectorAll('[data-testid="mobile-drawer-content"] [data-testid="sidebar-header"]')].find(shown);
    const convHeader = [...document.querySelectorAll('[data-testid="conversation-view"] header')].find(shown);
    const listHeader = [...document.querySelectorAll('[data-testid="sidebar-header"]')].find(shown);
    const h = drawerHeader ?? convHeader ?? listHeader ?? null;
    if (h === null) throw new Error("expected a visible conversation header or sidebar-header");
    const p = h.firstElementChild ?? h, r = h.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, primaryTop: p.getBoundingClientRect().top };
  })()`));
}

async function readComposerBottom(page: Page): Promise<z.infer<typeof ComposerBottomSchema>> {
  await settleFrames(page);
  return ComposerBottomSchema.parse(await page.evaluate(`(() => {
    const ta = document.querySelector('[data-testid="composer-textarea"]'), send = document.querySelector('[data-testid="composer-send-button"], [data-testid="stop-agent-button"]');
    if (ta === null || send === null) throw new Error("missing composer controls");
    const hint = document.querySelector('[data-testid="composer-working-hint"]'), hr = hint !== null ? hint.getBoundingClientRect() : null;
    const hintVisible = hr !== null && hr.width > 0 && hr.height > 0;
    const tr = ta.getBoundingClientRect(), sr = send.getBoundingClientRect(), cap = ta.closest(".composer-capsule"), cr = cap !== null ? cap.getBoundingClientRect() : tr;
    return { hintVisible, lastBottom: Math.max(cr.bottom, tr.bottom, sr.bottom, hintVisible ? hr.bottom : 0), viewportHeight: window.innerHeight, textareaTop: tr.top, textareaBottom: tr.bottom, sendBottom: sr.bottom };
  })()`));
}

async function readHeaderOverlap(page: Page, scrollToPx: number | null): Promise<z.infer<typeof OverlapMetricsSchema>> {
  if (scrollToPx !== null) {
    await page.evaluate(`(() => { const s = document.querySelector('[data-testid="conversation-scroll"]'); if (s === null) throw new Error("missing scroller"); s.scrollTop = ${String(scrollToPx)}; })()`);
  }
  await settleFrames(page);
  return OverlapMetricsSchema.parse(await page.evaluate(`(() => {
    const view = document.querySelector('[data-testid="conversation-view"]'), scroller = document.querySelector('[data-testid="conversation-scroll"]');
    const boardHeader = document.querySelector(".board-header"), header = view?.querySelector("header") ?? null, firstBlock = scroller?.querySelector("[data-block-id]") ?? null;
    if (view === null || scroller === null || header === null || firstBlock === null) throw new Error("missing conversation geometry nodes");
    const hr = header.getBoundingClientRect(), sr = scroller.getBoundingClientRect();
    const xs = [hr.left + hr.width * 0.2, hr.left + hr.width * 0.5, hr.left + hr.width * 0.8];
    const ys = [hr.top + hr.height * 0.5, Math.max(hr.top + 1, hr.bottom - 2)];
    let headerMessageHits = 0;
    for (const y of ys) for (const x of xs) if (document.elementsFromPoint(x, y).some((n) => n.closest('[data-testid="conversation-blocks"]') !== null)) headerMessageHits += 1;
    return {
      hasGlobalBoardHeader: boardHeader !== null, headerTop: hr.top, headerBottom: hr.bottom, scrollTopEdge: sr.top,
      scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight, scrollTop: scroller.scrollTop, overflowY: getComputedStyle(scroller).overflowY,
      firstBlockTop: firstBlock.getBoundingClientRect().top, headerMessageHits,
    };
  })()`));
}

async function setMockVisualViewport(page: Page, height: number, offsetTop: number): Promise<void> {
  await page.evaluate(`(() => {
    const vv = window.visualViewport;
    if (vv === null || vv === undefined) throw new Error("missing window.visualViewport");
    let st = window.__orcaTestVvState;
    if (st === undefined) {
      st = { height: window.innerHeight, offsetTop: 0 };
      window.__orcaTestVvState = st;
      Object.defineProperty(vv, "height", { configurable: true, get: () => st.height });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => st.offsetTop });
      Object.defineProperty(vv, "pageTop", { configurable: true, get: () => st.offsetTop });
    }
    st.height = ${String(height)}; st.offsetTop = ${String(offsetTop)};
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  })()`);
  await settleFrames(page);
}

it("#613 验收第 1 条（安全区取值表与可注入）：tokens.css 保留原有 95 个取值并新增 --space-safe-top，根变量覆盖能驱动顶部与底部安全区", async () => {
  const tokens = parseRootCustomProperties(readFileSync(TOKENS_CSS_PATH, "utf8"));
  const kept = Object.fromEntries(Object.keys(ORIGINAL_95_TOKENS).map((name) => [name, tokens.get(name)]));
  expect.soft(kept, "tokens.css 保留原有 95 个取值不变").toEqual(ORIGINAL_95_TOKENS);
  expect.soft(normalizeEnv(tokens.get("--space-safe-top") ?? ""), "tokens.css 新增 --space-safe-top").toBe("env(safe-area-inset-top, 0px)");
  expect.soft(normalizeEnv(tokens.get("--space-safe-bottom") ?? ""), "tokens.css 保留 --space-safe-bottom").toBe("env(safe-area-inset-bottom, 0px)");

  await withConversationBoard({ size: MOBILE }, async ({ page }) => {
    const beforeProbe = await readSafeAreaProbe(page);
    expect.soft(beforeProbe.topDefined, "根元素已定义 --space-safe-top").toBe(true);
    expect.soft(beforeProbe.bottomDefined, "根元素已定义 --space-safe-bottom").toBe(true);
    expect.soft(beforeProbe.topPx, "默认 --space-safe-top 解析为 0px").toBe(0);
    expect.soft(beforeProbe.bottomPx, "默认 --space-safe-bottom 解析为 0px").toBe(0);

    const beforeHeader = await readTopHeaderBox(page);
    const beforeBottom = await readComposerBottom(page);
    await setSafeAreaInsets(page, SAFE_TOP_PX, SAFE_BOTTOM_PX);
    const afterProbe = await readSafeAreaProbe(page);
    const afterHeader = await readTopHeaderBox(page);
    const afterBottom = await readComposerBottom(page);

    expect.soft(afterProbe.topPx, "覆盖后 --space-safe-top 解析为 59px").toBe(SAFE_TOP_PX);
    expect.soft(afterProbe.bottomPx, "覆盖后 --space-safe-bottom 解析为 34px").toBe(SAFE_BOTTOM_PX);
    const topShift = afterHeader.top - beforeHeader.top;
    const bottomShift = (afterBottom.viewportHeight - afterBottom.lastBottom) - (beforeBottom.viewportHeight - beforeBottom.lastBottom);
    expect.soft(topShift, `注入 --space-safe-top 后对话页头下移（当前 ${topShift.toFixed(1)}px）`).toBeGreaterThanOrEqual(45);
    expect.soft(topShift, `注入 --space-safe-top 不应重复叠加（当前 ${topShift.toFixed(1)}px）`).toBeLessThanOrEqual(68);
    expect.soft(bottomShift, `注入 --space-safe-bottom 后底部留出安全区（当前 ${bottomShift.toFixed(1)}px）`).toBeGreaterThanOrEqual(22);
    expect(bottomShift, `注入 --space-safe-bottom 不应重复叠加（当前 ${bottomShift.toFixed(1)}px）`).toBeLessThanOrEqual(42);
  });
});

it("#613 验收第 2 条（整页不比屏幕高、文档不可被推动）：390×844 注入安全区后 working 对话页外壳不超视口、无纵横溢出", async () => {
  await withConversationBoard({ size: MOBILE }, async ({ page }) => {
    await setSafeAreaInsets(page, SAFE_TOP_PX, SAFE_BOTTOM_PX);
    await page.evaluate("window.scrollTo(0, 200)");
    const m = await readShellViewport(page);
    expect.soft(m.shellHeight, `外壳高度（${m.shellHeight.toFixed(1)}px）≤ 视口高度`).toBeLessThanOrEqual(m.innerHeight + 1);
    expect.soft(m.shellBottom, `外壳底边（${m.shellBottom.toFixed(1)}px）不越出视口底边`).toBeLessThanOrEqual(m.innerHeight + 1);
    expect.soft(m.scrollHeight, `文档 scrollHeight（${String(m.scrollHeight)}px）≤ innerHeight + 1`).toBeLessThanOrEqual(m.innerHeight + 1);
    expect.soft(m.scrollWidth, `无横向溢出（${String(m.scrollWidth)} ≤ ${String(m.clientWidth)} + 1）`).toBeLessThanOrEqual(m.clientWidth + 1);
    expect(m.scrollY, "文档不能被纵向推动").toBeLessThanOrEqual(1);
  });
});

it("#613 验收第 3 条（顶部安全区只让一次）：390×844 且 --space-safe-top 为 59px 时对话页头与三条杠抽屉列表头顶边均在 [59px, 79px]", async () => {
  await withConversationBoard({ size: MOBILE }, async ({ page }) => {
    await setSafeAreaInsets(page, SAFE_TOP_PX, SAFE_BOTTOM_PX);
    expect.soft(await page.locator(".board-header").count(), "无全局 .board-header").toBe(0);
    const detailHeader = await readTopHeaderBox(page);
    expect.soft(detailHeader.top, `对话页头顶边（${detailHeader.top.toFixed(1)}px）≥ 59px`).toBeGreaterThanOrEqual(SAFE_TOP_PX - 0.5);
    expect.soft(detailHeader.top, `对话页头顶边（${detailHeader.top.toFixed(1)}px）≤ 79px`).toBeLessThanOrEqual(SAFE_TOP_PX + 20 + 0.5);
    expect.soft(detailHeader.primaryTop - detailHeader.top, "对话页头内部不重复让出顶部安全区").toBeLessThan(40);

    await page.getByTestId("mobile-drawer-trigger").click();
    await page.getByTestId("mobile-drawer-content").waitFor({ state: "visible", timeout: 5_000 });
    const drawerHeader = await readTopHeaderBox(page);
    expect.soft(drawerHeader.top, `抽屉列表头顶边（${drawerHeader.top.toFixed(1)}px）≥ 59px`).toBeGreaterThanOrEqual(SAFE_TOP_PX - 0.5);
    expect.soft(drawerHeader.top, `抽屉列表头顶边（${drawerHeader.top.toFixed(1)}px）≤ 79px`).toBeLessThanOrEqual(SAFE_TOP_PX + 20 + 0.5);
    expect(drawerHeader.primaryTop - drawerHeader.top, "抽屉列表头内部不重复让出顶部安全区").toBeLessThan(40);
  });
});

it("#613 验收第 4 条（底部安全区只让一次）：390×844 working 对话页在 34px 安全区下底边距为 [34px, 50px]，未注入时不超过 16px", async () => {
  await withConversationBoard({ size: MOBILE }, async ({ page }) => {
    const uninjected = await readComposerBottom(page);
    const zeroGap = uninjected.viewportHeight - uninjected.lastBottom;
    expect.soft(uninjected.hintVisible, "按决定 #79 删除底部 working 提示文字").toBe(false);
    expect.soft(zeroGap, `未注入安全区时底边距（${zeroGap.toFixed(1)}px）不越出屏底`).toBeGreaterThanOrEqual(-0.5);
    expect.soft(zeroGap, `未注入安全区时底边距（${zeroGap.toFixed(1)}px）≤ 16px`).toBeLessThanOrEqual(16 + 0.5);

    await setSafeAreaInsets(page, SAFE_TOP_PX, SAFE_BOTTOM_PX);
    const withSafe = await readComposerBottom(page);
    const safeGap = withSafe.viewportHeight - withSafe.lastBottom;
    expect.soft(safeGap, `34px 安全区下底边距（${safeGap.toFixed(1)}px）≥ 34px`).toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 0.5);
    expect(safeGap, `34px 安全区下底边距（${safeGap.toFixed(1)}px）≤ 50px`).toBeLessThanOrEqual(SAFE_BOTTOM_PX + 16 + 0.5);
  });
});

it("#613 验收第 5 条（对话页头不压住消息区）：390×844 含多条可滚动消息时对话页头底边 ≤ 滚动区顶边，顶部与滚动后均不重叠不透出", async () => {
  await withConversationBoard({ size: MOBILE }, async ({ page }) => {
    await setSafeAreaInsets(page, SAFE_TOP_PX, SAFE_BOTTOM_PX);
    const atTop = await readHeaderOverlap(page, 0);
    expect.soft(atTop.scrollHeight, "消息区含多条可滚动消息").toBeGreaterThan(atTop.clientHeight + 50);
    expect.soft(["auto", "scroll", "hidden", "clip"], `滚动区裁剪溢出（overflowY=${atTop.overflowY}）`).toContain(atTop.overflowY);
    expect.soft(atTop.hasGlobalBoardHeader, "无全局 .board-header 压住对话页头").toBe(false);
    expect.soft(atTop.headerBottom, "顶部状态对话页头底边 ≤ 消息滚动区顶边").toBeLessThanOrEqual(atTop.scrollTopEdge + 1);
    expect.soft(atTop.firstBlockTop, "顶部状态首条消息顶边在对话页头下方").toBeGreaterThanOrEqual(atTop.headerBottom - 1);
    expect.soft(atTop.headerMessageHits, "顶部状态消息内容未透入对话页头区域").toBe(0);

    const atMid = await readHeaderOverlap(page, Math.max(60, Math.floor((atTop.scrollHeight - atTop.clientHeight) / 2)));
    expect.soft(atMid.scrollTop, "消息区已滚离顶部").toBeGreaterThan(0);
    expect.soft(atMid.headerBottom, "滚动中对话页头底边 ≤ 消息滚动区顶边").toBeLessThanOrEqual(atMid.scrollTopEdge + 1);
    expect.soft(atMid.headerMessageHits, "滚动中消息内容未与对话页头重叠或透出").toBe(0);

    const atBottom = await readHeaderOverlap(page, atTop.scrollHeight);
    expect.soft(atBottom.headerBottom, "滚到底部后对话页头底边 ≤ 消息滚动区顶边").toBeLessThanOrEqual(atBottom.scrollTopEdge + 1);
    expect(atBottom.headerMessageHits, "滚到底部后消息内容未与对话页头重叠或透出").toBe(0);
  });
});

it("#613 验收第 6 条（键盘弹起与收起 visualViewport）：390×844 下视口缩至 520 再恢复 844，外壳与输入框跟上并恢复不留空", async () => {
  await withConversationBoard({ size: MOBILE }, async ({ page }) => {
    await setSafeAreaInsets(page, SAFE_TOP_PX, SAFE_BOTTOM_PX);
    await page.getByTestId("composer-textarea").click();
    await setMockVisualViewport(page, KEYBOARD_OPEN_HEIGHT, 0);

    const openShell = await readShellViewport(page);
    const openComposer = await readComposerBottom(page);
    expect.soft(openShell.shellHeight, `键盘弹起时外壳高度（${openShell.shellHeight.toFixed(1)}px）缩至可见视口高度`).toBeLessThanOrEqual(KEYBOARD_OPEN_HEIGHT + 2);
    expect.soft(openShell.shellBottom, `键盘弹起时外壳底边（${openShell.shellBottom.toFixed(1)}px）≤ 520px`).toBeLessThanOrEqual(KEYBOARD_OPEN_HEIGHT + 2);
    expect.soft(openComposer.textareaTop, "键盘弹起时输入框顶边在可见视口内").toBeGreaterThanOrEqual(0);
    expect.soft(openComposer.textareaBottom, `键盘弹起时输入框底边（${openComposer.textareaBottom.toFixed(1)}px）在可见视口内`).toBeLessThanOrEqual(KEYBOARD_OPEN_HEIGHT + 1);
    expect.soft(openComposer.sendBottom, "键盘弹起时发送按钮在可见视口内").toBeLessThanOrEqual(KEYBOARD_OPEN_HEIGHT + 1);

    await page.evaluate("if (document.activeElement instanceof HTMLElement) document.activeElement.blur()");
    await setMockVisualViewport(page, MOBILE.height, 0);
    const closedShell = await readShellViewport(page);
    const closedComposer = await readComposerBottom(page);
    const closedGap = closedComposer.viewportHeight - closedComposer.lastBottom;
    expect.soft(Math.abs(closedShell.shellHeight - MOBILE.height), "键盘收起后外壳高度恢复至 844px").toBeLessThanOrEqual(2);
    expect.soft(closedShell.scrollHeight, "键盘收起后整页不高于视口").toBeLessThanOrEqual(MOBILE.height + 1);
    expect.soft(closedShell.scrollY, "键盘收起后文档滚动位置回到顶部").toBeLessThanOrEqual(1);
    expect.soft(closedGap, `键盘收起后底部留白（${closedGap.toFixed(1)}px）≥ 34px`).toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 0.5);
    expect(closedGap, `键盘收起后底部留白（${closedGap.toFixed(1)}px）≤ 50px，不留多余空白`).toBeLessThanOrEqual(SAFE_BOTTOM_PX + 16 + 0.5);
  });
});

it("#613 验收第 7 条（不锁缩放与桌面不回归）：meta viewport 保留 viewport-fit=cover 且不锁缩放，1280×800 对话页布局不回归", async () => {
  await withConversationBoard({ size: DESKTOP }, async ({ page }) => {
    const metaContents = ViewportMetaSchema.parse(await page.evaluate(`(() => [...document.querySelectorAll('meta[name="viewport" i]')].map((el) => el.getAttribute("content") ?? ""))()`));
    expect(metaContents.length, "页面存在 <meta name=\"viewport\">").toBeGreaterThanOrEqual(1);
    for (const content of metaContents) {
      expect.soft(content, "viewport 保留 viewport-fit=cover").toMatch(/\bviewport-fit\s*=\s*cover\b/iu);
      expect.soft(content, "viewport 不含 maximum-scale").not.toMatch(/maximum-scale/iu);
      expect.soft(content, "viewport 不含 user-scalable=no/0").not.toMatch(/user-scalable\s*=\s*(?:no|0)\b/iu);
    }

    await settleFrames(page);
    const desktop = DesktopLayoutSchema.parse(await page.evaluate(`(() => {
      const sb = document.querySelector("aside.board-sidebar"), v = document.querySelector('[data-testid="conversation-view"]');
      const h = v?.querySelector("header") ?? null, sc = document.querySelector('[data-testid="conversation-scroll"]');
      if (sb === null || v === null || h === null || sc === null) throw new Error("missing desktop layout nodes");
      const sbr = sb.getBoundingClientRect(), d = document.documentElement;
      return { sidebarWidth: sbr.width, sidebarRight: sbr.right, convLeft: v.getBoundingClientRect().left, headerBottom: h.getBoundingClientRect().bottom, scrollTopEdge: sc.getBoundingClientRect().top, scrollHeight: d.scrollHeight, innerHeight: window.innerHeight, scrollWidth: d.scrollWidth, clientWidth: d.clientWidth };
    })()`));
    const composer = await readComposerGeometry(page);
    expect.soft(desktop.sidebarWidth, "1280×800 左侧栏正常显示").toBeGreaterThanOrEqual(280);
    expect.soft(desktop.convLeft, "1280×800 对话区位于左侧栏右侧").toBeGreaterThanOrEqual(desktop.sidebarRight - 1);
    expect.soft(desktop.headerBottom, "1280×800 对话页头不压住消息区").toBeLessThanOrEqual(desktop.scrollTopEdge + 1);
    expect.soft(desktop.scrollHeight, "1280×800 整页不纵向溢出").toBeLessThanOrEqual(desktop.innerHeight + 1);
    expect.soft(desktop.scrollWidth, "1280×800 无横向溢出").toBeLessThanOrEqual(desktop.clientWidth + 1);
    expect(composer.capsule.bottom, "1280×800 输入框完整位于视口内").toBeLessThanOrEqual(DESKTOP.height + 1);
  });
});
