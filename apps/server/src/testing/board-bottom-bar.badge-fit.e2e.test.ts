// 真浏览器测试（#1843 返工）：320 宽英文和中文下，手机页面底栏与抽屉底栏在「无角标」「3」
// 「At least / 至少 + 最大位数」「Unavailable / 查不到」四种情况下的整排排布与角标防遮挡检查；
// 有没有件数，四个按钮的位置和宽度、四个图标和左上角三条杠的位置都不变（长件数抬高时图标只竖着挪）。
// 件数格式无 99+ 截断（apps/board/src/work-groups/work-overview-text.ts），
// 仓库内显式列表上限为 ISSUES_LIST_MAX_ITEMS（1000，4 位），因此按 4 位最大数 9999 测最宽情况。
import { ISSUES_LIST_MAX_ITEMS } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { BARS, drawerBar, pageBar, settleMotion, startBottomBarBoard, type BottomBarBoard } from "./board-bottom-bar-test-fixture.ts";
import { openFromList } from "./board-bottom-bar-tour-test-fixture.ts";

const PHONE_HEIGHT = 844;
const NARROW_WIDTH = 320;
const DRAWER_NORMAL_WIDTHS = [375, 390] as const;
const MIN_TAP_PX = 44;
const EXPECTED_BAR_HEIGHT_PX = 53;
const BAR_BUTTON_IDS = [
  "conversations-open-button",
  "overview-open-button",
  "issues-open-button",
  "more-open-button",
] as const;
const MAX_DIGITS = String(ISSUES_LIST_MAX_ITEMS).length;
const WIDEST_COUNT = 10 ** MAX_DIGITS - 1;

const BoxSchema = z.object({
  left: z.number(),
  top: z.number(),
  right: z.number(),
  bottom: z.number(),
  width: z.number(),
  height: z.number(),
});

const MeasuredButtonSchema = z.object({
  id: z.string(),
  text: z.string(),
  box: BoxSchema,
  icon: BoxSchema,
  label: BoxSchema,
  labelLines: z.number(),
  clipped: z.boolean(),
});

const MeasuredBadgeSchema = z.object({
  text: z.string(),
  box: BoxSchema,
  lines: z.number(),
  clipped: z.boolean(),
  outsideBar: z.boolean(),
  overlapsOwnIcon: z.boolean(),
  overlapsOwnLabel: z.boolean(),
  overlapsNeighbours: z.array(z.string()),
});

const MeasuredBarSchema = z.object({
  box: BoxSchema,
  viewportWidth: z.number(),
  pageOverflow: z.number(),
  buttons: z.array(MeasuredButtonSchema),
  badge: MeasuredBadgeSchema.nullable(),
});

type MeasuredBar = z.infer<typeof MeasuredBarSchema>;

const WAITING_ITEMS = Array.from(Array.from({ length: WIDEST_COUNT }).keys(), (index) => ({
  id: `report/${String(index)}`,
  kind: "answer",
  unrecorded: false,
  question: "q",
  issue: null,
  agentName: null,
  since: null,
  target: null,
}));

const OK_EMPTY = { status: "ok", items: [], gaps: [], unrecordedCount: 0 };

type BadgeCase = {
  readonly id: "none" | "short" | "max_at_least" | "unavailable";
  readonly name: string;
  readonly expectedText: (locale: Locale) => string | null;
  readonly intercept: (page: Page) => Promise<void>;
};

