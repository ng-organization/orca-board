import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  U5_DESKTOP,
  U5_MOBILE,
  expandAllIn,
  withU5Board,
  type U5TerminalSpec,
} from "./board-conversation-u5-test-fixture.ts";

// #696 验收第 2 条（看板 e2e）：真浏览器里打开看板，造两个挂在 orca-board 项目下的终端（项目名取自工作目录名）：
//   t1 where=「orca-board / 负责人：首页项目卡」 role=lead       ← 列表行显示「负责人：首页项目卡」，
//                                                                  不显示「orca-board / 」，不再另挂「负责人」小标
//   t2 名字 research-claude                      role=researcher ← 角色小标显示「调研」
// #1340 起手机列表把角色从名字里拿出来：名字写「首页项目卡」，第二行写一次「负责人」；电脑不变。
// 电脑宽度的左栏（aside.board-sidebar）和手机宽度的列表（project-list）都量；行是
// `[role="treeitem"][data-terminal-id="m1:<地址>"]`，角色小标是行里可见的 `[data-label-key="role"]`。

const PROJECT = "orca-board";
const LEAD_WHERE = "orca-board / 负责人：首页项目卡";
const LEAD_NAME = "负责人：首页项目卡";
const PHONE_LEAD_NAME = "首页项目卡";
const SIDEBAR = "aside.board-sidebar";
const MOBILE_LIST = '[data-testid="project-list"]';

const TERMINALS: readonly U5TerminalSpec[] = [
  { address: "t1", name: "lead-claude", project: PROJECT, state: "idle", provider: "claude-code", labels: { where: LEAD_WHERE, role: "lead" } },
  { address: "t2", name: "research-claude", project: PROJECT, state: "idle", provider: "claude-code", labels: { role: "researcher" } },
];

const RowViewSchema = z.object({
  project: z.string().nullable(),
  text: z.string(),
  roleTags: z.array(z.string()),
  rowAria: z.string(),
  openAria: z.string(),
});
type RowView = z.infer<typeof RowViewSchema>;

// What a person sees on one row (own content only, nested child rows left out) and what a screen reader reads.
const READ_ROW_JS = `(el) => {
  const ownedBy = (node) => node.closest('[role="treeitem"]') === el;
  const shown = (node) => {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility === "visible";
  };
  const parts = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const host = node.parentElement;
    if (host !== null && ownedBy(host) && shown(host)) parts.push(node.data);
  }
  const open = Array.from(el.querySelectorAll('[data-testid^="agent-open-"]')).find(ownedBy);
  const project = el.closest("[data-project-name]");
  return {
    project: project === null ? null : project.getAttribute("data-project-name"),
    text: parts.join(" ").replace(/\\s+/g, " ").trim(),
    roleTags: Array.from(el.querySelectorAll('[data-label-key="role"]'))
      .filter((chip) => ownedBy(chip) && shown(chip))
      .map((chip) => (chip.textContent ?? "").trim()),
    rowAria: el.getAttribute("aria-label") ?? "",
    openAria: open === undefined ? "" : (open.getAttribute("aria-label") ?? ""),
  };
}`;

async function readRow(page: Page, scopeSelector: string, terminalId: string): Promise<RowView> {
  const rowSelector = `${scopeSelector} [role="treeitem"][data-terminal-id="${terminalId}"]`;
  await page.locator(rowSelector).first().waitFor({ state: "visible", timeout: 5_000 });
  return RowViewSchema.parse(await page.evaluate(`(${READ_ROW_JS})(document.querySelector(${JSON.stringify(rowSelector)}))`));
}

// What the acceptance item checks on each row, as yes/no facts, so one comparison shows every difference.
function leadFacts(view: RowView) {
  return {
    "挂在 orca-board 项目下": view.project === PROJECT,
    "行显示「负责人：首页项目卡」": view.text.includes(LEAD_NAME),
    "行不显示「orca-board / 」": !view.text.includes("orca-board / "),
    "不另挂角色小标（看到的小标）": view.roleTags,
    "行的读屏文字照旧读得到「角色：负责人」": view.rowAria.includes("角色：负责人"),
    "打开按钮的读屏文字照旧读得到「角色：负责人」": view.openAria.includes("角色：负责人"),
    "读屏文字里的名字也不带「orca-board / 」": !view.rowAria.includes("orca-board / "),
  };
}

