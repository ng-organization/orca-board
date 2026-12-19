import type { Locator } from "playwright-core";
import { z } from "zod";
import type { IssuesWindow } from "./board-issues-collapse-test-fixture.ts";

// #930 验收测试：在真浏览器里读工单页的样子。不认类名，只认约定的结构：
// 项目卡片 data-testid="issues-project-<项目号>"；标题行是 <h3> 里带 aria-expanded 的原生按钮，
// aria-controls 指向展开内容；展开后每组组名是 <h4>（组名后面跟数目）。组名由测试文件传进来。

export function toggleOf(card: Locator): Locator {
  return card.locator("h3 button[aria-expanded]");
}

/** 折叠按钮的 aria-expanded；按钮没有或不止一个时返回说明，失败时一眼看出原因。 */
export async function readExpanded(card: Locator): Promise<string> {
  const toggle = toggleOf(card);
  const count = await toggle.count();
  if (count !== 1) return `(header <h3> has ${String(count)} button[aria-expanded], expected 1)`;
  return (await toggle.getAttribute("aria-expanded")) ?? "(toggle has no aria-expanded)";
}

/** aria-controls 指向的内容现在看不看得见（不在文档里也算看不见）。 */
export async function panelVisible(card: Locator): Promise<boolean> {
  const toggle = toggleOf(card);
  if ((await toggle.count()) !== 1) return false;
  const panelId = (await toggle.getAttribute("aria-controls")) ?? "";
  if (panelId === "") return false;
  return card.page().locator(`[id=${JSON.stringify(panelId)}]`).isVisible();
}

export const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** 「组名 数目」：组名后面跟着数目，中间可以有空格或冒号。 */
function countPattern(label: string): RegExp {
  return new RegExp(`${escapeRe(label)}\\s*[:：·]?\\s*(\\d+)(?!\\d)`, "u");
}

/** 标题行（折叠按钮）里看得见的字；没有折叠按钮时是空串。 */
export async function readHeaderText(card: Locator): Promise<string> {
  const toggle = toggleOf(card);
  return (await toggle.count()) === 1 ? toggle.innerText() : "";
}

export function parseGroupCounts(text: string, labels: readonly string[]): Record<string, number> {
  return Object.fromEntries(labels.flatMap((label) => {
    const match = countPattern(label).exec(text);
    return match === null ? [] : [[label, Number(match[1])]];
  }));
}

/** 标题行里出现的组名，按出现先后排。 */
export function labelOrder(text: string, labels: readonly string[]): readonly string[] {
  return labels.filter((label) => text.includes(label)).sort((a, b) => text.indexOf(a) - text.indexOf(b));
}

export interface GroupReading {
  readonly label: string;
  readonly count: number;
  readonly rows: number;
  readonly visible: boolean;
}

const RawGroupsSchema = z.array(z.object({ text: z.string(), rows: z.number(), visible: z.boolean() }));

// 每个 <h4> 往上找「只含这一个 <h4> 的最大外层」当这一组，数组里带「#号」的按钮或链接（即一张张单）。
function groupsJs(rootExpr: string): string {
  return `(() => {
    const root = ${rootExpr};
    if (root === null) return [];
    return [...root.querySelectorAll("h4")].map((h4) => {
      let box = h4;
      while (box.parentElement !== null && box.parentElement !== root && box.parentElement.querySelectorAll("h4").length === 1) box = box.parentElement;
      const rows = [...box.querySelectorAll("button, a")].filter((el) => /#\\d+/u.test(el.textContent || "")).length;
      return { text: (h4.textContent || "").trim(), rows, visible: h4.checkVisibility() };
    });
  })()`;
}

function toReadings(raw: unknown, labels: readonly string[]): readonly GroupReading[] {
  return RawGroupsSchema.parse(raw).map((group) => {
    const label = labels.find((item) => group.text.includes(item)) ?? group.text;
    return { label, count: Number(countPattern(label).exec(group.text)?.[1] ?? Number.NaN), rows: group.rows, visible: group.visible };
  });
}

