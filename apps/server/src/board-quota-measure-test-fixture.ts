// #771 acceptance measurements (#738 quota page 5/5): read the quota page from outside, in the browser.
// - The quota page is the innermost <section> holding the visible title heading.
// - A "row" is the smallest element whose visible text (innerText, whitespace removed) holds every marker:
//   string markers are compared without whitespace, RegExp markers run against the whitespace-free text.
// - Amber / coral are read from computed colours (text with own text, background, drawn borders, SVG fill/stroke)
//   by hue: amber 32°–50°, coral 0°–16° or ≥ 345°, saturation ≥ 0.45, lightness 0.35–0.85, alpha ≥ 0.5.
import type { Page } from "playwright-core";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";

export type TextMarker = string | RegExp;

const stripSpace = (text: string): string => text.replace(/\s+/gu, "");

function encodeMarkers(markers: readonly TextMarker[]): string {
  return JSON.stringify(markers.map((m) => (typeof m === "string" ? { s: stripSpace(m) } : { re: m.source, flags: m.flags })));
}

function prelude(title: string): string {
  return `
  const strip = (s) => (s ?? "").replace(/\\s+/gu, "");
  const shown = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
  const heads = [...document.querySelectorAll('h1,h2,h3,h4,[role="heading"]')].filter((h) => shown(h) && strip(h.textContent) === ${JSON.stringify(stripSpace(title))});
  const head = heads[heads.length - 1] ?? null;
  if (head === null) throw new Error("quota page heading not found");
  const root = head.closest("section") ?? head.parentElement;
  const headerBottom = (root.querySelector("header") ?? head).getBoundingClientRect().bottom;
  const matches = (text, markers) => markers.every((m) => m.re !== undefined ? new RegExp(m.re, m.flags).test(text) : text.includes(m.s));
  const smallest = (scope, markers) => {
    let best = null; let bestLen = Infinity;
    for (const el of [scope, ...scope.querySelectorAll("*")]) {
      if (!(el instanceof HTMLElement)) continue;
      const text = strip(el.innerText);
      if (text.length < bestLen && matches(text, markers)) { best = el; bestLen = text.length; }
    }
    return best;
  };`;
}

const TONES = `
  const canvas = document.createElement("canvas"); canvas.width = 1; canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const rgba = (c) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = "rgba(0, 0, 0, 0)"; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0] / 255, d[1] / 255, d[2] / 255, d[3] / 255]; };
  const hsl = (r, g, b) => {
    const max = Math.max(r, g, b); const min = Math.min(r, g, b); const l = (max + min) / 2; const d = max - min;
    if (d === 0) return [0, 0, l];
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    const h = max === r ? ((g - b) / d + (g < b ? 6 : 0)) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [h * 60, s, l];
  };
  const tone = (c) => {
    if (typeof c !== "string" || c === "" || c === "none") return null;
    const [r, g, b, a] = rgba(c); if (a < 0.5) return null;
    const [h, s, l] = hsl(r, g, b); if (s < 0.45 || l < 0.35 || l > 0.85) return null;
    if (h >= 32 && h <= 50) return "amber";
    return h <= 16 || h >= 345 ? "coral" : null;
  };
  const ownText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && (n.nodeValue ?? "").trim() !== "");
  const tonesOf = (el) => {
    const cs = getComputedStyle(el); const colors = [cs.backgroundColor];
    if (ownText(el)) colors.push(cs.color);
    for (const side of ["Top", "Right", "Bottom", "Left"]) if (parseFloat(cs["border" + side + "Width"]) > 0) colors.push(cs["border" + side + "Color"]);
    if (el instanceof SVGElement) colors.push(cs.fill, cs.stroke);
    return colors.map(tone).filter((t) => t !== null);
  };
  const toneCounts = (scope) => {
    const counts = { amber: 0, coral: 0 };
    for (const el of [scope, ...scope.querySelectorAll("*")]) { if (shown(el)) for (const t of tonesOf(el)) counts[t] += 1; }
    return counts;
  };`;

const RowProbeSchema = z.object({
  found: z.boolean(), text: z.string(), amber: z.number(), coral: z.number(),
  top: z.number(), bottom: z.number(), headerBottom: z.number(),
});
export type RowProbe = z.infer<typeof RowProbeSchema>;

/** The smallest element on the quota page holding every marker, with its text, position and amber/coral counts. */
export async function probeRow(page: Page, title: string, markers: readonly TextMarker[]): Promise<RowProbe> {
  return RowProbeSchema.parse(await page.evaluate(`(() => {${prelude(title)}${TONES}
    const row = smallest(root, ${encodeMarkers(markers)});
    if (row === null) return { found: false, text: strip(root.innerText).slice(0, 800), amber: 0, coral: 0, top: 0, bottom: 0, headerBottom };
    const box = row.getBoundingClientRect(); const counts = toneCounts(row);
    return { found: true, text: strip(row.innerText), amber: counts.amber, coral: counts.coral, top: box.top, bottom: box.bottom, headerBottom };
  })()`));
}

