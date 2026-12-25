import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { setSidebarWidth } from "../board-status-dots-measure-test-fixture.ts";
import { terminalId, withDotBoard, type BoardLocale, type DotTerminal } from "../board-status-dots-test-fixture.ts";

const LONG_NAME_SUFFIX = "-extremely-long-reviewer-terminal-name-for-narrow-slot-truncation";

const TERMINALS: readonly DotTerminal[] = [
  { address: "t1", name: "opener-lead", status: "idle" },
  {
    address: "t2",
    name: `marked${LONG_NAME_SUFFIX}`,
    status: "working",
    parent: "t1",
    labels: {
      "orca.role": "reviewer",
      group: "wg-alpha",
      "orca.vendor.same_review": "true",
    },
  },
  {
    address: "t3",
    name: `unmarked${LONG_NAME_SUFFIX}`,
    status: "working",
    parent: "t1",
    labels: {
      "orca.role": "reviewer",
      group: "wg-alpha",
    },
  },
];

const TAG_TEXT_PATTERN: Readonly<Record<BoardLocale, string>> = {
  "zh-CN": "^同家审查$",
  en: "^same[- ]vendor review$",
};

const RowTagLayoutSchema = z.object({
  slotWidth: z.number(),
  nameClientWidth: z.number(),
  nameScrollWidth: z.number(),
  sameVendorCount: z.number(),
  sameVendorWidth: z.number(),
  sameVendorHeight: z.number(),
  sameVendorDisplay: z.string(),
  sameVendorBorderStyle: z.string(),
  sameVendorBg: z.string(),
  sameVendorColor: z.string(),
  sameVendorBorderColor: z.string(),
  sameVendorHasGroupLookClass: z.boolean(),
  sameVendorTitle: z.string(),
  sameVendorAriaLabel: z.string(),
  groupTagWidth: z.number(),
  roleTagWidth: z.number(),
  rowAriaLabel: z.string(),
  rowOverflowX: z.number(),
});
type RowTagLayout = z.infer<typeof RowTagLayoutSchema>;

const GroupLookSampleSchema = z.object({
  bg: z.string(),
  color: z.string(),
  borderColor: z.string(),
  borderStyle: z.string(),
});

const READ_GROUP_TAG_SAMPLE = `(() => {
  const probe = document.createElement("span");
  probe.className = "terminal-label-tag terminal-label-tag--group";
  probe.style.position = "fixed";
  probe.style.left = "-9999px";
  probe.style.display = "inline-block";
  probe.textContent = "sample";
  document.body.appendChild(probe);
  const cs = getComputedStyle(probe);
  const sample = {
    bg: cs.backgroundColor,
    color: cs.color,
    borderColor: cs.borderTopColor,
    borderStyle: cs.borderTopStyle,
  };
  probe.remove();
  return sample;
})()`;

