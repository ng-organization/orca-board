import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import {
  boxOf,
  firstInMainArea,
  inMainArea,
  readLeftColumnBox,
  withShellBoard,
  type ShellTerminal,
  type Viewport,
} from "./board-shell-test-fixture.ts";

// #398 验收第 1、2 条（适配 #641 U4 桌面外壳）：宽屏左栏常开（300–360px）列出所有项目与 AI，
// 未选对话时右侧主舞台铺满并居中展示空提示，选中后右侧主舞台与对话视图铺满且内容列宽不超过 1280px（#1122）。
const TERMINALS: readonly ShellTerminal[] = [
  { address: "t1", name: "alpha-waiting", project: "alpha-repo", status: "blocked" },
  { address: "t2", name: "alpha-working", project: "alpha-repo", status: "working" },
  { address: "t3", name: "alpha-replied", project: "alpha-repo", status: "done" },
  { address: "t4", name: "beta-idle", project: "beta-repo", status: "idle" },
  { address: "t5", name: "beta-broken", project: "beta-repo", status: "error" },
];
const PROJECTS = ["alpha-repo", "beta-repo"] as const;
const OPENED = "alpha-working";

async function leftColumnProblems(page: Page, when: string): Promise<string[]> {
  const column = await readLeftColumnBox(page);
  if (column === null) return [`${when}：左栏不在`];
  if (column.width < 299.5 || column.width > 360.5) return [`${when}：左栏宽 ${String(column.width)}px，不在 300–360px 之间`];
  return [];
}

async function expandAllSidebarProjects(page: Page): Promise<void> {
  await expandCollapsedProjects(page.getByTestId("sidebar-project-list"));
}

async function unselectedDesktopProblems(page: Page, size: string): Promise<string[]> {
  const problems: string[] = [];
  await expandAllSidebarProjects(page);
  const sidebar = page.getByTestId("sidebar-project-list");
  for (const name of [...PROJECTS, ...TERMINALS.map((t) => t.name)]) {
    if (!(await sidebar.getByText(name, { exact: true }).first().isVisible())) {
      problems.push(`${size} 没选终端：左栏列表里看不到 ${name}`);
    }
  }
  if ((await inMainArea(page, page.getByTestId("desktop-empty-selection"))).length === 0) {
    problems.push(`${size} 没选终端：右侧主区未显示空提示`);
  }
  if ((await inMainArea(page, page.getByTestId("project-list"))).length > 0) {
    problems.push(`${size} 没选终端：右侧主区仍重复渲染项目列表`);
  }
  return problems;
}

async function openFromSidebar(page: Page, name: string): Promise<void> {
  await expandAllSidebarProjects(page);
  await page.getByTestId("sidebar-project-list").getByText(name, { exact: true }).first().click();
  await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 5_000 });
}

async function detailProblems(page: Page, size: string): Promise<string[]> {
  const column = await readLeftColumnBox(page);
  const detail = page.getByTestId("conversation-view");
  const detailBox = await boxOf(detail);
  const problems: string[] = [];
  if (column !== null && detailBox.left < column.right - 1) problems.push(`${size} 点 AI 后：详情不在左栏右侧的主区`);
  if (!(await detail.getByText(OPENED, { exact: true }).first().isVisible())) problems.push(`${size} 点 AI 后：主区不是 ${OPENED} 的详情`);
  return problems;
}

const SIZES: readonly Viewport[] = [{ width: 1280, height: 800 }, { width: 1920, height: 1080 }];

it("#398 验收 1 常驻左栏：1280×800 和 1920×1080 没选终端时左栏宽 300–360px 列出每个项目和 AI、主区显示空提示；点 AI 后左栏还在、主区是详情", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    for (const viewport of SIZES) {
      const size = `${String(viewport.width)}×${String(viewport.height)}`;
      const page = await openBoard({ viewport, locale: "zh-CN" });
      const problems = [...(await leftColumnProblems(page, `${size} 没选终端`)), ...(await unselectedDesktopProblems(page, size))];
      await openFromSidebar(page, OPENED);
      problems.push(...(await leftColumnProblems(page, `${size} 点 AI 后`)), ...(await detailProblems(page, size)));
      expect(problems, `${size}：宽屏常驻左栏`).toEqual([]);
      await page.context().close();
    }
  });
});

it("#398 验收 2 铺满与居中限宽：1920×1080 时右侧主舞台与对话视图铺满至窗口右沿（差 ≤ 24px），内容列宽不超过 1280px", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    const viewport = { width: 1920, height: 1080 };
    const page = await openBoard({ viewport, locale: "zh-CN" });
    const stageBefore = await boxOf(await firstInMainArea(page, page.locator(".board-detail-stage")));
    expect(viewport.width - stageBefore.right, "未选对话：主舞台右沿离窗口右沿不超过 24px").toBeLessThanOrEqual(24);
    expect(stageBefore.right, "未选对话：主舞台不伸出窗口").toBeLessThanOrEqual(viewport.width + 0.5);

    await openFromSidebar(page, OPENED);
    const stageAfter = await boxOf(await firstInMainArea(page, page.locator(".board-detail-stage")));
    const detail = await boxOf(page.getByTestId("conversation-view"));
    const capsule = await boxOf(page.getByTestId("message-composer").locator(".composer-capsule"));
    expect(viewport.width - stageAfter.right, "详情：主舞台右沿离窗口右沿不超过 24px").toBeLessThanOrEqual(24);
    expect(Math.abs(detail.left - stageAfter.left), "详情：对话视图左沿贴齐主舞台").toBeLessThanOrEqual(1);
    expect(Math.abs(detail.right - stageAfter.right), "详情：对话视图右沿贴齐主舞台").toBeLessThanOrEqual(1);
    expect(capsule.width, "详情：内容列宽度不超过 1280px").toBeLessThanOrEqual(1281);
  });
});
