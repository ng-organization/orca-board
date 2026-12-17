import type { Page } from "playwright-core";
import { z } from "zod";
import { settleFrames } from "../board-composer-test-fixture.ts";

// DOM inspection helpers for #647 (U10 project cards e2e tests).
// All helpers inspect externally visible DOM structure, ARIA attributes, geometry, and computed styles
// without coupling to private CSS class names.

const ProjectLayoutItemSchema = z.object({
  projectName: z.string(),
  expanded: z.string().nullable(),
  headerText: z.string(),
  waitingText: z.string().nullable(),
  waitingColor: z.string().nullable(),
  hasProjectPinIcon: z.boolean(),
  visibleTerminalIds: z.array(z.string()),
  terminalPinIcons: z.record(z.string(), z.boolean()),
});

const PinAndProjectLayoutSchema = z.object({
  pinnedSectionCount: z.number(),
  rowsBeforeFirstProject: z.number(),
  projects: z.array(ProjectLayoutItemSchema),
});

export type ProjectLayoutItem = z.infer<typeof ProjectLayoutItemSchema>;
export type PinAndProjectLayout = z.infer<typeof PinAndProjectLayoutSchema>;

const RowVisualSchema = z.object({
  terminalId: z.string(),
  found: z.boolean(),
  rowBg: z.string(),
  rowMaxBorderPx: z.number(),
  nameFontSize: z.number().nullable(),
  nameBottom: z.number().nullable(),
  activityText: z.string().nullable(),
  activityFontSize: z.number().nullable(),
  activityTop: z.number().nullable(),
  accessibleStatusTexts: z.array(z.string()),
});

const CardAndRowStylesSchema = z.object({
  found: z.boolean(),
  cardMaxBorderPx: z.number(),
  cardBg: z.string(),
  outerBg: z.string(),
  projectNameFontSize: z.number().nullable(),
  projectNameFontWeight: z.number().nullable(),
  rows: z.array(RowVisualSchema),
});

export type RowVisual = z.infer<typeof RowVisualSchema>;
export type CardAndRowStyles = z.infer<typeof CardAndRowStylesSchema>;

export interface RowStyleQuery {
  readonly terminalId: string;
  readonly name: string;
  readonly activity: string;
}

export interface LayoutMatchPatterns {
  readonly pinWord: RegExp;
  readonly pinnedRow: RegExp;
  readonly waitingBadge: RegExp;
}

const SHARED_DOM_HELPERS = `
  const isClear = (c) => c === "" || c === "transparent" || /^rgba\\([^)]*,\\s*0(?:\\.0+)?\\)$/.test(c);
  const isVisible = (el) => {
    if (el === null || el.closest("[hidden]") !== null) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility !== "visible" || parseFloat(cs.opacity) <= 0.01) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const findTextEl = (root, needle, exact) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const txt = (node.nodeValue ?? "").trim();
      if (txt === "") continue;
      if (exact ? txt !== needle : !txt.includes(needle)) continue;
      if (node.parentElement !== null && isVisible(node.parentElement)) return node.parentElement;
    }
    return null;
  };
  const maxBorderPx = (el) => {
    const cs = getComputedStyle(el);
    return Math.max(...["Top", "Right", "Bottom", "Left"].map((s) =>
      (cs["border" + s + "Style"] === "none" || cs["border" + s + "Style"] === "hidden") ? 0 : parseFloat(cs["border" + s + "Width"])));
  };
`;

