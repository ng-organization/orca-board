import type { Page } from "playwright-core";
import { z } from "zod";
import { aiAddressesOf, type RowsProject } from "./board-project-rows-test-fixture.ts";

// #457 / #648: reads the left column (`aside.board-sidebar`) of the board opened by board-project-rows-test-fixture.ts,
// following the selector contract written at the top of that file.

const ProjectRowSchema = z.object({
  id: z.string(),
  toggles: z.number().int(),
  expanded: z.string().nullable(),
  shown: z.boolean(),
  singleLine: z.boolean(),
  text: z.string(),
  textOutsideMark: z.string(),
  marks: z.array(z.object({ text: z.string(), inRow: z.boolean() })),
  top: z.number(),
  bottom: z.number(),
  restOfBlock: z.string(),
});
const TerminalRowSchema = z.object({ id: z.string(), shown: z.boolean(), selected: z.boolean() });
const BottomBarSchema = z.object({
  shown: z.boolean(),
  top: z.number(),
  entries: z.array(z.object({
    text: z.string(),
    pressed: z.string().nullable(),
    shown: z.boolean(),
    disabled: z.boolean(),
  })),
});
const SidebarStateSchema = z.object({
  projectRows: z.array(ProjectRowSchema),
  terminals: z.array(TerminalRowSchema),
  tabLists: z.number().int(),
  tabs: z.number().int(),
  bottomBars: z.array(BottomBarSchema),
  focusedRowId: z.string().nullable(),
});
type ProjectRowState = z.infer<typeof ProjectRowSchema>;
export type SidebarState = z.infer<typeof SidebarStateSchema>;

// "Shown" means what a person sees: a non-empty box, `visibility: visible`, no ancestor with `display: none`
// or `opacity: 0`, and not clipped away by an ancestor with overflow other than `visible` or by the viewport.
// Text counts per line fragment (`getClientRects`), so a wrapped row shows up as fragments on two lines.
const READ_SIDEBAR = String.raw`(() => {
  const sidebar = document.querySelector("aside.board-sidebar");
  const empty = { projectRows: [], terminals: [], tabLists: 0, tabs: 0, bottomBars: [], focusedRowId: null };
  if (sidebar === null) return empty;
  const unclipped = (host, rect) => {
    if (rect.width <= 0 || rect.height <= 0) return false;
    let left = Math.max(rect.left, 0);
    let top = Math.max(rect.top, 0);
    let right = Math.min(rect.right, window.innerWidth);
    let bottom = Math.min(rect.bottom, window.innerHeight);
    for (let el = host; el !== null; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.display === "none" || Number.parseFloat(style.opacity) === 0) return false;
      if (el !== host && (style.overflowX !== "visible" || style.overflowY !== "visible")) {
        const clip = el.getBoundingClientRect();
        left = Math.max(left, clip.left); top = Math.max(top, clip.top);
        right = Math.min(right, clip.right); bottom = Math.min(bottom, clip.bottom);
      }
    }
    return right - left > 0.5 && bottom - top > 0.5;
  };
  const shownEl = (el) => getComputedStyle(el).visibility === "visible" && unclipped(el, el.getBoundingClientRect());
  const fragments = (root, keep) => {
    const found = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const host = node.parentElement;
      if (host === null || node.data.trim() === "" || !keep(host) || getComputedStyle(host).visibility !== "visible") continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = Array.from(range.getClientRects()).filter((rect) => unclipped(host, rect));
      if (rects.length > 0) found.push({ node, host, rects });
    }
    return found;
  };
  const textOf = (list) => list.map((f) => f.node.data.trim()).join(" ");
  const byId = (prefix, id) => sidebar.querySelector("[data-testid=\"" + prefix + CSS.escape(id) + "\"]");
  const projectRows = Array.from(sidebar.querySelectorAll("[data-testid^=\"project-row-\"]")).map((row) => {
    const id = row.getAttribute("data-testid").slice("project-row-".length);
    const toggles = row.hasAttribute("aria-expanded") ? [row] : Array.from(row.querySelectorAll("[aria-expanded]"));
    const own = fragments(row, () => true);
    const markEls = Array.from(sidebar.querySelectorAll("[data-testid=\"project-waiting-mark-" + CSS.escape(id) + "\"]")).filter(shownEl);
    const inMark = (host) => markEls.some((mark) => mark.contains(host));
    const lines = own.flatMap((f) => f.rects);
    const block = byId("project-section-", id);
    const rest = block === null ? [] : fragments(block, (host) => !row.contains(host));
    const box = row.getBoundingClientRect();
    return {
      id,
      toggles: toggles.length,
      expanded: toggles.length === 1 ? toggles[0].getAttribute("aria-expanded") : null,
      shown: own.length > 0,
      singleLine: lines.length > 0 && Math.max(...lines.map((r) => r.top)) < Math.min(...lines.map((r) => r.bottom)),
      text: textOf(own),
      textOutsideMark: textOf(own.filter((f) => !inMark(f.host))),
      marks: markEls.map((mark) => ({ text: (mark.textContent || "").trim(), inRow: row.contains(mark) })),
      top: box.top,
      bottom: box.bottom,
      restOfBlock: textOf(rest),
    };
  });
  const terminals = Array.from(sidebar.querySelectorAll("[role=\"treeitem\"][data-terminal-id]")).map((row) => ({
    id: row.getAttribute("data-terminal-id"),
    shown: fragments(row, (host) => host.closest("[role=\"treeitem\"]") === row).length > 0,
    selected: row.getAttribute("aria-selected") === "true",
  }));
  const tabLists = sidebar.querySelectorAll("[role=\"tablist\"]").length;
  const tabs = sidebar.querySelectorAll("[role=\"tab\"]").length;
  const bottomBars = Array.from(sidebar.querySelectorAll("[data-testid=\"sidebar-bottom-entries\"]")).map((bar) => ({
    shown: shownEl(bar),
    top: bar.getBoundingClientRect().top,
    entries: Array.from(bar.querySelectorAll("button")).map((btn) => ({
      text: textOf(fragments(btn, () => true)),
      pressed: btn.getAttribute("aria-pressed"),
      shown: shownEl(btn),
      disabled: btn.hasAttribute("disabled") || btn.getAttribute("aria-disabled") === "true",
    })),
  }));
  const active = document.activeElement;
  const activeRow = active === null ? null : active.closest("[data-testid^=\"project-row-\"]");
  const isToggle = activeRow !== null && active.hasAttribute("aria-expanded")
    && (active === activeRow || activeRow.querySelectorAll("[aria-expanded]").length === 1);
  const focusedRowId = isToggle && sidebar.contains(activeRow) ? activeRow.getAttribute("data-testid").slice("project-row-".length) : null;
  return { projectRows, terminals, tabLists, tabs, bottomBars, focusedRowId };
})()`;