const READ_ROW_TAG_LAYOUT = `((args) => {
  const rows = [...document.querySelectorAll('[role="treeitem"][data-terminal-id]')].filter(
    (el) => el.getAttribute("data-terminal-id") === args.id && el.checkVisibility(),
  );
  const row = rows[0];
  if (row === undefined) throw new Error("Visible row not found: " + args.id);
  const tagRe = new RegExp(args.tagPattern, "iu");
  const leafMatches = [...row.querySelectorAll("*")].filter(
    (el) => el.children.length === 0 && tagRe.test((el.textContent ?? "").trim()),
  );
  const tag = leafMatches[0] ?? null;
  const tagCs = tag === null ? null : getComputedStyle(tag);
  const tagRect = tag === null ? { width: 0, height: 0 } : tag.getBoundingClientRect();

  const groupEl = row.querySelector('[data-label-key="group"]');
  const roleEl = row.querySelector('[data-label-key="role"]');
  const slotEl = row.querySelector(".agent-name-content, .plain-terminal-content");
  const nameEl =
    row.querySelector(".agent-name-main") ??
    [...row.querySelectorAll("span")].find((el) => (el.textContent ?? "").includes(args.namePrefix)) ??
    null;
  if (nameEl === null) throw new Error("Name element not found: " + args.id);

  const rowRect = row.getBoundingClientRect();
  return {
    slotWidth: slotEl === null ? rowRect.width : slotEl.getBoundingClientRect().width,
    nameClientWidth: nameEl.clientWidth,
    nameScrollWidth: nameEl.scrollWidth,
    sameVendorCount: leafMatches.length,
    sameVendorWidth: tagRect.width,
    sameVendorHeight: tagRect.height,
    sameVendorDisplay: tagCs === null ? "none" : tagCs.display,
    sameVendorBorderStyle: tagCs === null ? "" : tagCs.borderTopStyle,
    sameVendorBg: tagCs === null ? "" : tagCs.backgroundColor,
    sameVendorColor: tagCs === null ? "" : tagCs.color,
    sameVendorBorderColor: tagCs === null ? "" : tagCs.borderTopColor,
    sameVendorHasGroupLookClass:
      tag !== null &&
      tag.classList.contains("terminal-label-tag") &&
      tag.classList.contains("terminal-label-tag--group"),
    sameVendorTitle: tag === null ? "" : (tag.getAttribute("title") ?? ""),
    sameVendorAriaLabel: tag === null ? "" : (tag.getAttribute("aria-label") ?? ""),
    groupTagWidth: groupEl === null ? 0 : groupEl.getBoundingClientRect().width,
    roleTagWidth: roleEl === null ? 0 : roleEl.getBoundingClientRect().width,
    rowAriaLabel: row.getAttribute("aria-label") ?? "",
    rowOverflowX: Math.max(0, rowRect.right - window.innerWidth),
  };
})`;

const ROW_WAIT_TIMEOUT_MS = 5_000;

async function waitForVisibleRow(page: Page, address: string, scopeSelector: string): Promise<void> {
  const rowSelector = `[role="treeitem"][data-terminal-id="${terminalId(address)}"]`;
  await page.locator(scopeSelector).first().locator(rowSelector).filter({ visible: true }).first().waitFor({
    state: "visible",
    timeout: ROW_WAIT_TIMEOUT_MS,
  });
}

async function measureRowTagLayout(
  page: Page,
  address: string,
  namePrefix: string,
  locale: BoardLocale,
): Promise<RowTagLayout> {
  const raw: unknown = await page.evaluate(
    `${READ_ROW_TAG_LAYOUT}(${JSON.stringify({
      id: terminalId(address),
      namePrefix,
      tagPattern: TAG_TEXT_PATTERN[locale],
    })})`,
  );
  return RowTagLayoutSchema.parse(raw);
}

