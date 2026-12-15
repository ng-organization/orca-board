import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { withShellBoard, type ShellLocale, type ShellTerminal, type Viewport } from "./board-shell-test-fixture.ts";

// #432 验收标准 1（没有入口）、2（页面打不开）。
// 看板上两个 AI：waiting-alpha 在等批准（没装钩子，后台给它列一道回终端答的题，所以「有题在等」），working-beta 在干活。
// 先打开 waiting-alpha 的对话、等它的题出现（确认看板已拿到题目列表，入口若还在此时一定画出来了），再回 AI 列表。
// 入口按两种办法找，只要页面上还有一样就算没删干净：
// - 开工前的 data-testid：顶栏 / 左栏头的待回答按钮和它的数、列表上方的待答条和它的按钮、对话页锁定提示里的「去答」按钮；
// - 开工前词典里这几个入口和集中答页的文字（questions.nav_button、nav_button_aria、nav_count、go_answer_button、
//   banner_pending_summary、view_title 的中英文），查页面上看得到的字和悬停 / 读屏文字，防只改名不删。
const TERMINALS: readonly ShellTerminal[] = [
  { address: "t1", name: "waiting-alpha", project: "alpha-repo", status: "blocked" },
  { address: "t2", name: "working-beta", project: "alpha-repo", status: "working" },
];
const WAITING_AGENT_ID = "m1:t1";
const WIDE: Viewport = { width: 1280, height: 800 };
const PHONE: Viewport = { width: 390, height: 844 };

const ENTRY_TEST_IDS: readonly string[] = [
  "nav-questions-button", "nav-questions-count", "pending-questions-bar", "pending-questions-bar-button",
  "composer-go-questions-button", "question-inbox-view",
];
/** 开工前词典文字：集中答 / 打开问题集中答 / 去集中答 / 问题集中答 / 当前有 N 个问题等你处理，及英文对应。 */
const ENTRY_WORDING: readonly RegExp[] = [
  /集中答/u, /当前有 \d+ 个问题等你处理/u,
  /Open pending questions/u, /Answer in queue/u, /\d+ questions? waiting for your answer/u, /Pending Questions/u,
];
/** 按钮名（看得到的字或读屏名）：顶栏按钮「集中答」/「Questions」（可带数），或只剩一个数「N 个问题」/「N questions」。 */
const ENTRY_BUTTON_NAMES: readonly RegExp[] = [/^(?:集中答|Questions)(?:\s|$)/u, /^\d+\s*(?:个问题|questions?)$/u];

const PageScanSchema = z.object({ testIds: z.array(z.string()), text: z.string(), buttonNames: z.array(z.string()) });

const SCAN_SCRIPT = `(() => {
  const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
  const squash = (s) => s.replace(/\\s+/gu, " ").trim();
  const testIds = [...document.querySelectorAll("[data-testid]")].map((el) => el.getAttribute("data-testid"));
  const attributes = [];
  for (const el of document.body.querySelectorAll("*")) {
    if (!shown(el)) continue;
    for (const name of ["aria-label", "title", "aria-description", "placeholder", "alt"]) {
      const value = el.getAttribute(name);
      if (value !== null) attributes.push(value);
    }
  }
  const buttonNames = [];
  for (const el of document.querySelectorAll("button, a, [role=button]")) {
    if (!shown(el)) continue;
    buttonNames.push(squash(el.innerText));
    const label = el.getAttribute("aria-label");
    if (label !== null) buttonNames.push(squash(label));
  }
  return { testIds, text: [document.title, document.body.innerText, ...attributes].join("\\n"), buttonNames };
})()`;

async function entriesOnPage(page: Page, where: string): Promise<string[]> {
  const scan = PageScanSchema.parse(await page.evaluate(SCAN_SCRIPT));
  return [
    ...ENTRY_TEST_IDS.filter((id) => scan.testIds.includes(id)).map((id) => `${where}：还有 data-testid=${id}`),
    ...ENTRY_WORDING.filter((re) => re.test(scan.text)).map((re) => `${where}：还看得到入口文字 ${String(re)}`),
    ...scan.buttonNames.filter((name) => ENTRY_BUTTON_NAMES.some((re) => re.test(name))).map((name) => `${where}：还有按钮「${name}」`),
  ];
}

