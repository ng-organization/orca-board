import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { NARROW, withConversationBoard } from "./board-conversation-style-test-fixture.ts";
import { boxOf, withShellBoard, type ShellTerminal } from "./board-shell-test-fixture.ts";
import { readMoreMenu, switchBoardLocale } from "./testing/board-open-page-test-fixture.ts";
import { readBarLabels } from "./testing/board-bottom-bar-test-fixture.ts";

// #641 验收标准（手机 390×844）：满屏列表、三条杠抽屉交互、滚动不穿透、琥珀点，以及 #613 安全区与视口锁定。

const MOBILE = { width: 390, height: 844 } as const;
const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;
const KEYBOARD_OPEN_HEIGHT = 520;

const HOME_TERMINALS: readonly ShellTerminal[] = [
  { address: "t1", name: "alpha-working", project: "alpha-repo", status: "working" },
  { address: "t2", name: "alpha-waiting", project: "alpha-repo", status: "blocked" },
  { address: "t3", name: "beta-idle", project: "beta-repo", status: "idle" },
];

const SCROLL_DRAWER_TERMINALS: readonly ShellTerminal[] = [
  { address: "t1", name: "alpha-working", project: "alpha-repo", status: "working" },
  { address: "t2", name: "alpha-waiting", project: "alpha-repo", status: "blocked" },
  ...Array.from(Array(26).keys(), (idx): ShellTerminal => ({
    address: `t${String(idx + 3)}`,
    name: `alpha-peer-${String(idx + 1)}`,
    project: "alpha-repo",
    status: "idle",
  })),
];

const ViewportMetricsSchema = z.object({
  innerHeight: z.number(),
  scrollHeight: z.number(),
  scrollWidth: z.number(),
  clientWidth: z.number(),
  scrollY: z.number(),
});

const DrawerScrollCheckSchema = z.object({
  foundScrollable: z.boolean(),
  overscrollBehaviorY: z.string(),
  canScroll: z.boolean(),
  scrolledTop: z.number(),
  pageScrollY: z.number(),
});

const ConversationSafeMetricsSchema = z.object({
  headerTop: z.number(),
  lastBottom: z.number(),
  innerHeight: z.number(),
  textareaTop: z.number(),
  textareaBottom: z.number(),
});

async function readViewportMetrics(page: Page): Promise<z.infer<typeof ViewportMetricsSchema>> {
  await settleFrames(page);
  return ViewportMetricsSchema.parse(await page.evaluate(`(() => {
    const d = document.documentElement;
    return {
      innerHeight: window.innerHeight,
      scrollHeight: d.scrollHeight,
      scrollWidth: d.scrollWidth,
      clientWidth: d.clientWidth,
      scrollY: window.scrollY,
    };
  })()`));
}

async function waitForListVisible(page: Page): Promise<void> {
  await page
    .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]')
    .filter({ visible: true })
    .first()
    .waitFor({ state: "visible", timeout: 8_000 });
}

async function setSafeAreaInsets(page: Page, topPx: number, bottomPx: number): Promise<void> {
  await page.evaluate(`(() => {
    const s = document.documentElement.style;
    s.setProperty("--space-safe-top", "${String(topPx)}px");
    s.setProperty("--space-safe-bottom", "${String(bottomPx)}px");
  })()`);
  await settleFrames(page);
}

async function setMockVisualViewport(page: Page, height: number): Promise<void> {
  await page.evaluate(`(() => {
    const vv = window.visualViewport;
    if (vv === null || vv === undefined) throw new Error("missing window.visualViewport");
    let st = window.__orcaU4VvState;
    if (st === undefined) {
      st = { height: window.innerHeight, offsetTop: 0 };
      window.__orcaU4VvState = st;
      Object.defineProperty(vv, "height", { configurable: true, get: () => st.height });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => st.offsetTop });
      Object.defineProperty(vv, "pageTop", { configurable: true, get: () => st.offsetTop });
    }
    st.height = ${String(height)};
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  })()`);
  await settleFrames(page);
}