/** 展开内容（aria-controls 指向的那块）里的各组。 */
export async function readPanelGroups(card: Locator, labels: readonly string[]): Promise<readonly GroupReading[]> {
  const panelId = (await toggleOf(card).getAttribute("aria-controls")) ?? "";
  return toReadings(await card.page().evaluate(groupsJs(`document.getElementById(${JSON.stringify(panelId)})`)), labels);
}

/** 整个工单页里的各组（单项目筛选时用）。 */
export async function readPageGroups(win: IssuesWindow, labels: readonly string[]): Promise<readonly GroupReading[]> {
  return toReadings(await win.page.evaluate(groupsJs(`document.querySelector('[data-testid="sidebar-issues-page"]')`)), labels);
}

const WaitingColorSchema = z.object({ color: z.string().nullable(), token: z.string() });

/** 标题行里 label 后面那个数的计算颜色，以及页面上 --color-status-waiting-fg 的值。 */
export async function readCountColor(card: Locator, label: string): Promise<z.infer<typeof WaitingColorSchema>> {
  const testId = (await card.getAttribute("data-testid")) ?? "";
  return WaitingColorSchema.parse(await card.page().evaluate(`((testId, source) => {
    const token = getComputedStyle(document.documentElement).getPropertyValue("--color-status-waiting-fg").trim().toLowerCase();
    const button = document.querySelector('[data-testid="' + testId + '"] h3 button[aria-expanded]');
    if (button === null) return { color: null, token };
    const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let all = "";
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) { nodes.push({ node, start: all.length }); all += node.textContent; }
    const match = new RegExp(source, "u").exec(all);
    if (match === null) return { color: null, token };
    const digitAt = match.index + match[0].length - match[1].length;
    const hit = nodes.filter((item) => item.start <= digitAt).pop();
    return { color: getComputedStyle(hit.node.parentElement).color, token };
  })(${JSON.stringify(testId)}, ${JSON.stringify(countPattern(label).source)})`));
}

const CardBoxSchema = z.object({
  id: z.string(), width: z.number(), clientHeight: z.number(), scrollHeight: z.number(),
  clientWidth: z.number(), scrollWidth: z.number(), toggleHeight: z.number(), toggleWidth: z.number(),
});
const LayoutSchema = z.object({
  docScroll: z.number(), docClient: z.number(), pageScroll: z.number(), pageClient: z.number(), cards: z.array(CardBoxSchema),
});
export type IssuesLayout = z.infer<typeof LayoutSchema>;

/** 整页、工单页和每张项目卡片的尺寸，以及卡片标题行折叠按钮的大小。 */
export async function measureLayout(win: IssuesWindow, projectIds: readonly string[]): Promise<IssuesLayout> {
  return LayoutSchema.parse(await win.page.evaluate(`((ids) => {
    const de = document.documentElement;
    const page = document.querySelector('[data-testid="sidebar-issues-page"]');
    const cards = ids.map((id) => {
      const card = document.querySelector('[data-testid="issues-project-' + id + '"]');
      if (card === null) return { id, width: 0, clientHeight: 0, scrollHeight: 0, clientWidth: 0, scrollWidth: 0, toggleHeight: 0, toggleWidth: 0 };
      const toggle = card.querySelector("h3 button[aria-expanded]");
      const box = toggle === null ? { height: 0, width: 0 } : toggle.getBoundingClientRect();
      return {
        id, width: card.getBoundingClientRect().width, clientHeight: card.clientHeight, scrollHeight: card.scrollHeight,
        clientWidth: card.clientWidth, scrollWidth: card.scrollWidth, toggleHeight: box.height, toggleWidth: box.width,
      };
    });
    return { docScroll: de.scrollWidth, docClient: de.clientWidth, pageScroll: page.scrollWidth, pageClient: page.clientWidth, cards };
  })(${JSON.stringify(projectIds)})`));
}