// Sets a page flag the moment the question inbox page is ever put on screen.
async function watchForInboxPage(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const mark = () => { if (document.querySelector('[data-testid="question-inbox-view"]') !== null) globalThis.__orcaInboxShown432 = true; };
    mark();
    new MutationObserver(mark).observe(document, { childList: true, subtree: true });
  })()`);
}

async function inboxPageWasShown(page: Page): Promise<boolean> {
  return z.boolean().parse(await page.evaluate("globalThis.__orcaInboxShown432 === true"));
}

async function openWaitingConversation(page: Page): Promise<Locator> {
  await page.getByTestId(`agent-open-${WAITING_AGENT_ID}`).filter({ visible: true }).first().click();
  const view = page.getByTestId("conversation-view");
  await view.locator('[data-testid^="question-card-"]').first().waitFor({ state: "visible", timeout: 8_000 });
  await view.getByTestId("composer-lock-banner").waitFor({ state: "visible", timeout: 8_000 });
  return view;
}

async function backToList(page: Page): Promise<void> {
  await page.getByTestId("detail-back-button").filter({ visible: true }).first().click();
  await page.getByTestId("project-list").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
}

/** Returns to the agent list if clicking header buttons navigated into another view (e.g. Devices). */
async function returnToAgentListIfNeeded(page: Page): Promise<void> {
  const waitingAgent = page.getByTestId(`agent-open-${WAITING_AGENT_ID}`).filter({ visible: true }).first();
  if (await waitingAgent.isVisible()) return;
  const backButton = page
    .locator('[data-testid="devices-back-button"], [data-testid="detail-back-button"]')
    .filter({ visible: true })
    .first();
  if (await backButton.isVisible()) await backButton.click();
  await waitingAgent.waitFor({ state: "visible", timeout: 8_000 });
}

/** Clicks, one by one, every shown and enabled button inside `area` except the language switch. */
async function clickEveryButton(area: Locator): Promise<void> {
  const total = await area.locator("button").count();
  for (let index = 0; index < total; index += 1) {
    const button = area.locator("button").nth(index);
    const clickable = (await button.isVisible()) && (await button.isEnabled());
    if (clickable && (await button.getAttribute("data-testid")) !== "locale-toggle") await button.click();
  }
}

/** The header the language switch sits in (the left column's head on wide screens, the top bar on phones). */
function boardHeader(page: Page): Locator {
  return page.getByTestId("locale-toggle").filter({ visible: true }).first().locator("xpath=ancestor::header[1]");
}

const CRITERION_1_CASES = [
  { size: "宽屏 1280×800", viewport: WIDE, locale: "zh-CN" },
  { size: "宽屏 1280×800", viewport: WIDE, locale: "en" },
  { size: "手机 390×844", viewport: PHONE, locale: "zh-CN" },
  { size: "手机 390×844", viewport: PHONE, locale: "en" },
] as const satisfies ReadonlyArray<{ size: string; viewport: Viewport; locale: ShellLocale }>;

it.each(CRITERION_1_CASES)(
  "#432 验收标准 1（没有入口）：$size $locale，有题在等时，顶栏 / 左栏头没有待回答按钮、列表上方没有待答条、对话页锁定提示里没有「去答」按钮",
  async ({ size, viewport, locale }) => {
    await withShellBoard(TERMINALS, async ({ openBoard }) => {
      const page = await openBoard({ viewport, locale });
      await openWaitingConversation(page);
      const findings = await entriesOnPage(page, `${size} ${locale} 等你的 AI 的对话页`);
      await backToList(page);
      findings.push(...(await entriesOnPage(page, `${size} ${locale} AI 列表页`)));
      expect(findings, "页面上还有集中答的入口").toEqual([]);
    });
  },
);

it.each([{ size: "宽屏 1280×800", viewport: WIDE }, { size: "手机 390×844", viewport: PHONE }])(
  "#432 验收标准 2（页面打不开）：$size，有题在等时，点顶栏 / 左栏头的每个按钮、等你的 AI 的对话和锁定提示里的每个按钮，集中答页一次都不出现",
  async ({ viewport }) => {
    await withShellBoard(TERMINALS, async ({ openBoard }) => {
      const page = await openBoard({ viewport, locale: "zh-CN" });
      await watchForInboxPage(page);
      await clickEveryButton(boardHeader(page));
      expect(await inboxPageWasShown(page), "在 AI 列表页点顶栏 / 左栏头的按钮后，集中答页（question-inbox-view）出现过").toBe(false);
      await returnToAgentListIfNeeded(page);
      await openWaitingConversation(page);
      await clickEveryButton(page.getByTestId("composer-lock-banner"));
      expect(await inboxPageWasShown(page), "在等你的 AI 的对话里点锁定提示的按钮后，集中答页出现过").toBe(false);
      await clickEveryButton(boardHeader(page));
      expect(await inboxPageWasShown(page), "在对话页点顶栏 / 左栏头的按钮后，集中答页出现过").toBe(false);
      expect(await page.getByTestId("question-inbox-view").count(), "页面上有集中答页").toBe(0);
    });
  },
);