async function inspectDrawerScrollIsolation(page: Page): Promise<z.infer<typeof DrawerScrollCheckSchema>> {
  return DrawerScrollCheckSchema.parse(await page.evaluate(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    if (dialog === null) throw new Error("missing open dialog");
    const candidates = [dialog, ...dialog.querySelectorAll("*")];
    const scrollables = candidates.filter((el) => {
      const oy = getComputedStyle(el).overflowY;
      return oy === "auto" || oy === "scroll";
    });
    const preferred = scrollables.find((el) => el.scrollHeight > el.clientHeight + 4) ?? scrollables[0] ?? null;
    if (preferred === null) {
      return { foundScrollable: false, overscrollBehaviorY: "", canScroll: false, scrolledTop: 0, pageScrollY: window.scrollY };
    }
    const cs = getComputedStyle(preferred);
    const canScroll = preferred.scrollHeight > preferred.clientHeight + 4;
    if (canScroll) preferred.scrollTop = 120;
    return {
      foundScrollable: true,
      overscrollBehaviorY: cs.overscrollBehaviorY || cs.overscrollBehavior,
      canScroll,
      scrolledTop: preferred.scrollTop,
      pageScrollY: window.scrollY,
    };
  })()`));
}

async function readConversationSafeMetrics(page: Page): Promise<z.infer<typeof ConversationSafeMetricsSchema>> {
  await settleFrames(page);
  return ConversationSafeMetricsSchema.parse(await page.evaluate(`(() => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    const header = view?.querySelector("header") ?? null;
    const ta = document.querySelector('[data-testid="composer-textarea"]');
    const actionBtn = document.querySelector('[data-testid="composer-send-button"], [data-testid="stop-agent-button"]');
    if (header === null || ta === null || actionBtn === null) throw new Error("missing conversation nodes");
    const tr = ta.getBoundingClientRect();
    const sr = actionBtn.getBoundingClientRect();
    const cap = ta.closest(".composer-capsule");
    const cr = cap !== null ? cap.getBoundingClientRect() : tr;
    return {
      headerTop: header.getBoundingClientRect().top,
      lastBottom: Math.max(cr.bottom, tr.bottom, sr.bottom),
      innerHeight: window.innerHeight,
      textareaTop: tr.top,
      textareaBottom: tr.bottom,
    };
  })()`));
}

async function waitForDialogClosed(page: Page): Promise<void> {
  await expect.poll(
    async () => page.locator('[role="dialog"]').filter({ visible: true }).count(),
    { message: "抽屉应已关闭", timeout: 5_000 },
  ).toBe(0);
}

it("#641 验收 2（手机 390×844 满屏列表）：没置顶没打开对话时满屏显示列表，无全局顶栏与连接小标，列表顶有对话与等待数，列表底有「对话、总览、工单、更多」，设备与语言在「更多」里", async () => {
  await withShellBoard(HOME_TERMINALS, async ({ openBoard }) => {
    const page = await openBoard({ viewport: MOBILE, locale: "zh-CN", waitForList: false });
    await waitForListVisible(page);

    expect.soft(await page.locator(".board-header").count(), "无全局 .board-header").toBe(0);
    expect.soft(await page.getByTestId("connection-status").count(), "无连接状态小标").toBe(0);
    expect.soft(await page.getByTestId("conversation-view").filter({ visible: true }).count(), "未打开对话").toBe(0);
    expect.soft(await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).count(), "满屏列表页无三条杠").toBe(0);

    const listBox = await boxOf(page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first());
    expect.soft(listBox.width, "列表满屏展示").toBeGreaterThanOrEqual(340);

    const header = page.getByTestId("sidebar-header").filter({ visible: true });
    await header.waitFor({ state: "visible", timeout: 5_000 });
    const headerText = await header.innerText();
    expect.soft(headerText, "列表顶含「对话」").toContain("对话");
    expect.soft(headerText, "列表顶含等待数摘要").toMatch(/1\s*个等你|等你/u);

    const bottomEntries = page.getByTestId("sidebar-bottom-entries").filter({ visible: true });
    await bottomEntries.waitFor({ state: "visible", timeout: 5_000 });
    expect.soft(await readBarLabels(bottomEntries), "列表底是「对话、总览、工单、更多」").toEqual(["对话", "总览", "工单", "更多"]);
    expect.soft(await readMoreMenu(page), "「更多」里有「设备」和「中/EN」入口").toEqual(["CI", "额度", "设备", "切换界面语言 中/EN"]);

    const viewport = await readViewportMetrics(page);
    expect(viewport.scrollWidth, "满屏列表无横向溢出").toBeLessThanOrEqual(viewport.clientWidth + 1);
  });
});

it("#641 验收 2（手机 390×844 三条杠抽屉）：词典 aria-label、role=dialog、滚抽屉底下不动、选对话自动关闭、Esc 关回焦点、点遮罩关", async () => {
  await withShellBoard(SCROLL_DRAWER_TERMINALS, async ({ openBoard }) => {
    const page = await openBoard({ viewport: MOBILE, locale: "zh-CN", waitForList: false });
    await waitForListVisible(page);
    const firstToggle = page.locator('[data-testid="project-list"] [data-testid^="project-section-"][data-project-name="alpha-repo"] [data-testid^="project-row-"] [aria-expanded="false"]').first();
    if ((await firstToggle.count()) > 0) await firstToggle.click();
    await page.getByText("alpha-working", { exact: true }).filter({ visible: true }).first().click();
    await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 5_000 });

    expect.soft(await page.locator(".board-header").count(), "对话页无全局顶栏").toBe(0);
    expect.soft(await page.getByTestId("detail-back-button").count(), "不再有旧 detail-back-button").toBe(0);

    const trigger = page.getByTestId("mobile-drawer-trigger").filter({ visible: true });
    await trigger.waitFor({ state: "visible", timeout: 5_000 });
    const zhAria = (await trigger.getAttribute("aria-label"))?.trim() ?? "";
    expect(zhAria.length, "中文三条杠 aria-label 非空").toBeGreaterThan(0);

    await trigger.click();
    const dialog = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    await expect.poll(async () => dialog.getByText("alpha-waiting", { exact: true }).isVisible(), { timeout: 5_000 }).toBe(true);

    const scrollCheck = await inspectDrawerScrollIsolation(page);
    expect.soft(scrollCheck.foundScrollable, "抽屉内存在可滚动区域").toBe(true);
    expect.soft(scrollCheck.overscrollBehaviorY, "抽屉滚动区 overscroll-behavior 为 contain").toBe("contain");
    expect.soft(scrollCheck.canScroll, "抽屉内容超出视口可滚动").toBe(true);
    expect.soft(scrollCheck.scrolledTop, "抽屉内部可实际滚动").toBeGreaterThan(0);
    expect.soft(scrollCheck.pageScrollY, "滚抽屉时底下页面 scrollY 不变").toBeLessThanOrEqual(1);

    await switchBoardLocale(page);
    await expect.poll(() => page.evaluate("document.documentElement.lang"), { timeout: 3_000 }).toBe("en");
    await page.keyboard.press("Escape");
    await waitForDialogClosed(page);
    const enAria = (await trigger.getAttribute("aria-label"))?.trim() ?? "";
    expect.soft(enAria.length, "英文三条杠 aria-label 非空").toBeGreaterThan(0);
    expect.soft(enAria, "三条杠 aria-label 随语言从词典切换").not.toBe(zhAria);
    await expect.poll(
      () => page.evaluate('document.activeElement?.getAttribute("data-testid") ?? ""'),
      { message: "按 Esc 关抽屉后焦点回到三条杠按钮", timeout: 3_000 },
    ).toBe("mobile-drawer-trigger");

    await trigger.click();
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    await dialog.getByText("alpha-waiting", { exact: true }).first().click();
    await waitForDialogClosed(page);
    await expect.poll(
      async () => page.getByTestId("conversation-view").getByRole("heading", { name: "alpha-waiting", exact: true }).isVisible(),
      { message: "选另一条对话后切换到新对话", timeout: 5_000 },
    ).toBe(true);

    await trigger.click();
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    const panelBox = await boxOf(page.getByTestId("mobile-drawer-content").or(dialog).first());
    const backdropX = Math.min(MOBILE.width - 2, Math.max(panelBox.right + 8, MOBILE.width - 12));
    await page.mouse.click(backdropX, Math.round(MOBILE.height / 2));
    await waitForDialogClosed(page);
  });
});

it("#641 验收 3（按 #1843 更新）：对话页三条杠右边带「等你定」的件数，跟总览入口一样；切到等你的那个对话后还是这个数，不再另显示琥珀点", async () => {
  await withShellBoard(HOME_TERMINALS, async ({ openBoard }) => {
    const page = await openBoard({ viewport: MOBILE, locale: "zh-CN", waitForList: false });
    await waitForListVisible(page);
    const badge = page.getByTestId("overview-waiting-badge").filter({ visible: true });
    await badge.waitFor({ state: "visible", timeout: 5_000 });
    const onEntry = (await badge.innerText()).trim();
    expect(onEntry, "有一个 AI 在等，件数里有它").toMatch(/^(?:至少 )?1$/u);

    const firstToggle = page.locator('[data-testid="project-list"] [data-testid^="project-section-"][data-project-name="alpha-repo"] [data-testid^="project-row-"] [aria-expanded="false"]').first();
    if ((await firstToggle.count()) > 0) await firstToggle.click();
    await page.getByText("alpha-working", { exact: true }).filter({ visible: true }).first().click();
    await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 5_000 });

    const trigger = page.getByTestId("mobile-drawer-trigger").filter({ visible: true });
    const count = page.getByTestId("mobile-drawer-waiting-count").filter({ visible: true });
    await count.waitFor({ state: "visible", timeout: 5_000 });
    expect((await count.innerText()).trim(), "三条杠上的件数跟总览入口一样").toBe(onEntry);

    const triggerBox = await boxOf(trigger);
    const countBox = await boxOf(count);
    expect.soft(countBox.left + countBox.width / 2, "件数在三条杠按钮右半边").toBeGreaterThanOrEqual(triggerBox.left + triggerBox.width / 2);
    expect.soft(countBox.right, "件数不超出三条杠按钮").toBeLessThanOrEqual(triggerBox.right + 0.5);

    await trigger.click();
    const dialog = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    await dialog.getByText("alpha-waiting", { exact: true }).first().click();
    await waitForDialogClosed(page);
    await expect.poll(
      async () => page.getByTestId("conversation-view").getByRole("heading", { name: "alpha-waiting", exact: true }).isVisible(),
      { timeout: 5_000 },
    ).toBe(true);

    expect((await count.innerText()).trim(), "切过去以后件数不变").toBe(onEntry);
    expect(await page.getByTestId("mobile-drawer-waiting-dot").filter({ visible: true }).count(), "有件数时不另显示琥珀点").toBe(0);
  });
});

it("#641 共用验收（#613 手机 390×844 安全区与视口锁定）：注入 59px/34px 后页头顶边 59–79px、底边距 34–50px、无溢出且键盘弹收恢复", async () => {
  await withConversationBoard({ size: NARROW }, async ({ page }) => {
    await setSafeAreaInsets(page, SAFE_TOP_PX, SAFE_BOTTOM_PX);
    await page.evaluate("window.scrollTo(0, 200)");

    expect.soft(await page.locator(".board-header").count(), "无全局 .board-header").toBe(0);
    expect.soft(await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).count(), "对话页头显示三条杠").toBe(1);

    const vp = await readViewportMetrics(page);
    expect.soft(vp.scrollHeight, "锁视口页 scrollHeight <= innerHeight + 1").toBeLessThanOrEqual(vp.innerHeight + 1);
    expect.soft(vp.scrollWidth, "无横向溢出 scrollWidth <= clientWidth + 1").toBeLessThanOrEqual(vp.clientWidth + 1);
    expect.soft(vp.scrollY, "文档不能被纵向推动").toBeLessThanOrEqual(1);

    const safe = await readConversationSafeMetrics(page);
    const bottomGap = safe.innerHeight - safe.lastBottom;
    expect.soft(safe.headerTop, `对话页头顶边（${safe.headerTop.toFixed(1)}px）在 59–79px`).toBeGreaterThanOrEqual(SAFE_TOP_PX - 0.5);
    expect.soft(safe.headerTop, `对话页头顶边（${safe.headerTop.toFixed(1)}px）在 59–79px`).toBeLessThanOrEqual(SAFE_TOP_PX + 20 + 0.5);
    expect.soft(bottomGap, `最下面内容离屏底（${bottomGap.toFixed(1)}px）在 34–50px`).toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 0.5);
    expect.soft(bottomGap, `最下面内容离屏底（${bottomGap.toFixed(1)}px）在 34–50px`).toBeLessThanOrEqual(SAFE_BOTTOM_PX + 16 + 0.5);

    await page.getByTestId("composer-textarea").click();
    await setMockVisualViewport(page, KEYBOARD_OPEN_HEIGHT);
    const openMetrics = await readConversationSafeMetrics(page);
    expect.soft(openMetrics.textareaTop, "键盘弹起时输入框在可见区顶部内").toBeGreaterThanOrEqual(0);
    expect.soft(openMetrics.textareaBottom, "键盘弹起时输入框底边在 520px 内").toBeLessThanOrEqual(KEYBOARD_OPEN_HEIGHT + 1);

    await page.evaluate("if (document.activeElement instanceof HTMLElement) document.activeElement.blur()");
    await setMockVisualViewport(page, NARROW.height);
    const closedVp = await readViewportMetrics(page);
    const closedSafe = await readConversationSafeMetrics(page);
    const closedGap = closedSafe.innerHeight - closedSafe.lastBottom;
    expect.soft(closedVp.scrollHeight, "键盘收起后整页不高于视口").toBeLessThanOrEqual(NARROW.height + 1);
    expect.soft(closedVp.scrollY, "键盘收起后 scrollY 回到顶部").toBeLessThanOrEqual(1);
    expect(closedGap, "键盘收起后底边距回到 34–50px").toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 0.5);
    expect(closedGap, "键盘收起后底边距回到 34–50px").toBeLessThanOrEqual(SAFE_BOTTOM_PX + 16 + 0.5);
  });
});