/** Visible text nodes on the quota page (shown, not see-through) whose whitespace-free text matches `pattern`. */
export async function countVisibleText(page: Page, title: string, pattern: RegExp): Promise<number> {
  return z.number().parse(await page.evaluate(`(() => {${prelude(title)}
    const re = new RegExp(${JSON.stringify(pattern.source)}, ${JSON.stringify(pattern.flags)});
    const opaque = (el) => { for (let e = el; e !== null; e = e.parentElement) { if (parseFloat(getComputedStyle(e).opacity) < 0.05) return false; } return true; };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let count = 0; let node = walker.nextNode();
    while (node !== null) { const el = node.parentElement; if (el !== null && shown(el) && opaque(el) && re.test(strip(node.nodeValue))) count += 1; node = walker.nextNode(); }
    return count;
  })()`));
}

/** Computed font size (px) of the smallest element inside the row (found by `rowMarkers`) whose text holds `text`. */
export async function fontSizeInRow(page: Page, title: string, rowMarkers: readonly TextMarker[], text: string): Promise<number> {
  return z.number().parse(await page.evaluate(`(() => {${prelude(title)}
    const row = smallest(root, ${encodeMarkers(rowMarkers)});
    const el = row === null ? null : smallest(row, ${encodeMarkers([text])});
    return el === null ? -1 : parseFloat(getComputedStyle(el).fontSize);
  })()`));
}

/** Visible lines of the quota page text. */
export async function quotaPageLines(page: Page, title: string): Promise<readonly string[]> {
  return z.array(z.string()).parse(await page.evaluate(`(() => {${prelude(title)}
    return root.innerText.split("\\n").map((line) => line.trim()).filter((line) => line !== "");
  })()`));
}

const NavMetricsSchema = z.object({
  left: z.number(), right: z.number(), scrollWidth: z.number(), clientWidth: z.number(),
  buttons: z.array(z.object({
    text: z.string(), top: z.number(), left: z.number(), right: z.number(), height: z.number(),
    textLines: z.number(), scrollWidth: z.number(), clientWidth: z.number(),
    pressed: z.string().nullable(), current: z.string().nullable(), look: z.string(),
  })),
});
export type NavMetrics = z.infer<typeof NavMetricsSchema>;

/** The visible bottom-entries landmark (the one in an open dialog first): its box and every entry's box and look. */
export async function measureBottomNav(page: Page, navName: RegExp): Promise<NavMetrics> {
  return NavMetricsSchema.parse(await page.evaluate(`(() => {
    const strip = (s) => (s ?? "").replace(/\\s+/gu, "");
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const re = new RegExp(${JSON.stringify(navName.source)}, ${JSON.stringify(navName.flags)});
    const navs = [...document.querySelectorAll('nav, [role="navigation"]')].filter((n) => shown(n) && re.test(n.getAttribute("aria-label") ?? ""));
    const inDialog = navs.filter((n) => n.closest('[role="dialog"]') !== null);
    const nav = (inDialog.length > 0 ? inDialog : navs).at(-1);
    if (nav === undefined) throw new Error("bottom navigation not found");
    const lines = (el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let most = 0; let node = walker.nextNode();
      while (node !== null) { if ((node.nodeValue ?? "").trim() !== "") { const range = document.createRange(); range.selectNodeContents(node); most = Math.max(most, range.getClientRects().length); } node = walker.nextNode(); }
      return most;
    };
    const labelText = (el) => {
      const badges = [...el.querySelectorAll('[data-testid$="-waiting-badge"]')].map((badge) => badge.innerText);
      return strip(badges.reduce((text, badge) => text.replace(badge, ""), el.innerText));
    };
    const buttons = [...nav.querySelectorAll('button, a, [role="button"]')].filter(shown).map((b) => {
      const box = b.getBoundingClientRect(); const cs = getComputedStyle(b);
      return { text: labelText(b), top: box.top, left: box.left, right: box.right, height: box.height, textLines: lines(b),
        scrollWidth: b.scrollWidth, clientWidth: b.clientWidth, pressed: b.getAttribute("aria-pressed"), current: b.getAttribute("aria-current"),
        look: [cs.color, cs.backgroundColor, cs.borderTopColor].join("|") };
    });
    const box = nav.getBoundingClientRect();
    return { left: box.left, right: box.right, scrollWidth: nav.scrollWidth, clientWidth: nav.clientWidth, buttons };
  })()`));
}

