import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { boxOf, withShellBoard, type ShellTerminal } from "./board-shell-test-fixture.ts";

// #398 验收第 6 条：全局报错（data-testid="error-banner"）吸顶、文字前有 ▲。
// 造一个全局报错：拦下「标看过」请求让它失败（点开一个有新回复的 AI 时板子会发这个请求）；
// 在左栏放 30 多个展开的 AI 使滚动区高于视口，然后把所有可滚动区滚到底，报错条仍在视口内。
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
  await page.getByTestId("sidebar-project-list").getByText("alpha-replied", { exact: true }).first().click();
  await page.getByTestId("error-banner").waitFor({ state: "visible", timeout: 5_000 });
  const collapsed = page.locator('aside.board-sidebar [data-testid^="project-row-"] [aria-expanded="false"]');
  while ((await collapsed.count()) > 0) {
    await collapsed.first().click();
  }
}

async function scrollEverythingToBottom(page: Page): Promise<number> {
  return z.number().parse(await page.evaluate(`(() => {
    const scrollers = [...document.querySelectorAll("*")].filter((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1);
    for (const el of scrollers) el.scrollTop = el.scrollHeight;
    window.scrollTo(0, document.scrollingElement.scrollHeight);
    return window.scrollY + scrollers.reduce((sum, el) => sum + el.scrollTop, 0);
  })()`));
}

async function readMarkBeforeText(page: Page): Promise<{ readonly text: string; readonly marked: boolean }> {
  return z.object({ text: z.string(), marked: z.boolean() }).parse(await page.evaluate(`(() => {
    const banner = document.querySelector('[data-testid="error-banner"]');
    const text = banner.innerText.trim();
    const firstWithText = [...banner.querySelectorAll("*")].find((el) => el.childElementCount === 0 && el.textContent.trim() !== "");
    const before = [banner, firstWithText].filter((el) => el !== undefined).map((el) => getComputedStyle(el, "::before").content);
    return { text, marked: text.startsWith("▲") || before.some((content) => /^"\\s*▲/.test(content)) };
  })()`));
}

it("#398 验收 6 全局报错：出全局报错时把页面滚到底，报错条仍在视口里；文字前有 ▲", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    const page = await openBoard({ viewport: VIEWPORT, locale: "zh-CN" });
    await raiseGlobalErrorAndExpandList(page);
    const scrolled = await scrollEverythingToBottom(page);
    expect(scrolled, "列表可滚区域确实往下滚了").toBeGreaterThan(0);

    const banner = await boxOf(page.getByTestId("error-banner"));
    expect(banner.top, "滚到底后报错条上沿仍在视口里").toBeGreaterThanOrEqual(-0.5);
    expect(banner.bottom, "滚到底后报错条下沿仍在视口里").toBeLessThanOrEqual(VIEWPORT.height + 0.5);

    const mark = await readMarkBeforeText(page);
    expect(mark.marked, `报错文字前有 ▲（现在是「${mark.text}」）`).toBe(true);
  });
});
