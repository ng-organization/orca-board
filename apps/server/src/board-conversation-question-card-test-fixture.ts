import type { Locator, Page } from "playwright-core";
import { z } from "zod";

// #432: how question cards and question notices look on an AI's conversation page, measured in the real
// browser the way a person meets them. Things are found only by data-testid (scoped to the conversation
// page); a card's head and an option area are derived from geometry and DOM nesting, not from class names.

// In-page helpers shared by every measurement below.
// - `find(id, root)`: the element with that data-testid inside root (the conversation page by default).
// - `seen(el)`: drawn and at least 2x2 px (no display:none / visibility:hidden / opacity 0 / clipping on the way up).
// - `words(root)`: the text a person sees inside root in reading order, ::before / ::after content included,
//   each piece with its color and whether it sits in a button.
const IN_PAGE = String.raw`
  const page = document.querySelector('[data-testid="conversation-view"]');
  if (page === null) throw new Error("the conversation page is not on screen");
  const find = (id, root) => {
    const hit = (root ?? page).querySelector('[data-testid="' + id + '"]');
    if (hit === null) throw new Error("no element with data-testid " + id + " on the conversation page");
    return hit;
  };
  const seen = (el) => {
    for (let up = el; up !== null; up = up.parentElement) {
      const st = getComputedStyle(up);
      const clipped = st.clipPath !== "none" || (st.clip !== "" && st.clip !== "auto");
      if (st.display === "none" || st.opacity === "0" || clipped) return false;
    }
    const rect = el.getBoundingClientRect();
    return getComputedStyle(el).visibility === "visible" && rect.width >= 2 && rect.height >= 2;
  };
  const isButton = (el) => ["BUTTON", "A"].includes(el.tagName) || el.getAttribute("role") === "button";
  const num = (value) => Number.parseFloat(value) || 0;
  const unpainted = (st) => st.backgroundColor === "transparent" || /,\s*0\)$/.test(st.backgroundColor);
  const words = (root) => {
    const out = [];
    const generated = (el, where, inButton) => {
      const content = getComputedStyle(el, where).content;
      if (content.length > 2 && content.startsWith('"')) out.push({ text: content.slice(1, -1), color: getComputedStyle(el, where).color, inButton });
    };
    const visit = (el, inButton) => {
      if (!seen(el)) return;
      const buttonHere = inButton || (el !== root && isButton(el));
      generated(el, "::before", buttonHere);
      for (const node of el.childNodes) {
        if (node.nodeType === Node.ELEMENT_NODE) visit(node, buttonHere);
        else if (node.nodeType === Node.TEXT_NODE && node.data.trim() !== "") out.push({ text: node.data, color: getComputedStyle(el).color, inButton: buttonHere });
      }
      generated(el, "::after", buttonHere);
    };
    visit(root, false);
    return out;
  };
`;

async function runInPage(page: Page, body: string): Promise<unknown> {
  return page.evaluate(`(() => {${IN_PAGE}\n${body}\n})()`);
}

const LoginLockBannerSchema = z.object({
  htmlOverflowPx: z.number(),
  questionCardCount: z.number(),
  composerTextareaCount: z.number(),
  bannerScrollWidth: z.number(),
  bannerClientWidth: z.number(),
  innerContentWidth: z.number(),
  noticeText: z.string(),
  noticeBottom: z.number(),
  noticeFontSize: z.number(),
  reasonText: z.string(),
  reasonTop: z.number(),
  reasonBottom: z.number(),
  reasonFontSize: z.number(),
  reasonFontFamily: z.string(),
  buttonText: z.string(),
  buttonTop: z.number(),
  buttonWidth: z.number(),
});
export type LoginLockBannerLook = z.infer<typeof LoginLockBannerSchema>;

/**
 * Measures the bottom login lock banner (`composer-lock-banner`) on the conversation page (#654 U18):
 * verifies inline question cards and `composer-textarea` are absent, and returns geometry for the notice line,
 * secondary monospace reason line, and full-width terminal screen button.
 */