const OverflowSchema = z.object({ scrollWidth: z.number(), innerWidth: z.number() });

export async function readPageOverflow(page: Page): Promise<z.infer<typeof OverflowSchema>> {
  return OverflowSchema.parse(await page.evaluate("({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })"));
}

/** Every DOM text node and attribute (scripts and styles skipped) holding a token or anything that looks like an email. */
export async function scanPrivateText(page: Page, tokens: readonly string[]): Promise<readonly string[]> {
  return z.array(z.string()).parse(await page.evaluate(`(() => {
    const tokens = ${JSON.stringify(tokens)}; const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/u; const hits = [];
    const check = (where, value) => {
      if (typeof value !== "string" || value === "") return;
      for (const token of tokens) if (value.includes(token)) hits.push(where + " holds " + token);
      const found = value.match(email); if (found !== null) hits.push(where + " holds email-like " + found[0]);
    };
    const skip = (el) => el !== null && (el.tagName === "SCRIPT" || el.tagName === "STYLE");
    check("title", document.title);
    for (const el of document.querySelectorAll("*")) { if (!skip(el)) for (const attr of el.attributes) check(el.tagName.toLowerCase() + "[" + attr.name + "]", attr.value); }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let node = walker.nextNode();
    while (node !== null) { if (!skip(node.parentElement)) check("text", node.nodeValue); node = walker.nextNode(); }
    return hits.slice(0, 20);
  })()`));
}

const SafeAreaSchema = z.object({
  headingTop: z.number(), contentTop: z.number().nullable(), canScroll: z.boolean(), lastGap: z.number().nullable(),
});
export type SafeAreaMetrics = z.infer<typeof SafeAreaSchema>;

export async function setSafeAreaInsets(page: Page, topPx: number, bottomPx: number): Promise<void> {
  await page.evaluate(`(() => {
    document.documentElement.style.setProperty("--space-safe-top", "${String(topPx)}px");
    document.documentElement.style.setProperty("--space-safe-bottom", "${String(bottomPx)}px");
  })()`);
  await settleFrames(page);
}

/** Title top, first content top (scrolled to the top) and the gap under the last content (scrolled to the end). */
export async function measureSafeArea(page: Page, title: string): Promise<SafeAreaMetrics> {
  return SafeAreaSchema.parse(await page.evaluate(`(() => {${prelude(title)}
    const scrollsY = (el) => /(auto|scroll)/u.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1;
    const scroller = [root, ...root.querySelectorAll("*")].find((el) => el instanceof HTMLElement && scrollsY(el))
      ?? (document.scrollingElement.scrollHeight > document.scrollingElement.clientHeight + 1 ? document.scrollingElement : null);
    if (scroller === null) return { headingTop: head.getBoundingClientRect().top, contentTop: null, canScroll: false, lastGap: null };
    scroller.scrollTo({ top: 0, behavior: "instant" });
    const first = [...scroller.children].find((el) => shown(el) && el.tagName !== "HEADER" && !el.contains(head)) ?? null;
    const headingTop = head.getBoundingClientRect().top;
    const contentTop = first === null ? null : first.getBoundingClientRect().top;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "instant" });
    const bottoms = [...scroller.querySelectorAll("*")].filter(shown).filter((el) => !el.contains(head)).map((el) => el.getBoundingClientRect().bottom);
    const lastGap = bottoms.length === 0 ? null : window.innerHeight - Math.max(...bottoms);
    scroller.scrollTo({ top: 0, behavior: "instant" });
    return { headingTop, contentTop, canScroll: true, lastGap };
  })()`));
}

/** Records every visible offline notice (yellow), board error banner (red) or role="alert" from now on. */
export async function watchAlarmBars(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const seen = []; window.__quotaAlarms = seen;
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const scan = () => {
      for (const el of document.querySelectorAll('[data-testid="offline-notice"], [data-testid="error-banner"], [role="alert"]')) {
        const tag = (el.getAttribute("data-testid") ?? el.getAttribute("role")) + ": " + (el.textContent ?? "").trim().slice(0, 80);
        if (shown(el) && !seen.includes(tag)) seen.push(tag);
      }
    };
    scan();
    new MutationObserver(scan).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  })()`);
}

export async function readAlarmBars(page: Page): Promise<readonly string[]> {
  return z.array(z.string()).parse(await page.evaluate("window.__quotaAlarms ?? ['alarm watch missing']"));
}

export async function dispatchVisibility(page: Page, state: "hidden" | "visible"): Promise<void> {
  await page.evaluate(`(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => ${JSON.stringify(state)} });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => ${String(state === "hidden")} });
    document.dispatchEvent(new Event("visibilitychange"));
  })()`);
}