const BADGE_CASES: readonly BadgeCase[] = [
  {
    id: "none",
    name: "无角标",
    expectedText: () => null,
    intercept: async (page) => {
      // 保持请求挂起（loading 态），此时入口不显示角标。
      await page.route("**/api/work-overview", () => new Promise(() => undefined));
    },
  },
  {
    id: "short",
    name: "3",
    expectedText: (locale) => t(locale, "work_overview.count", { count: 3 }),
    intercept: async (page) => {
      const body = JSON.stringify({
        generatedAt: "2026-12-07T10:00:00.000Z",
        waiting: { status: "ok", items: WAITING_ITEMS.slice(0, 3), gaps: [], unrecordedCount: 0, beforeUpdate: [] },
        inProgress: OK_EMPTY,
        queued: OK_EMPTY,
        justMerged: OK_EMPTY,
      });
      await page.route("**/api/work-overview", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body }));
    },
  },
  {
    id: "max_at_least",
    name: `At least / 至少 ${String(WIDEST_COUNT)}`,
    expectedText: (locale) => t(locale, "work_overview.at_least", { value: WIDEST_COUNT }),
    intercept: async (page) => {
      const body = JSON.stringify({
        generatedAt: "2026-12-07T10:00:00.000Z",
        waiting: {
          status: "ok",
          items: WAITING_ITEMS,
          gaps: [{ source: "inbox", projectId: null, githubReason: null }],
          unrecordedCount: 0,
          beforeUpdate: [],
        },
        inProgress: OK_EMPTY,
        queued: OK_EMPTY,
        justMerged: OK_EMPTY,
      });
      await page.route("**/api/work-overview", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body }));
    },
  },
  {
    id: "unavailable",
    name: "Unavailable / 查不到",
    expectedText: (locale) => t(locale, "quota.account_unavailable"),
    intercept: async (page) => {
      await page.route("**/api/work-overview", (route) =>
        route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "INTERNAL_ERROR" }) }));
    },
  },
];

let board: Awaited<ReturnType<typeof startBottomBarBoard>> | null = null;
beforeAll(async () => { board = await startBottomBarBoard(); });
afterAll(async () => { await board?.close(); });

function sharedBoard(): BottomBarBoard {
  if (board === null) throw new Error("the board did not start");
  return board;
}

async function measureBarWithBadge(page: Page, spot: keyof typeof BARS, expectBadge: boolean): Promise<MeasuredBar> {
  const bar = page.locator(BARS[spot]).filter({ visible: true });
  await bar.waitFor({ state: "visible" });
  if (expectBadge) {
    await bar.locator('[data-testid="overview-waiting-badge"]').filter({ visible: true }).waitFor({ state: "visible" });
  }
  await settleMotion(page);
  return MeasuredBarSchema.parse(await page.evaluate(`((selector) => {
    const boxOf = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    const intersects = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)) > 0.5;
    const textRects = (el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const rects = [];
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if (node.data.trim() === "") continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        rects.push(...[...range.getClientRects()].filter((r) => r.width > 0));
      }
      return rects;
    };
    const isCut = (el, rects, own) =>
      [...el.querySelectorAll("*")].some((node) => getComputedStyle(node).overflowX !== "visible" && node.scrollWidth > node.clientWidth + 1)
      || rects.some((r) => r.left < own.left - 0.5 || r.right > own.right + 0.5);

    const nav = [...document.querySelectorAll(selector)].find((el) => el.checkVisibility());
    const navRect = nav.getBoundingClientRect();
    const buttons = [...nav.querySelectorAll("button")].map((el) => {
      const own = el.getBoundingClientRect();
      const icon = el.querySelector("svg");
      if (icon === null) throw new Error("missing icon on " + el.dataset.testid);
      const labelSpan = [...el.querySelectorAll("span")].find((s) => s.dataset.testid === undefined && s.checkVisibility() && s.textContent.trim() !== "");
      if (labelSpan === undefined) throw new Error("missing label span on " + el.dataset.testid);
      const rects = textRects(labelSpan);
      return {
        id: el.dataset.testid,
        text: labelSpan.textContent.trim(),
        box: boxOf(own),
        icon: boxOf(icon.getBoundingClientRect()),
        label: boxOf(labelSpan.getBoundingClientRect()),
        labelLines: new Set(rects.map((r) => Math.round(r.top))).size,
        clipped: isCut(labelSpan, rects, own),
      };
    });

    const badgeEl = nav.querySelector('[data-testid="overview-waiting-badge"]');
    let badge = null;
    if (badgeEl !== null && badgeEl.checkVisibility()) {
      const b = badgeEl.getBoundingClientRect();
      const rects = textRects(badgeEl);
      const owner = badgeEl.closest("button");
      const ownIcon = owner.querySelector("svg").getBoundingClientRect();
      const ownLabel = [...owner.querySelectorAll("span")].find((s) => s !== badgeEl && s.checkVisibility() && s.textContent.trim() !== "").getBoundingClientRect();
      const overlapsNeighbours = [...nav.querySelectorAll("button")]
        .filter((other) => other !== owner)
        .filter((other) => intersects(b, other.querySelector("svg").getBoundingClientRect()) || intersects(b, other.querySelector("span").getBoundingClientRect()))
        .map((other) => other.dataset.testid);
      badge = {
        text: badgeEl.textContent.trim(),
        box: boxOf(b),
        lines: new Set(rects.map((r) => Math.round(r.top))).size,
        clipped: isCut(badgeEl, rects, navRect),
        outsideBar: b.left < navRect.left - 0.5 || b.right > navRect.right + 0.5 || b.top < navRect.top - 0.5 || b.bottom > navRect.bottom + 0.5,
        overlapsOwnIcon: intersects(b, ownIcon),
        overlapsOwnLabel: intersects(b, ownLabel),
        overlapsNeighbours,
      };
    }

    return {
      box: boxOf(navRect),
      viewportWidth: innerWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      buttons,
      badge,
    };
  })(${JSON.stringify(BARS[spot])})`));
}

