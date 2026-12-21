import type { Page } from "playwright-core";
import { z } from "zod";
import { inPage } from "../board-conversation-style-measure-test-fixture.ts";

// #1122: what the wide layout and the scrollbars look like, read from outside in the real browser.
// - the right panel is `.board-detail-stage` (as the ticket names it); the top bar is the conversation view's
//   `<header>`; the body is `conversation-blocks` (and the union of the AI replies); the composer capsule is the
//   nearest ancestor of `composer-textarea` drawn with a left and a right border;
// - the two scroll areas are the nearest scrolling ancestor of the blocks (conversation) and of the project rows
//   inside the left column `<aside>` (list).
// Scrollbars: the shared headless browser starts with Playwright's `--hide-scrollbars`, so no scrollbar is ever
// painted or hit-tested there (DevTools' `Emulation.setScrollbarsHidden` cannot undo the launch switch). What a
// scrollbar would be drawn with is read from the computed styles: Chromium ≥121 draws with `scrollbar-width` /
// `scrollbar-color` when either is set on the element, otherwise with the `::-webkit-scrollbar*` pseudo styles.
// Chromium keeps a stale `::-webkit-scrollbar-thumb` style after a plain hover change (`X:hover::-webkit-…` is
// not re-matched until the element restyles), so each read first forces a restyle with a throwaway custom
// property, then removes it. Nothing here depends on how the hide/show is implemented.
const SCROLLER_JS = `
  const stage = () => { const s = document.querySelector(".board-detail-stage"); if (s === null) throw new Error("no right panel .board-detail-stage"); return s; };
  const leftColumn = () => Array.from(document.querySelectorAll("aside")).find((a) => a.getBoundingClientRect().width > 0) ?? null;
  const scrollerOf = (which) => {
    if (which === "conversation") return scrollAreaOf(allBlocks()[0]);
    const column = leftColumn();
    const row = column === null ? null : column.querySelector('[data-testid^="project-row-"]');
    if (row === null) throw new Error("no project row in the left column");
    return scrollAreaOf(row);
  };
  const lastScroll = (el) => {
    if (el.__verify1122Scroll === undefined) { el.__verify1122Scroll = performance.now(); el.addEventListener("scroll", () => { el.__verify1122Scroll = performance.now(); }, { passive: true }); }
    return performance.now() - el.__verify1122Scroll;
  };
`;

export type ScrollArea = "conversation" | "list";
export const SCROLL_AREAS: readonly ScrollArea[] = ["list", "conversation"];

const RawLookSchema = z.object({
  scrollbarWidth: z.string(), scrollbarColor: z.string(), webkitWidth: z.string(), webkitDisplay: z.string(),
  thumb: z.string(), track: z.string(), bar: z.string(), clientWidth: z.number(), firstChildWidth: z.number(),
  scrollTop: z.number(), scrollHeight: z.number(), clientHeight: z.number(), overflowY: z.string(), pointerEvents: z.string(),
  sinceScrollMs: z.number(), center: z.object({ x: z.number(), y: z.number() }),
});
export type RawScrollbarLook = z.infer<typeof RawLookSchema>;

/** Computed scrollbar styles of one scroll area right now (fresh, see above), and its scroll geometry. */
export async function readScrollbar(page: Page, which: ScrollArea): Promise<RawScrollbarLook> {
  return inPage(page, `${SCROLLER_JS}
    const el = scrollerOf(${JSON.stringify(which)});
    el.style.setProperty("--verify-1122-restyle", String(performance.now()));
    const s = getComputedStyle(el);
    const bar = getComputedStyle(el, "::-webkit-scrollbar");
    const out = {
      scrollbarWidth: s.scrollbarWidth, scrollbarColor: s.scrollbarColor, webkitWidth: bar.width, webkitDisplay: bar.display,
      thumb: getComputedStyle(el, "::-webkit-scrollbar-thumb").backgroundColor, track: getComputedStyle(el, "::-webkit-scrollbar-track").backgroundColor,
      bar: bar.backgroundColor, clientWidth: el.clientWidth, firstChildWidth: el.firstElementChild === null ? 0 : el.firstElementChild.getBoundingClientRect().width,
      scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, overflowY: s.overflowY, pointerEvents: s.pointerEvents,
      sinceScrollMs: lastScroll(el), center: { x: (clientBox(el).left + clientBox(el).right) / 2, y: (clientBox(el).top + clientBox(el).bottom) / 2 },
    };
    el.style.removeProperty("--verify-1122-restyle");
    return out;
  `, RawLookSchema);
}

