import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { boxOf, withShellBoard, type ShellTerminal } from "./board-shell-test-fixture.ts";

// #398 验收第 6 条（#653 U16 改写）：已登录报错细横幅（data-testid="error-banner"）紧贴在页头下方、
// 页面可滚区域滚到底后仍在视口内，且文字左侧带感叹圆图标、右侧带「知道了」按钮。
const MANY_IDLE: readonly ShellTerminal[] = [...Array(32).keys()].map((i) => ({
  address: `t${String(i + 10)}`, name: `gamma-idle-${String(i).padStart(2, "0")}`, project: "gamma-repo", status: "idle" as const,
}));
const TERMINALS: readonly ShellTerminal[] = [
  { address: "t1", name: "alpha-replied", project: "alpha-repo", status: "done" },
  { address: "t2", name: "alpha-working", project: "alpha-repo", status: "working" },
  ...MANY_IDLE,
];
const VIEWPORT = { width: 1280, height: 800 } as const;
const MARK_READ = /\/agents\/[^/]+\/read$/u;

async function raiseGlobalErrorAndExpandList(page: Page): Promise<void> {
  await page.route(MARK_READ, (route) => route.abort());
  await expandCollapsedProjects(page.getByTestId("sidebar-project-list"));
  await page.getByTestId("sidebar-project-list").getByText("alpha-replied", { exact: true }).first().click();
  await page.getByTestId("error-banner").waitFor({ state: "visible", timeout: 5_000 });
}

async function scrollEverythingToBottom(page: Page): Promise<number> {
  return z.number().parse(await page.evaluate(`(() => {
    const scrollers = [...document.querySelectorAll("*")].filter((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1);
    for (const el of scrollers) el.scrollTop = el.scrollHeight;
    window.scrollTo(0, document.scrollingElement.scrollHeight);
    return window.scrollY + scrollers.reduce((sum, el) => sum + el.scrollTop, 0);
  })()`));
}

async function readLeadingIconBeforeText(page: Page): Promise<{ readonly text: string; readonly hasLeadingIcon: boolean }> {
  return z.object({ text: z.string(), hasLeadingIcon: z.boolean() }).parse(await page.evaluate(`(() => {
    const banner = document.querySelector('[data-testid="error-banner"]');
    if (banner === null) return { text: "", hasLeadingIcon: false };
    const text = (banner.innerText ?? "").trim();
    const icon = banner.querySelector("svg");
    const textEl = [...banner.querySelectorAll("span, p")].find((el) => el.closest("button") === null && (el.textContent ?? "").trim().length > 0);
    if (icon === null || textEl === undefined) return { text, hasLeadingIcon: false };
    const ir = icon.getBoundingClientRect();
    const tr = textEl.getBoundingClientRect();
    return { text, hasLeadingIcon: ir.width > 0 && ir.height > 0 && ir.right <= tr.left + 2 };
  })()`));
}

it("#398 验收 6（U16 细横幅）全局报错：滚到底后页头下方报错条仍在视口内，且文字左侧带警示图标", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    const page = await openBoard({ viewport: VIEWPORT, locale: "zh-CN" });
    await raiseGlobalErrorAndExpandList(page);
    const scrolled = await scrollEverythingToBottom(page);
    expect(scrolled, "列表可滚区域确实往下滚了").toBeGreaterThan(0);

    const banner = await boxOf(page.getByTestId("error-banner"));
    const header = await boxOf(page.getByTestId("conversation-view").locator("header").first());
    expect(banner.top, "报错细横幅紧贴在页头下方").toBeGreaterThanOrEqual(header.bottom - 1);
    expect(banner.top, "滚到底后报错条上沿仍在视口里").toBeGreaterThanOrEqual(-0.5);
    expect(banner.bottom, "滚到底后报错条下沿仍在视口里").toBeLessThanOrEqual(VIEWPORT.height + 0.5);

    const mark = await readLeadingIconBeforeText(page);
    expect(mark.hasLeadingIcon, `报错文字左侧有警示图标（现在是「${mark.text}」）`).toBe(true);
  });
});
