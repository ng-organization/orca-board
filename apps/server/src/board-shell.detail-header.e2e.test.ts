import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { withShellBoard, type ShellLocale, type ShellTerminal } from "./board-shell-test-fixture.ts";

// #398 验收第 4 条：详情页头。1280×800、中英文各一遍、名字 40 个字符的 AI：详情页头里所有按钮在同一行
// （上沿对齐，不折行）。「详情页头」= 详情（data-testid="conversation-view"）里同时装着 AI 名字和叫停按钮
// （data-testid="stop-agent-button"）的最小那一块；里面看得见的每个按钮都要量。
const LONG_NAME = "shell-topbar-detail-header-long-name-398";
const TERMINALS: readonly ShellTerminal[] = [
  { address: "t1", name: LONG_NAME, project: "alpha-repo", status: "working" },
  { address: "t2", name: "alpha-idle", project: "alpha-repo", status: "idle" },
];
const VIEWPORT = { width: 1280, height: 800 } as const;

const HeaderButtonSchema = z.object({ text: z.string(), top: z.number(), left: z.number(), right: z.number() });
const HeaderSchema = z.object({ buttons: z.array(HeaderButtonSchema), hasStop: z.boolean() });

async function readHeaderButtons(page: Page): Promise<z.infer<typeof HeaderSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    const stop = view?.querySelector('[data-testid="stop-agent-button"]') ?? null;
    if (view === null || stop === null) return { buttons: [], hasStop: false };
    const name = [...view.querySelectorAll("*")].find((el) => el.childElementCount === 0 && el.textContent.trim() === ${JSON.stringify(LONG_NAME)});
    if (name === undefined) throw new Error("the AI name is not shown in the detail view");
    let header = stop.parentElement;
    while (header !== null && !header.contains(name)) header = header.parentElement;
    if (header === null) throw new Error("no element holds both the AI name and the stop button");
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const buttons = [...header.querySelectorAll('button, [role="button"]')].filter(shown).map((el) => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent.trim(), top: r.top, left: r.left, right: r.right };
    });
    return { buttons, hasStop: true };
  })()`);
  return HeaderSchema.parse(raw);
}

async function expectHeaderButtonsInOneRow(page: Page, locale: ShellLocale): Promise<void> {
  await expandCollapsedProjects(page);
  await page.getByTestId("sidebar-project-list").getByText(LONG_NAME, { exact: true }).first().click();
  await page.getByTestId("stop-agent-button").waitFor({ state: "visible", timeout: 5_000 });
  const header = await readHeaderButtons(page);
  expect(header.hasStop, `${locale}：详情页头里有叫停按钮`).toBe(true);
  expect(header.buttons.length, `${locale}：详情页头里量到历史会话、终端画面、叫停等按钮`).toBeGreaterThanOrEqual(3);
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