const PIN_LAYOUT_SCRIPT = `((scopeSel, pinSrc, pinFlags, rowSrc, rowFlags, waitSrc, waitFlags) => {
  ${SHARED_DOM_HELPERS}
  const scope = document.querySelector(scopeSel);
  if (scope === null) return { pinnedSectionCount: 0, rowsBeforeFirstProject: 0, projects: [] };
  const pinnedSectionCount = [...scope.querySelectorAll('[data-testid="pinned-section"]')].filter(isVisible).length;
  const sections = [...scope.querySelectorAll('[data-testid^="project-section-"]')].filter(isVisible);
  const firstSection = sections[0] ?? null;
  const rowsBeforeFirstProject = firstSection === null ? 0 : [...scope.querySelectorAll("[data-terminal-id]")].filter(
    (el) => isVisible(el) && Boolean(el.compareDocumentPosition(firstSection) & Node.DOCUMENT_POSITION_FOLLOWING) && !el.contains(firstSection),
  ).length;
  const pinWordRe = new RegExp(pinSrc, pinFlags);
  const pinnedRowRe = new RegExp(rowSrc, rowFlags);
  const waitingRe = new RegExp(waitSrc, waitFlags);
  const projects = sections.map((section) => {
    const projectName = section.getAttribute("data-project-name") ?? "";
    const header = section.querySelector('[data-testid^="project-row-"]') ?? section.querySelector("header") ?? section.firstElementChild;
    const toggle = header === null ? null : (header.hasAttribute("aria-expanded") ? header : header.querySelector("[aria-expanded]"));
    const explicitWait = header === null ? null : header.querySelector('[data-testid^="project-waiting-mark-"]');
    const waitHits = header === null ? [] : [...header.querySelectorAll("*")].filter((el) => isVisible(el) && waitingRe.test((el.textContent ?? "").trim()));
    const waitEl = (explicitWait !== null && isVisible(explicitWait)) ? explicitWait : (waitHits[waitHits.length - 1] ?? null);
    const nameRect = header === null ? null : (findTextEl(header, projectName, true)?.getBoundingClientRect() ?? null);
    const hasProjectPinIcon = header !== null && [...header.querySelectorAll("*")].some((el) => {
      if (!isVisible(el)) return false;
      const label = ((el.getAttribute("aria-label") ?? "") + " " + (el.getAttribute("title") ?? "")).trim();
      const tid = (el.getAttribute("data-testid") ?? "").toLowerCase();
      if (pinWordRe.test(label) || tid.includes("pin") || el.hasAttribute("data-pin-icon")) return true;
      if (el.tagName.toLowerCase() !== "svg" || nameRect === null || (waitEl !== null && waitEl.contains(el))) return false;
      const r = el.getBoundingClientRect();
      return r.left >= nameRect.right - 4 && r.top <= nameRect.bottom + 6 && r.bottom >= nameRect.top - 6;
    });
    const rows = [...section.querySelectorAll("[data-terminal-id]")].filter(isVisible);
    const terminalPinIcons = {};
    for (const row of rows) {
      const tid = row.getAttribute("data-terminal-id") ?? "";
      const rowNameEl = [...row.querySelectorAll("span, div, p, h3, h4")].find((el) => isVisible(el) && el.childElementCount === 0 && (el.textContent ?? "").trim().length > 0) ?? null;
      const rNameRect = rowNameEl === null ? null : rowNameEl.getBoundingClientRect();
      terminalPinIcons[tid] = [...row.querySelectorAll("*")].some((el) => {
        if (!isVisible(el)) return false;
        const label = ((el.getAttribute("aria-label") ?? "") + " " + (el.getAttribute("title") ?? "")).trim();
        const pressed = el.getAttribute("aria-pressed");
        const dataTid = (el.getAttribute("data-testid") ?? "").toLowerCase();
        if (pinnedRowRe.test(label) || (pressed === "true" && pinWordRe.test(label))) return true;
        if ((dataTid.includes("pin") || el.hasAttribute("data-pin-icon")) && pressed !== "false") return true;
        if (el.tagName.toLowerCase() !== "svg" || rNameRect === null) return false;
        const r = el.getBoundingClientRect();
        return r.left >= rNameRect.right - 4 && r.top <= rNameRect.bottom + 4 && r.bottom >= rNameRect.top - 4;
      });
    }
    return {
      projectName,
      expanded: toggle === null ? null : toggle.getAttribute("aria-expanded"),
      headerText: header === null ? "" : (header.textContent ?? "").replace(/\\s+/gu, " ").trim(),
      waitingText: waitEl === null ? null : (waitEl.textContent ?? "").replace(/\\s+/gu, " ").trim(),
      waitingColor: waitEl === null ? null : getComputedStyle(waitEl).color,
      hasProjectPinIcon,
      visibleTerminalIds: rows.map((r) => r.getAttribute("data-terminal-id") ?? "").filter((id) => id.length > 0),
      terminalPinIcons,
    };
  });
  return { pinnedSectionCount, rowsBeforeFirstProject, projects };
})`;