export async function measureLoginLockBanner(page: Page): Promise<LoginLockBannerLook> {
  return LoginLockBannerSchema.parse(await runInPage(page, `
    const banner = find("composer-lock-banner");
    const paragraphs = [...banner.querySelectorAll("p")].filter(seen);
    const button = [...banner.querySelectorAll("button")].find(seen) ?? null;
    if (paragraphs.length < 2 || button === null) {
      throw new Error("expected login lock banner with notice paragraph, reason paragraph, and terminal button");
    }
    const [noticeEl, reasonEl] = paragraphs;
    const bannerStyle = getComputedStyle(banner);
    const noticeStyle = getComputedStyle(noticeEl);
    const reasonStyle = getComputedStyle(reasonEl);
    const noticeRect = noticeEl.getBoundingClientRect();
    const reasonRect = reasonEl.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    return {
      htmlOverflowPx: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      questionCardCount: page.querySelectorAll('[data-testid^="question-card-"]').length,
      composerTextareaCount: page.querySelectorAll('[data-testid="composer-textarea"]').length,
      bannerScrollWidth: banner.scrollWidth,
      bannerClientWidth: banner.clientWidth,
      innerContentWidth: banner.clientWidth - num(bannerStyle.paddingLeft) - num(bannerStyle.paddingRight),
      noticeText: noticeEl.textContent?.trim() ?? "",
      noticeBottom: noticeRect.bottom,
      noticeFontSize: num(noticeStyle.fontSize),
      reasonText: reasonEl.textContent?.trim() ?? "",
      reasonTop: reasonRect.top,
      reasonBottom: reasonRect.bottom,
      reasonFontSize: num(reasonStyle.fontSize),
      reasonFontFamily: reasonStyle.fontFamily,
      buttonText: button.textContent?.trim() ?? "",
      buttonTop: buttonRect.top,
      buttonWidth: buttonRect.width,
    };
  `));
}

const OptionSchema = z.object({
  shownText: z.string(), background: z.string(), borderColors: z.array(z.string()), borderWidths: z.array(z.number()),
  width: z.number(), areaContentWidth: z.number(),
});
type OptionLook = z.infer<typeof OptionSchema>;

/**
 * Option `optionTestId` of an AskUserQuestion item: its drawn width against the content width of the option
 * area (the smallest box holding every one of `itemOptionTestIds`), its background, its four borders, and the
 * text a person sees in it.
 */
export async function measureOption(page: Page, optionTestId: string, itemOptionTestIds: readonly string[]): Promise<OptionLook> {
  return OptionSchema.parse(await runInPage(page, `
    const option = find(${JSON.stringify(optionTestId)});
    const siblings = ${JSON.stringify(itemOptionTestIds)}.map((id) => find(id));
    let area = siblings[0].parentElement;
    while (area !== null && siblings.some((el) => !area.contains(el))) area = area.parentElement;
    if (area === null) throw new Error("the options of the item share no box");
    const areaStyle = getComputedStyle(area);
    const st = getComputedStyle(option);
    const sides = ["Top", "Right", "Bottom", "Left"];
    return {
      width: option.getBoundingClientRect().width,
      areaContentWidth: area.clientWidth - num(areaStyle.paddingLeft) - num(areaStyle.paddingRight),
      background: st.backgroundColor,
      borderWidths: sides.map((side) => num(st["border" + side + "Width"])),
      borderColors: sides.map((side) => st["border" + side + "Color"]),
      shownText: words(option).map((w) => w.text.trim()).join(" "),
    };
  `));
}

const TextPieceSchema = z.object({ text: z.string(), color: z.string(), inButton: z.boolean() });
const NoticeSchema = z.object({ painted: z.array(z.string()), pieces: z.array(TextPieceSchema) });
type NoticeLook = z.infer<typeof NoticeSchema>;

/**
 * Notice `testId` on the conversation page: the pieces of text a person sees in it, and every shown box in it
 * outside buttons (the notice itself included) that paints a background color or image.
 */
export async function measureNotice(page: Page, testId: string): Promise<NoticeLook> {
  return NoticeSchema.parse(await runInPage(page, `
    const notice = find(${JSON.stringify(testId)});
    const painted = [notice, ...notice.querySelectorAll("*")]
      .filter((el) => seen(el) && el.closest("button, a, [role=button]") === null)
      .filter((el) => { const st = getComputedStyle(el); return !unpainted(st) || st.backgroundImage !== "none"; })
      .map((el) => { const st = getComputedStyle(el); return "<" + el.tagName.toLowerCase() + "> " + st.backgroundColor + " " + st.backgroundImage; });
    return { pieces: words(notice), painted };
  `));
}

/**
 * Routes every `GET /api/questions` of this page to `answer`, then reloads the board so that even its very
 * first look at the question list goes through the route; the board keeps its sign-in across the reload.
 */
export async function reloadWithQuestionList(page: Page, answer: "fail_500" | "network_down"): Promise<void> {
  await page.route((url) => url.pathname === "/api/questions", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
    } else if (answer === "network_down") {
      await route.abort("failed");
    } else {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ defined: false, status: 500, code: "INTERNAL_SERVER_ERROR", message: "Internal server error" }),
      });
    }
  });
  await page.reload();
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible" });
}

/** The conversation page's question-list error notice (`questions-error-banner`). */
export function listErrorNotice(page: Page): Locator {
  return page.getByTestId("conversation-view").getByTestId("questions-error-banner");
}