function expectWholeRowFits(measured: MeasuredBar, expectedBadgeText: string | null, where: string): void {
  expect.soft(measured.buttons.map((b) => b.id), `${where}：四个按钮顺序`).toEqual([...BAR_BUTTON_IDS]);
  expect.soft(measured.pageOverflow, `${where}：页面无横向溢出`).toBeLessThanOrEqual(0);
  const tops = measured.buttons.map((b) => b.box.top);
  expect.soft(Math.max(...tops) - Math.min(...tops), `${where}：四个按钮同一行`).toBeLessThanOrEqual(1);

  measured.buttons.forEach((button, index) => {
    expect.soft(Math.min(button.box.width, button.box.height), `${where}「${button.text}」热区 ≥ 44`).toBeGreaterThanOrEqual(MIN_TAP_PX - 0.01);
    expect.soft([button.labelLines, button.clipped], `${where}「${button.text}」字单行且不被切`).toEqual([1, false]);
    const prevRight = measured.buttons[index - 1]?.box.right ?? Math.max(0, measured.box.left);
    expect.soft(button.box.left, `${where}「${button.text}」不与左侧按钮重叠`).toBeGreaterThanOrEqual(prevRight - 0.5);
    expect.soft(button.box.right, `${where}「${button.text}」不超出底栏和视口`).toBeLessThanOrEqual(Math.min(measured.box.right, measured.viewportWidth) + 0.5);
  });

  if (expectedBadgeText === null) {
    expect.soft(measured.badge, `${where}：不应显示角标`).toBeNull();
    return;
  }
  expect.soft(measured.badge?.text, `${where}：角标文案一致`).toBe(expectedBadgeText);
  expect.soft(measured.badge?.lines, `${where}：角标不换行`).toBe(1);
  expect.soft(measured.badge?.clipped, `${where}：角标字不被切`).toBe(false);
  expect.soft(measured.badge?.outsideBar, `${where}：角标在底栏范围内`).toBe(false);
  expect.soft(measured.badge?.overlapsOwnIcon, `${where}：角标不盖图标`).toBe(false);
  expect.soft(measured.badge?.overlapsOwnLabel, `${where}：角标不盖字`).toBe(false);
  expect.soft(measured.badge?.overlapsNeighbours, `${where}：角标不压相邻按钮`).toEqual([]);
}

/** 跟没有件数时比：四个按钮左右不动、一样宽，图标左右不动；不抬高时上下也不动。 */
function expectSameSpots(measured: MeasuredBar, baseline: MeasuredBar, lifted: boolean, where: string): void {
  const spots = (bar: MeasuredBar) => bar.buttons.map((b) => [b.box.left, b.box.width, b.icon.left, ...(lifted ? [] : [b.icon.top - bar.box.top])]);
  expect.soft(spots(measured), `${where}：按钮和图标的位置跟没有件数时一样`).toEqual(spots(baseline));
}