export async function readSidebar(page: Page): Promise<SidebarState> {
  return SidebarStateSchema.parse(await page.evaluate(READ_SIDEBAR));
}

/** Terminal addresses (`t<n>`) whose left-column row is shown now, sorted. */
export function shownAddresses(state: SidebarState): string[] {
  return state.terminals.filter((row) => row.shown).map((row) => row.id.replace(/^m1:/u, "")).sort();
}

export function rowsOf(state: SidebarState, projectId: string): ProjectRowState[] {
  return state.projectRows.filter((row) => row.id === projectId);
}

export function hasNumber(text: string, count: number): boolean {
  return new RegExp(`(^|\\D)${String(count)}(\\D|$)`, "u").test(text);
}

/**
 * What a project looks like in the left column: `open` = its toggle's `aria-expanded`, `contentShown` = something
 * of the project block besides its row is shown (its tree), `aiShown` = which of its AI rows are shown.
 * Plain terminals are left out of `aiShown`: inside an open project they stay behind the #352 fold.
 */
export interface ProjectView {
  readonly open: string | null;
  readonly contentShown: boolean;
  readonly aiShown: readonly string[];
}

export function projectView(state: SidebarState, projectId: string, project: RowsProject): ProjectView {
  const rows = rowsOf(state, projectId);
  const row = rows.length === 1 ? rows[0] : undefined;
  const mine = new Set(aiAddressesOf(project));
  return {
    open: row === undefined ? `(${String(rows.length)} project rows)` : row.expanded,
    contentShown: row !== undefined && row.restOfBlock !== "",
    aiShown: shownAddresses(state).filter((address) => mine.has(address)),
  };
}

export const COLLAPSED: ProjectView = { open: "false", contentShown: false, aiShown: [] };

export function expandedView(project: RowsProject): ProjectView {
  return { open: "true", contentShown: true, aiShown: aiAddressesOf(project) };
}

/** Waits for the page to paint two more frames (so effects of the last render have run), no fixed delay. */
export async function nextFrames(page: Page): Promise<void> {
  await page.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))");
}
