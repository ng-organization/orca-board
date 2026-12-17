import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { withShellBoard, type ShellLocale, type ShellTerminal } from "./board-shell-test-fixture.ts";

// #398 验收第 4 条（U7 #644 同步）：详情页头。1280×800、中英文各一遍、名字 40 个字符的 AI：详情页头里所有按钮在同一行
// （上沿对齐，不折行）。U7 已将叫停按钮（data-testid="stop-agent-button"）移至底部输入框，「详情页头」直接定位
// 详情（data-testid="conversation-view"）内的 <header>，里面看得见的每个按钮都要量，并确认页头不再渲染叫停按钮。
const LONG_NAME = "shell-topbar-detail-header-long-name-398";
const TERMINALS: readonly ShellTerminal[] = [
  { address: "t1", name: LONG_NAME, project: "alpha-repo", status: "working" },
  { address: "t2", name: "alpha-idle", project: "alpha-repo", status: "idle" },
];
const VIEWPORT = { width: 1280, height: 800 } as const;

const HeaderButtonSchema = z.object({ text: z.string(), top: z.number(), left: z.number(), right: z.number() });
const HeaderSchema = z.object({ buttons: z.array(HeaderButtonSchema), hasName: z.boolean(), hasStopInHeader: z.boolean() });

async function readHeaderButtons(page: Page): Promise<z.infer<typeof HeaderSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    const header = view?.querySelector("header") ?? null;
    if (view === null || header === null) return { buttons: [], hasName: false, hasStopInHeader: false };
    const name = [...header.querySelectorAll("*")].find((el) => el.childElementCount === 0 && el.textContent.trim() === ${JSON.stringify(LONG_NAME)});
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const buttons = [...header.querySelectorAll('button, [role="button"]')].filter(shown).map((el) => {
      const r = el.getBoundingClientRect();
      const label = (el.textContent.trim() || el.getAttribute("aria-label") || el.getAttribute("title") || "").trim();
      return { text: label, top: r.top, left: r.left, right: r.right };
    });
    return {
      buttons,
      hasName: name !== undefined,
      hasStopInHeader: header.querySelector('[data-testid="stop-agent-button"]') !== null,
    };
  })()`);
  return HeaderSchema.parse(raw);
}

async function expectHeaderButtonsInOneRow(page: Page, locale: ShellLocale): Promise<void> {
  await expandCollapsedProjects(page);
  await page.getByTestId("sidebar-project-list").getByText(LONG_NAME, { exact: true }).first().click();
  await page.getByTestId("conversation-view").locator("header").waitFor({ state: "visible", timeout: 5_000 });
  await page.getByTestId("stop-agent-button").waitFor({ state: "visible", timeout: 5_000 });
  const header = await readHeaderButtons(page);
  expect(header.hasName, `${locale}：详情页头包含 40 字 AI 名字`).toBe(true);
  expect(header.hasStopInHeader, `${locale}：详情页头不再渲染叫停按钮`).toBe(false);
  expect(header.buttons.length, `${locale}：详情页头里至少量到「⋯」菜单等可见按钮`).toBeGreaterThanOrEqual(1);
  const tops = header.buttons.map((b) => b.top);
  const spread = Math.max(...tops) - Math.min(...tops);
  expect(spread, `${locale}：详情页头所有按钮上沿对齐、不折行（${JSON.stringify(header.buttons)}）`).toBeLessThanOrEqual(1);
  for (const button of header.buttons) {
    expect(button.right, `${locale}：按钮「${button.text}」没被挤出窗口`).toBeLessThanOrEqual(VIEWPORT.width + 0.5);
  }
}

it("#398 验收 4 详情页头：1280×800、中英文各一遍、名字 40 个字符的 AI，详情页头里所有按钮在同一行（上沿对齐，不折行）", async () => {
  expect(LONG_NAME.length, "AI 名字正好 40 个字符").toBe(40);
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    for (const locale of ["zh-CN", "en"] as const) {
      const page = await openBoard({ viewport: VIEWPORT, locale });
      await expectHeaderButtonsInOneRow(page, locale);
      await page.context().close();
    }
  });
});