async function readTriggerIcon(page: Page): Promise<z.infer<typeof BoxSchema>> {
  await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).waitFor({ state: "visible" });
  await settleMotion(page);
  return BoxSchema.parse(await page.evaluate(`(() => {
    const trigger = [...document.querySelectorAll('[data-testid="mobile-drawer-trigger"]')].find((el) => el.checkVisibility());
    const r = trigger.querySelector("svg").getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  })()`));
}

it.each(["en", "zh-CN"] as const)(
  "320 宽（%s）：无角标、3、最大位数 At least、Unavailable 时，整排不重叠不切字、底栏高 53px、图标和三条杠不挪",
  async (locale) => {
    const page = await sharedBoard().openPhone(locale);
    const baselines = new Map<string, MeasuredBar>();
    const triggers: z.infer<typeof BoxSchema>[] = [];
    const compare = (key: string, measured: MeasuredBar, lifted: boolean): void => {
      const baseline = baselines.get(key) ?? measured;
      baselines.set(key, baseline);
      expectSameSpots(measured, baseline, lifted, `${locale} ${key}`);
    };
    try {
      for (const badgeCase of BADGE_CASES) {
        await page.unroute("**/api/work-overview");
        await badgeCase.intercept(page);
        await page.setViewportSize({ width: NARROW_WIDTH, height: PHONE_HEIGHT });
        await page.reload();
        await pageBar(page).waitFor({ state: "visible" });
        const expectedText = badgeCase.expectedText(locale);
        const lifted = badgeCase.id === "max_at_least" || badgeCase.id === "unavailable";

        const pageMeasured = await measureBarWithBadge(page, "page", expectedText !== null);
        expectWholeRowFits(pageMeasured, expectedText, `${locale} 320 底栏（${badgeCase.name}）`);
        expect.soft(pageMeasured.box.height, `${locale} 320 底栏高 53px（${badgeCase.name}）`).toBe(EXPECTED_BAR_HEIGHT_PX);

        compare("320 底栏", pageMeasured, lifted);

        await openFromList(page, "agent");
        triggers.push(await readTriggerIcon(page));
        await page.getByTestId("mobile-drawer-trigger").tap();
        await drawerBar(page).waitFor({ state: "visible" });
        const drawer320 = await measureBarWithBadge(page, "drawer", expectedText !== null);
        expectWholeRowFits(drawer320, expectedText, `${locale} 320 抽屉（${badgeCase.name}）`);
        expect.soft(drawer320.box.height, `${locale} 320 抽屉高 53px（${badgeCase.name}）`).toBe(EXPECTED_BAR_HEIGHT_PX);
        compare("320 抽屉", drawer320, lifted);

        for (const width of DRAWER_NORMAL_WIDTHS) {
          await page.setViewportSize({ width, height: PHONE_HEIGHT });
          const drawerNormal = await measureBarWithBadge(page, "drawer", expectedText !== null);
          expectWholeRowFits(drawerNormal, expectedText, `${locale} ${String(width)} 抽屉（${badgeCase.name}）`);
          expect.soft(drawerNormal.box.height, `${locale} ${String(width)} 抽屉高 53px（${badgeCase.name}）`).toBe(EXPECTED_BAR_HEIGHT_PX);
          compare(`${String(width)} 抽屉`, drawerNormal, lifted);
        }

        await page.setViewportSize({ width: NARROW_WIDTH, height: PHONE_HEIGHT });
        await drawerBar(page).getByTestId("conversations-open-button").tap();
        await pageBar(page).waitFor({ state: "visible" });
      }
      expect.soft(triggers, `${locale} 三条杠：有没有件数都在原地`).toEqual(BADGE_CASES.map(() => triggers[0]));
    } finally {
      await page.unroute("**/api/work-overview");
      await page.context().close();
    }
  },
);
