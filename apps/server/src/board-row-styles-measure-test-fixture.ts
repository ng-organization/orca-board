import type { Page } from "playwright-core";
import { z } from "zod";

// #399 (updated for #647 Decision 81 project cards): reads computed styles and boxes from the page,
// without relying on private class names or component structure.
const LIB = `
  const ownedBy = (row, el) => el.closest('[role="treeitem"]') === row;
  const num = (v) => { const n = Number.parseFloat(v); return Number.isFinite(n) ? n : 0; };
  const rectOf = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
  const painted = (el) => {
    const s = getComputedStyle(el);
    const clear = s.backgroundColor === "transparent" || /^rgba\\(.*,\\s*0\\)$/u.test(s.backgroundColor);
    if (clear && s.backgroundImage === "none") return null;
    return s.backgroundImage === "none" ? s.backgroundColor : s.backgroundColor + " " + s.backgroundImage;
  };
  const showThrough = (el) => { for (let a = el; a !== null; a = a.parentElement) { const bg = painted(a); if (bg !== null) return bg; } return "none"; };
  const radiiOf = (el) => { const s = getComputedStyle(el); return [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius].map(num); };
  const sideOf = (s, side) => ["none", "hidden"].includes(s["border" + side + "Style"]) ? 0 : num(s["border" + side + "Width"]);
  const bordersOf = (el) => { const s = getComputedStyle(el); return { top: sideOf(s, "Top"), right: sideOf(s, "Right"), bottom: sideOf(s, "Bottom"), left: sideOf(s, "Left") }; };
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility === "visible" && s.opacity !== "0"; };
  const label = (el) => el.tagName.toLowerCase() + (el.getAttribute("role") ? "[role=" + el.getAttribute("role") + "]" : "") + (el.getAttribute("data-testid") ? "[data-testid=" + el.getAttribute("data-testid") + "]" : "");
  const textsIn = (root, keep) => {
    const out = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const host = node.parentElement;
      if (host === null || node.data.trim() === "" || !keep(host) || !shown(host)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) out.push({ node, host, text: node.data.trim(), box: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } });
    }
    return out;
  };
  const ownTexts = (row) => textsIn(row, (host) => ownedBy(row, host));
  const sidebar = () => document.querySelector("aside.board-sidebar");
  const inScope = (el, scope) => scope === "sidebar" ? sidebar() !== null && sidebar().contains(el) : !(sidebar() !== null && sidebar().contains(el));
  const rowNamed = (scope, name) => Array.from(document.querySelectorAll('[role="treeitem"]'))
    .find((row) => inScope(row, scope) && ownTexts(row).some((t) => t.text === name)) ?? null;
  const wideOf = (row) => {
    const rb = row.getBoundingClientRect();
    return [row, ...row.querySelectorAll("*")].filter((el) => ownedBy(row, el) && shown(el)
      && el.getBoundingClientRect().width >= rb.width / 2 && el.getBoundingClientRect().height >= rb.height / 2);
  };
  const tokenColor = (name) => {
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(" + name + ")";
    document.body.appendChild(probe);
    const value = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return value;
  };
`;

async function run<T>(page: Page, schema: z.ZodType<T>, body: string): Promise<T> {
  return schema.parse(await page.evaluate(`(() => {${LIB}\n${body}\n})()`));
}

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: rNumber() });
function rNumber(): z.ZodNumber {
  return z.number();
}
export type Box = z.infer<typeof BoxSchema>;

const TokensSchema = z.object({
  radiusSm: z.number(),
  radiusLg: z.number(),
  radiusXl: z.number(),
  dangerFg: z.string(),
  surface: z.string(),
  subtle: z.string(),
});

/** Radius tokens in px and surface/status token colors as the browser resolves them. */
export function readTokens(page: Page): Promise<z.infer<typeof TokensSchema>> {
  return run(page, TokensSchema, `
    const probe = document.createElement("div");
    probe.style.color = "var(--color-danger-fg)";
    document.body.appendChild(probe);
    const dangerFg = getComputedStyle(probe).color;
    probe.remove();
    const rootStyle = getComputedStyle(document.documentElement);
    return {
      radiusSm: num(rootStyle.getPropertyValue("--radius-sm")),
      radiusLg: num(rootStyle.getPropertyValue("--radius-lg")),
      radiusXl: num(rootStyle.getPropertyValue("--radius-xl")),
      dangerFg,
      surface: tokenColor("--color-bg-surface"),
      subtle: tokenColor("--color-bg-subtle"),
    };
  `);
}

const RowLookSchema = BoxSchema.extend({
  name: z.string(),
  level: z.number().nullable(),
  project: z.string().nullable(),
  selected: z.boolean(),
  isToggle: z.boolean(),
  textLeft: z.number(),
  lines: z.array(z.string()),
  background: z.string(),
  backgroundRadii: z.array(z.number()).nullable(),
});
export type RowLook = z.infer<typeof RowLookSchema>;