/** Puts the area at its top and gives it keyboard focus (adds tabindex="-1" only when it has no tabindex). */
export async function focusAreaAtTop(page: Page, which: ScrollArea): Promise<void> {
  await inPage(page, `${SCROLLER_JS}
    const el = scrollerOf(${JSON.stringify(which)});
    el.scrollTo({ top: 0, behavior: "instant" });
    if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
    return null;
  `, z.null());
}

/** Alpha of a computed color (`rgb()`, `rgba()`, `transparent`, or any `… / a)` form). */
function alphaOf(color: string): number {
  const c = color.trim();
  if (c === "transparent") return 0;
  const slash = /\/\s*([\d.]+)(%?)\s*\)$/u.exec(c);
  if (slash !== null) return Number(slash[1]) / (slash[2] === "%" ? 100 : 1);
  const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\s*\)$/u.exec(c);
  return rgba !== null ? Number(rgba[1]) : 1;
}

/** Splits `a b` at top-level spaces (not inside parentheses): `scrollbar-color` is `<thumb> <track>`. */
function splitTopLevel(value: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of value.trim()) {
    depth += ch === "(" ? 1 : ch === ")" ? -1 : 0;
    if (ch === " " && depth === 0) { if (current !== "") parts.push(current); current = ""; } else current += ch;
  }
  if (current !== "") parts.push(current);
  return parts;
}

export interface ScrollbarDrawing {
  /** Which styles Chromium draws this scrollbar with. */
  readonly channel: "standard" | "webkit";
  /** Thickness in px; null when it is the platform's own scrollbar (not a thin bar you can measure). */
  readonly thickness: number | null;
  readonly thumbVisible: boolean;
  readonly trackVisible: boolean;
}

/** How Chromium would draw the scrollbar for the computed styles in `look`. */
export function drawingOf(look: RawScrollbarLook): ScrollbarDrawing {
  if (look.scrollbarWidth !== "auto" || look.scrollbarColor !== "auto") {
    const [thumb = "auto", track = "auto"] = look.scrollbarColor === "auto" ? [] : splitTopLevel(look.scrollbarColor);
    return {
      channel: "standard", thickness: look.scrollbarWidth === "none" ? 0 : null,
      thumbVisible: look.scrollbarWidth !== "none" && (thumb === "auto" || alphaOf(thumb) > 0),
      trackVisible: look.scrollbarWidth !== "none" && (track === "auto" || alphaOf(track) > 0),
    };
  }
  const px = /^([\d.]+)px$/u.exec(look.webkitWidth);
  const hidden = look.webkitDisplay === "none";
  const thickness = hidden ? 0 : px === null ? null : Number(px[1]);
  const themed = thickness !== null;
  return {
    channel: "webkit", thickness,
    thumbVisible: !hidden && (!themed || alphaOf(look.thumb) > 0),
    trackVisible: !hidden && (!themed || alphaOf(look.track) > 0 || alphaOf(look.bar) > 0),
  };
}

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });
export type Box = z.infer<typeof BoxSchema>;

const WideLayoutSchema = z.object({
  stage: BoxSchema, header: BoxSchema, blocks: BoxSchema, replies: BoxSchema, capsule: BoxSchema,
  scroll: BoxSchema, scrollClient: z.object({ left: z.number(), right: z.number() }),
  pageOverflowPx: z.number(), scrollOverflowPx: z.number(), outside: z.array(z.string()),
});
export type WideLayout = z.infer<typeof WideLayoutSchema>;