describe("不变量：无论宽栏、窄名字槽（<= 79px）还是手机宽度（< 768px），带标记行始终看得见同家审查实线小标且名字先截断，未带标记行与组名标始终不露", () => {
  it("中英文桌面宽栏、76px 窄名字槽与 390px 手机宽度下逐项满足外观、截断优先级与无障碍说明", async () => {
    const checkedLocales: BoardLocale[] = [];
    await withDotBoard(TERMINALS, { locales: ["zh-CN", "en"], openByName: "opener-lead" }, async ({ page }, locale) => {
      await setSidebarWidth(page, 320);
      await waitForVisibleRow(page, "t2", "aside.board-sidebar");
      await waitForVisibleRow(page, "t3", "aside.board-sidebar");
      const groupSample = GroupLookSampleSchema.parse(await page.evaluate(READ_GROUP_TAG_SAMPLE));
      const wideMarked = await measureRowTagLayout(page, "t2", "marked", locale);
      const wideUnmarked = await measureRowTagLayout(page, "t3", "unmarked", locale);

      expect(wideMarked.sameVendorCount, `${locale} wide marked count`).toBe(1);
      expect(wideMarked.sameVendorWidth, `${locale} wide marked visible`).toBeGreaterThan(0);
      expect(wideMarked.sameVendorHeight, `${locale} wide marked height`).toBeGreaterThan(0);
      expect(wideMarked.sameVendorHasGroupLookClass, `${locale} wide group tag classes`).toBe(true);
      expect(wideMarked.sameVendorBorderStyle, `${locale} solid border, no dashed border`).toBe("solid");
      expect(wideMarked.sameVendorBg, `${locale} matches group tag background`).toBe(groupSample.bg);
      expect(wideMarked.sameVendorColor, `${locale} matches group tag color`).toBe(groupSample.color);
      expect(wideMarked.sameVendorBorderColor, `${locale} matches group tag border`).toBe(groupSample.borderColor);
      expect(wideMarked.sameVendorTitle.length, `${locale} hover title present`).toBeGreaterThan(0);
      expect(wideMarked.sameVendorAriaLabel.length, `${locale} aria-label present`).toBeGreaterThan(0);
      expect(wideMarked.rowAriaLabel.length, `${locale} row screen-reader label present`).toBeGreaterThan(0);
      expect(wideMarked.groupTagWidth, `${locale} wide group tag hidden in sidebar`).toBe(0);
      expect(wideUnmarked.sameVendorCount, `${locale} wide unmarked has no same-vendor tag`).toBe(0);

      const narrowSidebarWidth = Math.floor(320 - (wideMarked.slotWidth - 76));
      await setSidebarWidth(page, narrowSidebarWidth);
      await waitForVisibleRow(page, "t2", "aside.board-sidebar");
      await waitForVisibleRow(page, "t3", "aside.board-sidebar");
      const narrowMarked = await measureRowTagLayout(page, "t2", "marked", locale);
      const narrowUnmarked = await measureRowTagLayout(page, "t3", "unmarked", locale);

      expect(narrowMarked.slotWidth, `${locale} narrow slot <= 79px`).toBeLessThanOrEqual(79);
      expect(narrowMarked.sameVendorDisplay, `${locale} narrow slot keeps same-vendor tag displayed`).not.toBe("none");
      expect(narrowMarked.sameVendorWidth, `${locale} narrow slot keeps same-vendor tag visible`).toBeGreaterThan(0);
      expect(
        narrowMarked.nameScrollWidth,
        `${locale} narrow slot truncates long name first`,
      ).toBeGreaterThan(narrowMarked.nameClientWidth);
      expect(narrowMarked.groupTagWidth, `${locale} narrow slot keeps group tag hidden`).toBe(0);
      expect(narrowMarked.roleTagWidth, `${locale} narrow slot hides regular role tag as before`).toBe(0);
      expect(narrowUnmarked.sameVendorCount, `${locale} narrow unmarked still has no tag`).toBe(0);

      await page.setViewportSize({ width: 390, height: 844 });
      const drawerToggle = page.locator('header button, [data-testid*="drawer"], [aria-haspopup="dialog"]').first();
      await drawerToggle.click();
      await page.locator('[role="dialog"]').first().waitFor({ state: "visible", timeout: 5_000 });
      await waitForVisibleRow(page, "t2", '[role="dialog"]');
      await waitForVisibleRow(page, "t3", '[role="dialog"]');

      const phoneMarked = await measureRowTagLayout(page, "t2", "marked", locale);
      const phoneUnmarked = await measureRowTagLayout(page, "t3", "unmarked", locale);

      expect(phoneMarked.sameVendorDisplay, `${locale} phone keeps same-vendor tag displayed`).not.toBe("none");
      expect(phoneMarked.sameVendorWidth, `${locale} phone keeps same-vendor tag visible`).toBeGreaterThan(0);
      expect(
        phoneMarked.nameScrollWidth,
        `${locale} phone truncates long name before hiding same-vendor tag`,
      ).toBeGreaterThan(phoneMarked.nameClientWidth);
      expect(phoneMarked.groupTagWidth, `${locale} phone keeps group tag hidden`).toBe(0);
      expect(phoneMarked.rowOverflowX, `${locale} phone row does not overflow viewport`).toBeLessThanOrEqual(1);
      expect(phoneUnmarked.sameVendorCount, `${locale} phone unmarked has no tag`).toBe(0);

      checkedLocales.push(locale);
    });
    expect(checkedLocales).toEqual(["zh-CN", "en"]);
  });
});