const SidebarLookSchema = z.object({ background: z.string(), rows: z.array(RowLookSchema) });

/** Every row of the left column (document order) and the left column's own background. */
export function readSidebarLook(page: Page): Promise<z.infer<typeof SidebarLookSchema>> {
  return run(page, SidebarLookSchema, `
    const aside = sidebar();
    if (aside === null) throw new Error("no left column");
    const rows = Array.from(aside.querySelectorAll('[role="treeitem"]')).filter(shown).map((row) => {
      const texts = ownTexts(row);
      const wide = wideOf(row);
      const lines = wide.flatMap((el) => { const b = bordersOf(el); return b.top > 0 || b.bottom > 0 ? [label(el) + " border-top " + b.top + "px, border-bottom " + b.bottom + "px"] : []; });
      const painter = wide.filter((el) => painted(el) !== null).at(-1) ?? null;
      const level = Number.parseInt(row.getAttribute("aria-level") ?? "", 10);
      return {
        ...rectOf(row), name: texts[0]?.text ?? "", level: Number.isInteger(level) ? level : null,
        project: row.closest("[data-project-name]")?.getAttribute("data-project-name") ?? null,
        selected: row.getAttribute("aria-selected") === "true",
        isToggle: row.hasAttribute("aria-expanded") && !row.hasAttribute("data-terminal-id"),
        textLeft: texts.length > 0 ? Math.min(...texts.map((t) => t.box.left)) : row.getBoundingClientRect().right,
        lines, background: painter === null ? showThrough(row.parentElement) : painted(painter),
        backgroundRadii: painter === null ? null : radiiOf(painter),
      };
    });
    return { background: showThrough(aside), rows };
  `);
}

const FrameSchema = z.object({
  project: z.string(),
  cardBg: z.string(),
  cardRadii: z.array(z.number()),
  problems: z.array(z.string()),
});

/** For each project card of the left column: 0px border everywhere, card bg/radii on block, and 0px border-radius on inner wrappers (Decision 81: no card-inside-card). */
export function readSidebarProjectFrames(page: Page): Promise<z.infer<typeof FrameSchema>[]> {
  return run(page, z.array(FrameSchema), `
    return Array.from(sidebar()?.querySelectorAll("[data-project-name]") ?? []).map((block) => {
      const rows = Array.from(block.querySelectorAll('[role="treeitem"]'));
      const frames = [block, ...block.querySelectorAll("*")].filter((el) => el.getAttribute("role") !== "treeitem" && rows.every((r) => el.contains(r)));
      const problems = frames.flatMap((el) => {
        const b = bordersOf(el);
        const r = radiiOf(el);
        const out = [];
        if (b.top + b.right + b.bottom + b.left > 0) out.push(label(el) + " border " + [b.top, b.right, b.bottom, b.left].join("/") + "px");
        if (el !== block && r.some((v) => v > 0)) out.push(label(el) + " inner border-radius " + r.join("/") + "px");
        if (el !== block && painted(el) !== null) out.push(label(el) + " inner background " + painted(el));
        return out;
      });
      return {
        project: block.getAttribute("data-project-name") ?? "",
        cardBg: painted(block) ?? "transparent",
        cardRadii: radiiOf(block),
        problems,
      };
    });
  `);
}

const CardSchema = z.object({
  found: z.boolean(),
  shadow: z.string(),
  headBackgrounds: z.array(z.string()),
  cardBackground: z.string(),
});

/** The overview card of a project: the smallest element holding both its title (a heading) and the row of `rowName`. */
export function readOverviewCard(page: Page, project: string, rowName: string): Promise<z.infer<typeof CardSchema>> {
  return run(page, CardSchema, `
    const heading = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]'))
      .find((h) => inScope(h, "overview") && shown(h) && h.textContent.trim() === ${JSON.stringify(project)}) ?? null;
    const row = rowNamed("overview", ${JSON.stringify(rowName)});
    if (heading === null || row === null) return { found: false, shadow: "", headBackgrounds: [], cardBackground: "" };
    let card = heading.parentElement;
    while (card !== null && !card.contains(row)) card = card.parentElement;
    const headBackgrounds = [];
    for (let el = heading; el !== null && el !== card; el = el.parentElement) {
      const bg = painted(el);
      if (bg !== null) headBackgrounds.push(label(el) + " " + bg);
    }
    return { found: card !== null, shadow: card === null ? "" : getComputedStyle(card).boxShadow, headBackgrounds, cardBackground: card === null ? "" : showThrough(card) };
  `);
}

const TagSchema = z.object({
  found: z.boolean(),
  background: z.string(),
  borderWidths: z.array(z.number()),
  borderStyles: z.array(z.string()),
  color: z.string(),
  radii: z.array(z.number()),
  height: z.number(),
});
export type TagLook = z.infer<typeof TagSchema>;