const LEAD_EXPECTED: ReturnType<typeof leadFacts> = {
  "挂在 orca-board 项目下": true,
  "行显示「负责人：首页项目卡」": true,
  "行不显示「orca-board / 」": true,
  "不另挂角色小标（看到的小标）": [],
  "行的读屏文字照旧读得到「角色：负责人」": true,
  "打开按钮的读屏文字照旧读得到「角色：负责人」": true,
  "读屏文字里的名字也不带「orca-board / 」": true,
};

function phoneLeadFacts(view: RowView) {
  return {
    "挂在 orca-board 项目下": view.project === PROJECT,
    "行以名字「首页项目卡」开头": view.text.startsWith(PHONE_LEAD_NAME),
    "名字里不带角色": !view.text.includes(LEAD_NAME),
    "角色写了几次": view.text.split("负责人").length - 1,
    "写角色的地方": view.roleTags,
    "行的读屏文字照旧读得到全名和「角色：负责人」": view.rowAria.includes(LEAD_NAME) && view.rowAria.includes("角色：负责人"),
    "打开按钮的读屏文字照旧读得到「角色：负责人」": view.openAria.includes("角色：负责人"),
    "行和读屏文字都不带「orca-board / 」": !view.text.includes("orca-board / ") && !view.rowAria.includes("orca-board / "),
  };
}

const PHONE_LEAD_EXPECTED: ReturnType<typeof phoneLeadFacts> = {
  "挂在 orca-board 项目下": true,
  "行以名字「首页项目卡」开头": true,
  "名字里不带角色": true,
  "角色写了几次": 1,
  "写角色的地方": ["负责人"],
  "行的读屏文字照旧读得到全名和「角色：负责人」": true,
  "打开按钮的读屏文字照旧读得到「角色：负责人」": true,
  "行和读屏文字都不带「orca-board / 」": true,
};

function researcherFacts(view: RowView) {
  return {
    "挂在 orca-board 项目下": view.project === PROJECT,
    "角色小标（看到的小标）": view.roleTags,
    "行不显示英文原词 researcher": !view.text.includes("researcher"),
  };
}

const RESEARCHER_EXPECTED: ReturnType<typeof researcherFacts> = {
  "挂在 orca-board 项目下": true,
  "角色小标（看到的小标）": ["调研"],
  "行不显示英文原词 researcher": true,
};

async function readBothRows<T>(page: Page, scopeSelector: string, factsOfLead: (view: RowView) => T) {
  return {
    "t1 where=「orca-board / 负责人：首页项目卡」 role=lead": factsOfLead(await readRow(page, scopeSelector, "m1:t1")),
    "t2 role=researcher": researcherFacts(await readRow(page, scopeSelector, "m1:t2")),
  };
}

const expectBoth = <T>(lead: T) => ({
  "t1 where=「orca-board / 负责人：首页项目卡」 role=lead": lead,
  "t2 role=researcher": RESEARCHER_EXPECTED,
});

it("#696 验收第 2 条 看板 e2e：where「orca-board / 负责人：首页项目卡」挂在 orca-board 下的终端，电脑左栏显示「负责人：首页项目卡」、不另挂「负责人」小标，手机列表名字是「首页项目卡」、第二行写一次「负责人」，都不显示「orca-board / 」；role=researcher 的终端角色小标显示「调研」（电脑左栏与手机列表）", async () => {
  await withU5Board({ terminals: TERMINALS }, async ({ openPage }) => {
    const desktop = await openPage({ viewport: U5_DESKTOP, locale: "zh-CN" });
    await expandAllIn(desktop.locator(SIDEBAR));
    const desktopSeen = await readBothRows(desktop, SIDEBAR, leadFacts);

    const mobile = await openPage({ viewport: U5_MOBILE, locale: "zh-CN" });
    await expandAllIn(mobile.locator(MOBILE_LIST).filter({ visible: true }).first());
    const mobileSeen = await readBothRows(mobile, MOBILE_LIST, phoneLeadFacts);

    expect({ "电脑左栏": desktopSeen, "手机列表": mobileSeen }).toEqual({ "电脑左栏": expectBoth(LEAD_EXPECTED), "手机列表": expectBoth(PHONE_LEAD_EXPECTED) });
  });
});
