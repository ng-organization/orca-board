import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { withDotBoard, type DotTerminal } from "./board-status-dots-test-fixture.ts";

// #431 验收标准 1、2（真浏览器）：等你的 AI 那一行里有单独的、看得见的标记（不是彩点本身、不包着彩点，有大小，
// 落在行里），不在等你的行上没有；它所在的项目行有看得见的标记、显示等你的个数。宽屏左栏（1280px，打开一个 AI 后
// 的 aside 左栏）和窄屏列表（390px，返回列表后的 `project-list`）都量。另顺带核对标签页标题以「(1) 」开头。
// 标记的找法（对外约定，与组件测试 BoardApp.waiting-marks.test.tsx 相同）：
//   AI 行：`agent-waiting-mark-<AI id>`，在这一行里面；项目行：`project-waiting-mark-<项目 id>`，在项目块里。
// 造的快照（本机 m1、一个项目 demo-repo）：t1 lead-claude 空着（先点开它），t2 ask-claude 等人批准，
// t3 busy-claude 干活，t4 broken-claude 出错（彩点跟等你同色，但不是等你）。
const TERMINALS: readonly DotTerminal[] = [
  { address: "t1", name: "lead-claude", status: "idle" },
  { address: "t2", name: "ask-claude", status: "blocked" },
  { address: "t3", name: "busy-claude", status: "working" },
  { address: "t4", name: "broken-claude", status: "error" },
];
const NOT_WAITING = ["lead-claude", "busy-claude", "broken-claude"] as const;
const NARROW_VIEWPORT = { width: 390, height: 800 } as const;
const TOLERANCE_PX = 0.5;

interface Box { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

function insideProblems(inner: Box | null, outer: Box | null, what: string): string[] {
  if (inner === null) return [`${what}没有大小（看不见）`];
  if (inner.width <= 0 || inner.height <= 0) return [`${what}大小是 ${String(inner.width)}x${String(inner.height)}`];
  if (outer === null) return [`${what}所在的行看不见`];
  const outside = inner.x < outer.x - TOLERANCE_PX || inner.y < outer.y - TOLERANCE_PX
    || inner.x + inner.width > outer.x + outer.width + TOLERANCE_PX || inner.y + inner.height > outer.y + outer.height + TOLERANCE_PX;
  return outside ? [`${what}不在行里`] : [];
}

async function rowMarkProblems(row: Locator, agentId: string): Promise<string[]> {
  const mark = row.getByTestId(`agent-waiting-mark-${agentId}`);
  if ((await mark.count()) !== 1) return [`行里等你标记有 ${String(await mark.count())} 个`];
  if (!(await mark.isVisible())) return ["行里等你标记看不见"];
  const problems = insideProblems(await mark.boundingBox(), await row.boundingBox(), "等你标记");
  const markSelector = `[data-testid="agent-waiting-mark-${agentId}"]`;
  const isOrInDot = await row.locator(`[data-status-dot]${markSelector}, [data-status-dot] ${markSelector}`).count();
  if (isOrInDot > 0) problems.push("等你标记就是彩点（或在彩点里面）");
  if ((await mark.locator("[data-status-dot]").count()) > 0) problems.push("等你标记包着彩点，不是单独的元素");
  return problems;
}

async function projectMarkProblems(list: Locator, count: number): Promise<string[]> {
  const section = list.locator('[data-testid^="project-section-"]');
  const sectionTestId = (await section.count()) === 1 ? await section.getAttribute("data-testid") : null;
  if (sectionTestId === null) return ["找不到唯一的项目块"];
  const projectId = sectionTestId.slice("project-section-".length);
  const mark = section.getByTestId(`project-waiting-mark-${projectId}`);
  if ((await mark.count()) !== 1 || !(await mark.isVisible())) return ["项目行的等你标记不存在或看不见"];
  const box = await mark.boundingBox();
  const text = await mark.innerText();
  const problems = box === null || box.width <= 0 || box.height <= 0 ? ["项目行的等你标记没有大小"] : [];
  if (!new RegExp(`(^|\\D)${String(count)}(\\D|$)`, "u").test(text)) problems.push(`项目行标记「${text}」里没有个数 ${String(count)}`);
  return problems;
}

async function layoutProblems(list: Locator, rowOf: (name: string) => Locator, agentIdOf: (name: string) => string): Promise<Record<string, string[]>> {
  const problems: Record<string, string[]> = {};
  const askId = agentIdOf("ask-claude");
  await expect.poll(async () => rowOf("ask-claude").getByTestId(`agent-waiting-mark-${askId}`).count(), {
    message: "ask-claude 的行里出现等你标记", timeout: 5_000,
  }).toBe(1);
  const ask = await rowMarkProblems(rowOf("ask-claude"), askId);
  if (ask.length > 0) problems["ask-claude 行"] = ask;
  for (const name of NOT_WAITING) {
    const marks = await rowOf(name).locator('[data-testid^="agent-waiting-mark-"]').count();
    if (marks !== 0) problems[`${name} 行`] = [`不在等你，却有 ${String(marks)} 个等你标记`];
  }
  const project = await projectMarkProblems(list, 1);
  if (project.length > 0) problems["项目行"] = project;
  return problems;
}

async function backToNarrowList(page: Page): Promise<Locator> {
  await page.setViewportSize(NARROW_VIEWPORT);
  const trigger = page.getByTestId("mobile-drawer-trigger");
  await trigger.waitFor({ state: "visible", timeout: 5_000 });
  await trigger.click();
  const drawer = page.getByTestId("mobile-drawer-content");
  const list = drawer.getByTestId("project-list");
  await list.waitFor({ state: "visible", timeout: 5_000 });
  await expect.poll(async () => {
    const box = await drawer.boundingBox();
    return box !== null && Math.abs(box.x) <= TOLERANCE_PX;
  }, { message: "抽屉滑入到位后再量坐标", timeout: 5_000 }).toBe(true);
  return list;
}

it("#431 标准1、2 真浏览器：宽屏左栏和窄屏列表里，等你的 AI 行有单独、看得见的标记，不等你的行没有；项目行看得见、显示个数；标题以 (1) 开头", async () => {
  const checked: string[] = [];
  await withDotBoard(TERMINALS, { locales: ["zh-CN"], openByName: "lead-claude" }, async ({ page, sidebar, agentIdOf }) => {
    const sidebarRow = (name: string): Locator => sidebar.getByTestId(`agent-row-${agentIdOf(name)}`);
    expect(await layoutProblems(sidebar, sidebarRow, agentIdOf), "宽屏左栏").toEqual({});
    expect(await page.title(), "标签页标题前面是等你的个数").toMatch(/^\(1\) \S/u);
    checked.push("宽屏左栏");

    const list = await backToNarrowList(page);
    expect(await sidebar.isVisible(), "窄屏列表时左栏不显示").toBe(false);
    const listRow = (name: string): Locator => list.getByTestId(`agent-row-${agentIdOf(name)}`);
    expect(await layoutProblems(list, listRow, agentIdOf), "窄屏列表").toEqual({});
    checked.push("窄屏列表");
  });
  expect(checked, "宽屏左栏、窄屏列表都量过").toEqual(["宽屏左栏", "窄屏列表"]);
});