/** The tag showing `text` in the row of `rowName`: the outermost own element wrapping exactly that text's element. */
export function readTag(page: Page, scope: "sidebar" | "overview", rowName: string, text: string): Promise<TagLook> {
  return run(page, TagSchema, `
    const row = rowNamed(${JSON.stringify(scope)}, ${JSON.stringify(rowName)});
    const hit = row === null ? undefined : ownTexts(row).find((t) => t.text === ${JSON.stringify(text)});
    if (hit === undefined) return { found: false, background: "", borderWidths: [], borderStyles: [], color: "", radii: [], height: 0 };
    let tag = hit.host;
    while (tag.parentElement !== null && tag.parentElement !== row && ownedBy(row, tag.parentElement)
      && tag.parentElement.textContent.trim() === tag.textContent.trim()) tag = tag.parentElement;
    const s = getComputedStyle(tag);
    const b = bordersOf(tag);
    return {
      found: true, background: painted(tag) ?? "transparent", borderWidths: [b.top, b.right, b.bottom, b.left],
      borderStyles: [s.borderTopStyle, s.borderRightStyle, s.borderBottomStyle, s.borderLeftStyle],
      color: s.color, radii: radiiOf(tag), height: tag.getBoundingClientRect().height,
    };
  `);
}

const LabelTagSchema = z.object({ key: z.string(), text: z.string(), radii: z.array(z.number()) });

/** Every visible role/group tag (`data-label-key`) in the left column or in the overview. */
export function readLabelTags(page: Page, scope: "sidebar" | "overview"): Promise<z.infer<typeof LabelTagSchema>[]> {
  return run(page, z.array(LabelTagSchema), `
    return Array.from(document.querySelectorAll("[data-label-key]")).filter((el) => inScope(el, ${JSON.stringify(scope)}) && shown(el))
      .map((el) => ({ key: el.getAttribute("data-label-key") ?? "", text: el.textContent.trim(), radii: radiiOf(el) }));
  `);
}

const StatusSchema = z.object({
  matches: z.number(),
  backgrounds: z.array(z.string()),
  icons: z.array(BoxSchema),
});
export type StatusLook = z.infer<typeof StatusSchema>;

export type StatusPlace = { readonly kind: "overview-row"; readonly name: string } | { readonly kind: "conversation-header" };

const FIND_STATUS = `
  const findStatus = (place, text) => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    const heading = view === null ? null : view.querySelector('h2, [role="heading"][aria-level="2"]');
    const root = place.kind === "overview-row" ? rowNamed("overview", place.name) : view;
    if (root === null || (place.kind === "conversation-header" && heading === null)) return { root: null, hits: [] };
    const keep = place.kind === "overview-row" ? (host) => ownedBy(root, host) : () => true;
    const near = (box) => heading === null || (box.bottom >= heading.getBoundingClientRect().top - 32 && box.top <= heading.getBoundingClientRect().bottom + 32);
    return { root, hits: textsIn(root, keep).filter((t) => t.text === text && (place.kind === "overview-row" || near(t.box))) };
  };
`;

/** Where the status text `text` shows: how often, painted backgrounds around it, and the 12px icons right before it. */
export function readStatus(page: Page, place: StatusPlace, text: string): Promise<StatusLook> {
  return run(page, StatusSchema, `${FIND_STATUS}
    const { root, hits } = findStatus(${JSON.stringify(place)}, ${JSON.stringify(text)});
    const hit = hits[0];
    if (root === null || hit === undefined) return { matches: 0, backgrounds: [], icons: [] };
    const rootWidth = root.getBoundingClientRect().width;
    const backgrounds = [];
    for (let el = hit.host; el !== null && el !== root && el.getBoundingClientRect().width < rootWidth / 2; el = el.parentElement) {
      const bg = painted(el);
      if (bg !== null) backgrounds.push(label(el) + " " + bg);
    }
    const t = hit.box;
    const seen = new Set();
    const matchedIcons = Array.from(root.querySelectorAll("*")).filter((el) => {
      if (!shown(el) || el.textContent.trim() !== "" || (root.getAttribute("role") === "treeitem" && !ownedBy(root, el))) return false;
      if (el.closest("svg") !== null && el.tagName.toLowerCase() !== "svg") return false;
      const b = el.getBoundingClientRect();
      const overlap = Math.min(b.bottom, t.bottom) - Math.max(b.top, t.top);
      return Math.abs(b.width - 12) <= 0.5 && Math.abs(b.height - 12) <= 0.5 && b.right <= t.left + 0.5 && t.left - b.right <= 12 && overlap >= 6;
    });
    const icons = matchedIcons
      .filter((el) => !matchedIcons.some((other) => other !== el && other.contains(el)))
      .map(rectOf)
      .filter((b) => { const key = [b.left, b.top].map((v) => Math.round(v * 2)).join(","); if (seen.has(key)) return false; seen.add(key); return true; });
    return { matches: hits.length, backgrounds, icons };
  `);
}