const CARD_STYLES_SCRIPT = `((scopeSel, projectName, queries) => {
  ${SHARED_DOM_HELPERS}
  const shownBg = (el) => {
    for (let n = el; n !== null; n = n.parentElement) {
      const c = getComputedStyle(n).backgroundColor;
      if (!isClear(c)) return c;
    }
    return getComputedStyle(document.documentElement).backgroundColor;
  };
  const scope = document.querySelector(scopeSel);
  const section = scope === null ? null : scope.querySelector('[data-testid^="project-section-"][data-project-name="' + projectName + '"]');
  if (section === null || !isVisible(section)) {
    return { found: false, cardMaxBorderPx: 0, cardBg: "", outerBg: "", projectNameFontSize: null, projectNameFontWeight: null, rows: [] };
  }
  const header = section.querySelector('[data-testid^="project-row-"]') ?? section.querySelector("header") ?? section.firstElementChild;
  const pNameEl = header === null ? null : findTextEl(header, projectName, true);
  const pNameCs = pNameEl === null ? null : getComputedStyle(pNameEl);
  const rows = queries.map((q) => {
    const row = section.querySelector('[data-terminal-id="' + q.terminalId + '"]');
    if (row === null || !isVisible(row)) {
      return { terminalId: q.terminalId, found: false, rowBg: "", rowMaxBorderPx: 0, nameFontSize: null, nameBottom: null, activityText: null, activityFontSize: null, activityTop: null, accessibleStatusTexts: [] };
    }
    const openBtn = row.querySelector('[data-testid^="agent-open-"]');
    const shells = [row, ...row.children, ...(openBtn !== null ? [openBtn] : [])];
    const painted = shells.find((el) => !isClear(getComputedStyle(el).backgroundColor)) ?? null;
    const nameEl = findTextEl(row, q.name, true);
    const actEl = findTextEl(row, q.activity, false);
    const accessibleStatusTexts = [];
    for (const el of [row, ...row.querySelectorAll("button, [aria-label], [title]")]) {
      const a = (el.getAttribute("aria-label") ?? "").trim();
      const t = (el.getAttribute("title") ?? "").trim();
      if (a !== "") accessibleStatusTexts.push(a);
      if (t !== "") accessibleStatusTexts.push(t);
    }
    return {
      terminalId: q.terminalId, found: true,
      rowBg: painted === null ? "transparent" : getComputedStyle(painted).backgroundColor,
      rowMaxBorderPx: Math.max(...shells.map((el) => maxBorderPx(el))),
      nameFontSize: nameEl === null ? null : parseFloat(getComputedStyle(nameEl).fontSize),
      nameBottom: nameEl === null ? null : nameEl.getBoundingClientRect().bottom,
      activityText: actEl === null ? null : (actEl.textContent ?? "").replace(/\\s+/gu, " ").trim(),
      activityFontSize: actEl === null ? null : parseFloat(getComputedStyle(actEl).fontSize),
      activityTop: actEl === null ? null : actEl.getBoundingClientRect().top,
      accessibleStatusTexts: [...new Set(accessibleStatusTexts)],
    };
  });
  return {
    found: true, cardMaxBorderPx: maxBorderPx(section), cardBg: getComputedStyle(section).backgroundColor,
    outerBg: shownBg(section.parentElement),
    projectNameFontSize: pNameCs === null ? null : parseFloat(pNameCs.fontSize),
    projectNameFontWeight: pNameCs === null ? null : parseFloat(pNameCs.fontWeight),
    rows,
  };
})`;

export async function readPinAndProjectLayout(
  page: Page,
  scopeSelector: string,
  patterns: LayoutMatchPatterns,
): Promise<PinAndProjectLayout> {
  await settleFrames(page);
  const args = [
    scopeSelector,
    patterns.pinWord.source,
    patterns.pinWord.flags,
    patterns.pinnedRow.source,
    patterns.pinnedRow.flags,
    patterns.waitingBadge.source,
    patterns.waitingBadge.flags,
  ].map((item) => JSON.stringify(item));
  const raw: unknown = await page.evaluate(`${PIN_LAYOUT_SCRIPT}(${args.join(", ")})`);
  return PinAndProjectLayoutSchema.parse(raw);
}

export async function clickProjectToggle(
  page: Page,
  scopeSelector: string,
  projectName: string,
): Promise<void> {
  const section = page
    .locator(`${scopeSelector} [data-testid^="project-section-"][data-project-name="${projectName}"]`)
    .filter({ visible: true })
    .first();
  await section.waitFor({ state: "visible", timeout: 6_000 });
  const toggle = section
    .locator('[aria-expanded]:not([data-testid^="plain-terminals-toggle-"]):not([role="treeitem"])')
    .first();
  await toggle.waitFor({ state: "visible", timeout: 4_000 });
  await toggle.click();
}

export async function readCardAndRowStyles(
  page: Page,
  scopeSelector: string,
  projectName: string,
  queries: readonly RowStyleQuery[],
): Promise<CardAndRowStyles> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(
    `${CARD_STYLES_SCRIPT}(${JSON.stringify(scopeSelector)}, ${JSON.stringify(projectName)}, ${JSON.stringify(queries)})`,
  );
  return CardAndRowStylesSchema.parse(raw);
}

export async function readNameLeftPositions(
  page: Page,
  scopeSelector: string,
  names: readonly string[],
): Promise<Record<string, number | null>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    ${SHARED_DOM_HELPERS}
    const scope = document.querySelector(${JSON.stringify(scopeSelector)});
    const out = {};
    for (const name of ${JSON.stringify(names)}) {
      const el = scope === null ? null : findTextEl(scope, name, true);
      out[name] = el === null ? null : el.getBoundingClientRect().left;
    }
    return out;
  })()`);
  return z.record(z.string(), z.number().nullable()).parse(raw);
}

export function isAmberColor(cssColor: string | null): boolean {
  if (cssColor === null) return false;
  const match = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/u.exec(cssColor);
  if (match === null) return false;
  const r = Number.parseFloat(match[1] ?? "0");
  const g = Number.parseFloat(match[2] ?? "0");
  const b = Number.parseFloat(match[3] ?? "0");
  return r >= 180 && g >= 120 && r > g && g > b;
}