/** Right panel, top bar, body, composer capsule, conversation scroll area, and what sticks out sideways. */
export async function measureWideLayout(page: Page): Promise<WideLayout> {
  return inPage(page, `${SCROLLER_JS}
    const st = stage(); const sb = boxOf(st);
    const header = conversation().querySelector("header");
    const blocks = document.querySelector('[data-testid="conversation-blocks"]');
    let capsule = document.querySelector('[data-testid="composer-textarea"]');
    while (capsule !== null && !(borderWidths(capsule)[1] > 0 && borderWidths(capsule)[3] > 0)) capsule = capsule.parentElement;
    if (header === null || blocks === null || capsule === null) throw new Error("missing top bar, conversation-blocks or composer capsule");
    const scroll = scrollAreaOf(allBlocks()[0]);
    const clipsX = (el) => ["auto", "scroll", "hidden", "clip"].includes(getComputedStyle(el).overflowX);
    const outside = subtree(conversation()).filter((el) => {
      for (let a = el.parentElement; a !== null && a !== st; a = a.parentElement) if (clipsX(a)) return false;
      const b = boxOf(el);
      return b.width > 0 && (b.right > sb.right + 1 || b.left < sb.left - 1);
    }).map((el) => describe(el) + " " + Math.round(boxOf(el).left) + ".." + Math.round(boxOf(el).right));
    const d = document.documentElement;
    return {
      stage: sb, header: boxOf(header), blocks: boxOf(blocks), replies: unionOf(blocksOf("assistant")), capsule: boxOf(capsule),
      scroll: boxOf(scroll), scrollClient: { left: clientBox(scroll).left, right: clientBox(scroll).right },
      pageOverflowPx: Math.max(d.scrollWidth, document.body.scrollWidth) - d.clientWidth,
      scrollOverflowPx: scroll.scrollWidth - scroll.clientWidth, outside,
    };
  `, WideLayoutSchema);
}

const SidebarSchema = z.object({
  column: BoxSchema, header: BoxSchema, bottom: BoxSchema, list: BoxSchema, cards: z.array(BoxSchema),
  listOverflowPx: z.number(), columnOverflowPx: z.number(),
  cut: z.array(z.string()), rightmostText: z.number(),
});
export type SidebarLayout = z.infer<typeof SidebarSchema>;

/**
 * The left column: its header, project cards, bottom bar and list scroll area; sideways overflow; text in the
 * project and AI rows currently in view that is cut sideways by an ancestor; and the right edge of that text.
 */
export async function measureSidebar(page: Page): Promise<SidebarLayout> {
  return inPage(page, `${SCROLLER_JS}
    const column = leftColumn();
    const header = column?.querySelector('[data-testid="sidebar-header"]') ?? null;
    const bottom = column?.querySelector('[data-testid="sidebar-bottom-entries"]') ?? null;
    if (column === null || header === null || bottom === null) throw new Error("no left column with header and bottom bar");
    const list = scrollerOf("list"); const lb = clientBox(list);
    const rows = Array.from(column.querySelectorAll('[data-testid^="project-row-"], [data-testid^="agent-row-"]'))
      .filter((r) => { const b = boxOf(r); return b.top >= lb.top && b.bottom <= lb.bottom && b.width > 0; });
    const cut = []; let rightmostText = -Infinity;
    for (const row of rows) {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if (node.data.trim() === "" || node.parentElement === null || hiddenHost(node.parentElement)) continue;
        const range = document.createRange(); range.selectNodeContents(node);
        for (const r of Array.from(range.getClientRects()).filter((x) => x.width > 0)) {
          const s = shown(node.parentElement, r);
          const clipped = r.right > Math.min(s.right, lb.right) + 0.5 || r.left < Math.max(s.left, lb.left) - 0.5;
          if (clipped) cut.push(node.data.trim() + " " + Math.round(r.left) + ".." + Math.round(r.right));
          rightmostText = Math.max(rightmostText, r.right);
        }
      }
    }
    return {
      column: boxOf(column), header: boxOf(header), bottom: boxOf(bottom), list: boxOf(list),
      cards: Array.from(column.querySelectorAll('[data-testid^="project-section-"]')).map(boxOf),
      listOverflowPx: list.scrollWidth - list.clientWidth, columnOverflowPx: column.scrollWidth - column.clientWidth, cut, rightmostText,
    };
  `, SidebarSchema);
}
