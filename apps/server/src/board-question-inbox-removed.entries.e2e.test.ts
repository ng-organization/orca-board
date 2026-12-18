import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { withShellBoard, type ShellLocale, type ShellTerminal, type Viewport } from "./board-shell-test-fixture.ts";

// #432 验收标准 1（没有入口）、2（页面打不开），适配 #641 U4 新外壳（列表顶头 + 列表底入口 + 手机抽屉）。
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
const ENTRY_WORDING: readonly RegExp[] = [
  /集中答/u, /当前有 \d+ 个问题等你处理/u,
  /Open pending questions/u, /Answer in queue/u, /\d+ questions? waiting for your answer/u, /Pending Questions/u,
];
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

function waitingAgentEntry(page: Page): Locator {
  return page
    .locator(`[data-testid="agent-open-${WAITING_AGENT_ID}"], aside.board-sidebar [data-terminal-id="${WAITING_AGENT_ID}"]`)
    .filter({ visible: true })
    .first();
}

async function visibleDialogCount(page: Page): Promise<number> {
  return page.locator('[role="dialog"]').filter({ visible: true }).count();
}

async function waitDrawerClosed(page: Page): Promise<void> {
  await expect.poll(async () => visibleDialogCount(page), { timeout: 5_000 }).toBe(0);
}

async function openWaitingConversation(page: Page): Promise<Locator> {
  await expandCollapsedProjects(page);
  const wasInDrawer = (await visibleDialogCount(page)) > 0;
  await waitingAgentEntry(page).click();
  if (wasInDrawer) await waitDrawerClosed(page);
  const view = page.getByTestId("conversation-view");
  await view.locator('[data-testid^="question-card-"]').first().waitFor({ state: "visible", timeout: 8_000 });
  await view.getByTestId("composer-lock-banner").waitFor({ state: "visible", timeout: 8_000 });
  return view;
}

async function ensureListShown(page: Page): Promise<void> {
  const closing = page.locator('[role="dialog"][data-closed], [role="dialog"][data-ending-style]');
  if ((await closing.count()) > 0) await waitDrawerClosed(page);
  if ((await visibleDialogCount(page)) === 0) {
    const subpageBack = page.getByTestId("conversation-subpage-back");
    for (let step = 0; step < 2 && (await subpageBack.isVisible()); step += 1) {
      await subpageBack.click();
    }
    if ((await subpageBack.count()) > 0) {
      await subpageBack.waitFor({ state: "hidden", timeout: 5_000 });
    }
    const trigger = page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first();
    if (await trigger.isVisible()) {
      await trigger.click();
      await page.locator('[role="dialog"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
    }
  }
  await expandCollapsedProjects(page);
}

async function returnToAgentListIfNeeded(page: Page): Promise<void> {
  if ((await visibleDialogCount(page)) > 0) {
    await page.keyboard.press("Escape");
    await waitDrawerClosed(page);
  }
  if (await page.getByTestId("devices-view").isVisible()) {
    await ensureListShown(page);
    const devicesBtn = page.getByTestId("devices-open-button").filter({ visible: true }).first();
    if (await devicesBtn.isVisible()) {
      const wasInDrawer = (await visibleDialogCount(page)) > 0;
      await devicesBtn.click();
      if (wasInDrawer) await waitDrawerClosed(page);
    }
  }
  if (!(await waitingAgentEntry(page).isVisible())) {
    await ensureListShown(page);
  }
  await waitingAgentEntry(page).waitFor({ state: "visible", timeout: 8_000 });
}

async function clickEveryButton(area: Locator): Promise<void> {
  const total = await area.locator("button").count();
  for (let index = 0; index < total; index += 1) {
    const button = area.locator("button").nth(index);
    const clickable = (await button.isVisible()) && (await button.isEnabled());
    if (clickable && (await button.getAttribute("data-testid")) !== "locale-toggle") await button.click();
  }
}

async function clickBottomEntryAt(page: Page, index: number): Promise<void> {
  await ensureListShown(page);
  const button = page.getByTestId("sidebar-bottom-entries").filter({ visible: true }).first().locator("button").nth(index);
  if ((await button.getAttribute("data-testid")) === "locale-toggle") return;
  const wasInDrawer = (await visibleDialogCount(page)) > 0;
  if ((await button.isVisible()) && (await button.isEnabled())) {
    await button.click();
    if (wasInDrawer) await waitDrawerClosed(page);
  }
}

async function clickBottomEntries(page: Page): Promise<void> {
  await ensureListShown(page);
  const bottom = page.getByTestId("sidebar-bottom-entries").filter({ visible: true }).first();
  if (!(await bottom.isVisible())) return;
  const total = await bottom.locator("button").count();
  for (let index = 0; index < total; index += 1) {
    await clickBottomEntryAt(page, index);
  }
}

async function clickShellHeaderAndBottomEntries(page: Page): Promise<void> {
  await ensureListShown(page);
  const header = page.getByTestId("sidebar-header").filter({ visible: true }).first();
  if (await header.isVisible()) await clickEveryButton(header);
  await clickBottomEntries(page);
}

const CRITERION_1_CASES = [
  { size: "宽屏 1280×800", viewport: WIDE, locale: "zh-CN" },
  { size: "宽屏 1280×800", viewport: WIDE, locale: "en" },
  { size: "手机 390×844", viewport: PHONE, locale: "zh-CN" },
  { size: "手机 390×844", viewport: PHONE, locale: "en" },
] as const satisfies ReadonlyArray<{ size: string; viewport: Viewport; locale: ShellLocale }>;

it.each(CRITERION_1_CASES)(
  "#432 验收标准 1（没有入口）：$size $locale，有题在等时，列表头尾没有待回答按钮、列表上方没有待答条、对话页锁定提示里没有「去答」按钮",
  async ({ size, viewport, locale }) => {
    await withShellBoard(TERMINALS, async ({ openBoard }) => {
      const page = await openBoard({ viewport, locale });
      await openWaitingConversation(page);
      const findings = await entriesOnPage(page, `${size} ${locale} 等你的 AI 的对话页`);
      await ensureListShown(page);
      findings.push(...(await entriesOnPage(page, `${size} ${locale} AI 列表页`)));
      expect(findings, "页面上还有集中答的入口").toEqual([]);
    });
  },
);

it.each([{ size: "宽屏 1280×800", viewport: WIDE }, { size: "手机 390×844", viewport: PHONE }])(
  "#432 验收标准 2（页面打不开）：$size，有题在等时，点列表头尾的每个按钮、等你的 AI 的对话和锁定提示里的每个按钮，集中答页一次都不出现",
  async ({ viewport }) => {
    await withShellBoard(TERMINALS, async ({ openBoard }) => {
      const page = await openBoard({ viewport, locale: "zh-CN" });
      await watchForInboxPage(page);
      await clickShellHeaderAndBottomEntries(page);
      expect(await inboxPageWasShown(page), "在 AI 列表页点外壳入口按钮后，集中答页（question-inbox-view）出现过").toBe(false);
      await returnToAgentListIfNeeded(page);
      await openWaitingConversation(page);
      await clickEveryButton(page.getByTestId("composer-lock-banner"));
      expect(await inboxPageWasShown(page), "在等你的 AI 的对话里点锁定提示的按钮后，集中答页出现过").toBe(false);
      await clickShellHeaderAndBottomEntries(page);
      expect(await inboxPageWasShown(page), "在对话页点外壳入口按钮后，集中答页出现过").toBe(false);
      expect(await page.getByTestId("question-inbox-view").count(), "页面上有集中答页").toBe(0);
    });
  },
);
