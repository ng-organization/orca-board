// 对话页头页面测试的页面测量与判读：元素先用 Playwright 按读屏名 / role / 现有 data-testid 找到，打上临时标记，再交给页面脚本算
// 计算样式、几何位置与可见文字；返回过 zod 的纯数据。只读外面看得到的东西，不依赖组件的文件名或内部属性；
// 「圆圈是哪一档颜色」对照页面上的 tokens.css 令牌判，不写死色值。
import type { Locator, Page } from "playwright-core";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { readTokenColor } from "./board-shell-test-fixture.ts";

interface Taggable { readonly setAttribute: (name: string, value: string) => void }

let tagSeq = 0;

/** 给元素打上临时标记，返回能直接嵌进页面脚本的选择器字面量。 */
async function tagOf(target: Locator): Promise<string> {
  tagSeq += 1;
  const mark = `m${String(tagSeq)}`;
  await target.evaluate((el: Taggable, value: string) => { el.setAttribute("data-e2e-header", value); }, mark);
  return JSON.stringify(`[data-e2e-header="${mark}"]`);
}

const HELPERS = `
  const pick = (sel) => { const el = document.querySelector(sel); if (el === null) throw new Error("missing " + sel); return el; };
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
  const shown = (el) => { const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0; };
  const norm = (s) => s.replace(/\\s+/g, " ").trim();
  const ownText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim().length > 0);
  const clear = (c) => c === "" || c === "none" || c === "transparent" || /rgba\\([^)]*,\\s*0\\)$/.test(c);
  const srOnly = (el, stop) => {
    for (let cur = el; cur !== null && cur !== stop; cur = cur.parentElement) {
      const cs = getComputedStyle(cur); const r = cur.getBoundingClientRect();
      if ((r.width <= 1.5 || r.height <= 1.5) && cs.overflow !== "visible") return true;
      if (cs.position === "absolute" && cs.clip !== "auto" && cs.clip !== "") return true;
    }
    return false;
  };
  const textRanges = (root) => {
    const out = []; const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      if (n.data.trim().length === 0 || n.parentElement === null || !shown(n.parentElement) || srOnly(n.parentElement, root.parentElement)) continue;
      const range = document.createRange(); range.selectNodeContents(n); const r = range.getBoundingClientRect();
      if (r.width > 1 && r.height > 1) out.push({ node: n, rect: r });
    }
    return out;
  };
`;

/** 元素里看得见的文字（读屏专用的隐藏字与零尺寸的不算），按文档顺序直接拼起来。 */
async function readVisibleText(target: Locator): Promise<string> {
  const sel = await tagOf(target);
  await settleFrames(target.page());
  return z.string().parse(await target.page().evaluate(`(() => {${HELPERS}
    return textRanges(pick(${sel})).map((t) => t.node.data).join("");
  })()`));
}

const BoxSchema = z.object({ left: z.number(), right: z.number(), top: z.number(), bottom: z.number(), width: z.number(), height: z.number() });

const PaintSchema = z.object({ visibleText: z.string(), colors: z.array(z.string()), textInside: z.boolean(), minOpacity: z.number(), box: BoxSchema });
type TriggerPaint = z.infer<typeof PaintSchema>;

/** 圆圈按钮画出来的样子：可见文字（不含读屏专用的隐藏字）、按钮及其子孙（含伪元素）用到的全部颜色、文字是否都在按钮框内。 */
export async function readTriggerPaint(trigger: Locator): Promise<TriggerPaint> {
  const sel = await tagOf(trigger);
  await settleFrames(trigger.page());
  return PaintSchema.parse(await trigger.page().evaluate(`(() => {${HELPERS}
    const el = pick(${sel}); const colors = new Set(); const add = (c) => { if (!clear(c)) colors.add(c); };
    const paint = (cs, node) => {
      add(cs.stroke);
      if (node !== null && node.namespaceURI === "http://www.w3.org/2000/svg" && node.localName !== "svg") add(cs.fill);
      for (const side of ["Top", "Right", "Bottom", "Left"]) if (parseFloat(cs["border" + side + "Width"]) > 0) add(cs["border" + side + "Color"]);
      add(cs.backgroundColor);
      for (const m of cs.backgroundImage.match(/rgba?\\([^)]*\\)/g) ?? []) add(m);
      if (node === null || ownText(node)) add(cs.color);
    };
    for (const node of [el, ...el.querySelectorAll("*")]) {
      const cs = getComputedStyle(node);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      paint(cs, node);
      for (const p of ["::before", "::after"]) { const ps = getComputedStyle(node, p); if (ps.content !== "none" && ps.content !== "normal") paint(ps, null); }
    }
    const b = box(el); const texts = textRanges(el); let minOpacity = 1;
    for (const t of texts) for (let cur = t.node.parentElement; cur !== null && cur !== el.parentElement; cur = cur.parentElement) minOpacity = Math.min(minOpacity, parseFloat(getComputedStyle(cur).opacity));
    const textInside = texts.every((t) => t.rect.left >= b.left - 1 && t.rect.right <= b.right + 1 && t.rect.top >= b.top - 1 && t.rect.bottom <= b.bottom + 1);
    return { visibleText: norm(texts.map((t) => t.node.data).join("")), colors: [...colors], textInside, minOpacity, box: b };
  })()`));
}

/** 圆圈按钮所在那一组（按钮的父元素）里画着的小红点个数：背景（或 SVG 填充）是给定红色、宽高都在 3–16px 的元素或伪元素。 */
export async function countRedDots(trigger: Locator, reds: readonly string[]): Promise<number> {
  const sel = await tagOf(trigger);
  await settleFrames(trigger.page());
  return z.number().parse(await trigger.page().evaluate(`(() => {${HELPERS}
    const el = pick(${sel}); const scope = el.parentElement ?? el; const reds = ${JSON.stringify(reds)};
    const small = (w, h) => w >= 3 && w <= 16 && h >= 3 && h <= 16; let count = 0;
    for (const node of [scope, ...scope.querySelectorAll("*")]) {
      const cs = getComputedStyle(node);
      if (!shown(node) || parseFloat(cs.opacity) === 0) continue;
      const r = node.getBoundingClientRect(); const isSvg = node.namespaceURI === "http://www.w3.org/2000/svg";
      if (small(r.width, r.height) && (reds.includes(cs.backgroundColor) || (isSvg && reds.includes(cs.fill)))) count += 1;
      for (const p of ["::before", "::after"]) {
        const ps = getComputedStyle(node, p);
        if (ps.content !== "none" && ps.content !== "normal" && reds.includes(ps.backgroundColor) && small(parseFloat(ps.width), parseFloat(ps.height))) count += 1;
      }
    }
    return count;
  })()`));
}

const SegmentSchema = z.object({ seg: z.string(), found: z.boolean(), clipped: z.boolean(), why: z.string(), right: z.number() });
const HeaderLayoutSchema = z.object({
  headerScroll: z.number(), headerClient: z.number(), docScroll: z.number(), docClient: z.number(),
  left: BoxSchema.nullable(), title: BoxSchema, meta: BoxSchema, trigger: BoxSchema, menu: BoxSchema, segments: z.array(SegmentSchema),
});
export type HeaderLayout = z.infer<typeof HeaderLayoutSchema>;

export interface HeaderParts { readonly header: Locator; readonly meta: Locator; readonly trigger: Locator; readonly menu: Locator }

// 找副标题里的某段字：先找整段就是它的文字节点，再找含它的；只量这几个字的范围，看有没有被省略号或任何 overflow 不可见的祖先裁掉。
const SEGMENT_SCRIPT = `
  const findSeg = (meta, seg) => {
    const nodes = []; const walker = document.createTreeWalker(meta, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) nodes.push(n);
    return nodes.find((n) => norm(n.data) === seg) ?? nodes.find((n) => n.data.includes(seg)) ?? null;
  };
  const clipOf = (meta, seg) => {
    const node = findSeg(meta, seg); if (node === null) return { seg, found: false, clipped: true, why: "not found", right: 0 };
    const start = node.data.indexOf(seg); const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + seg.length);
    const r = range.getBoundingClientRect(); const own = node.parentElement;
    const hit = (why) => ({ seg, found: true, clipped: true, why, right: r.right });
    if (r.width < 1 || r.left < -0.5 || r.right > innerWidth + 0.5) return hit("outside viewport or empty");
    if (own !== null && getComputedStyle(own).textOverflow === "ellipsis" && own.scrollWidth > own.clientWidth + 1) return hit("ellipsis on own element");
    for (let cur = own; cur !== null && cur !== document.body; cur = cur.parentElement) {
      const cs = getComputedStyle(cur); if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
      const b = cur.getBoundingClientRect();
      if (r.left < b.left - 0.5 || r.right > b.right + 0.5) return hit("clipped by " + cur.tagName.toLowerCase() + "." + String(cur.className).slice(0, 60));
    }
    return { seg, found: true, clipped: false, why: "", right: r.right };
  };
`;

/** 页头几块的位置、页头与整页的横向溢出，以及副标题里指定几段字是否完整可见（没被裁、没被省略）。 */
export async function readHeaderLayout(parts: HeaderParts, segments: readonly string[]): Promise<HeaderLayout> {
  const [header, meta, trigger, menu] = [await tagOf(parts.header), await tagOf(parts.meta), await tagOf(parts.trigger), await tagOf(parts.menu)];
  await settleFrames(parts.header.page());
  return HeaderLayoutSchema.parse(await parts.header.page().evaluate(`(() => {${HELPERS}${SEGMENT_SCRIPT}
    const h = pick(${header}); const m = pick(${meta}); const left = h.querySelector('[data-testid="mobile-drawer-trigger"]');
    const title = h.querySelector("h1, h2, h3, [role='heading']") ?? m;
    return {
      headerScroll: h.scrollWidth, headerClient: h.clientWidth, docScroll: document.documentElement.scrollWidth, docClient: document.documentElement.clientWidth,
      left: left !== null && shown(left) ? box(left) : null, title: box(title), meta: box(m), trigger: box(pick(${trigger})), menu: box(pick(${menu})),
      segments: ${JSON.stringify(segments)}.map((seg) => clipOf(m, seg)),
    };
  })()`));
}

const SheetLayoutSchema = z.object({
  box: BoxSchema, scrollWidth: z.number(), clientWidth: z.number(), minLeft: z.number(), maxRight: z.number(), contentBottom: z.number(),
  innerWidth: z.number(), innerHeight: z.number(), docScroll: z.number(), docClient: z.number(),
});
export type SheetLayout = z.infer<typeof SheetLayoutSchema>;

/**
 * 详情弹层（手机抽屉）的框、横向溢出与「底部留白」：先把弹层里能滚的都滚到底，再找最下面一块看得见的内容
 * （有字的元素、图形 / 控件，或有底色 / 边框且没贴到弹层底边的元素），弹层底边减它的底边就是底部留白。
 */
export async function readSheetLayout(sheet: Locator): Promise<SheetLayout> {
  const sel = await tagOf(sheet);
  await settleFrames(sheet.page());
  return SheetLayoutSchema.parse(await sheet.page().evaluate(`(() => {${HELPERS}
    const el = pick(${sel});
    for (const node of [el, ...el.querySelectorAll("*")]) if (node.scrollHeight > node.clientHeight + 1) node.scrollTop = node.scrollHeight;
    const b = box(el); let [minLeft, maxRight, contentBottom] = [b.left, b.right, b.top];
    for (const node of el.querySelectorAll("*")) {
      if (!shown(node)) continue;
      const r = node.getBoundingClientRect(); const cs = getComputedStyle(node);
      minLeft = Math.min(minLeft, r.left); maxRight = Math.max(maxRight, r.right);
      const control = ["svg", "img", "input", "button", "progress", "meter", "select", "textarea"].includes(node.localName);
      const painted = !clear(cs.backgroundColor) || parseFloat(cs.borderBottomWidth) > 0;
      if (ownText(node) || control || (painted && r.bottom < b.bottom - 0.5)) contentBottom = Math.max(contentBottom, r.bottom);
    }
    return { box: b, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, minLeft, maxRight, contentBottom, innerWidth, innerHeight,
      docScroll: document.documentElement.scrollWidth, docClient: document.documentElement.clientWidth };
  })()`));
}

const TypableSchema = z.array(z.object({ label: z.string(), fontSize: z.number() }));

// 不能打字的 input 类型，与 apps/board/src/styles.css 手机段 16px 规则排除的清单一致。
const NON_TYPABLE_INPUT_TYPES = ["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"];
const TYPABLE_SELECTOR = [
  `input${NON_TYPABLE_INPUT_TYPES.map((type) => `:not([type="${type}" i])`).join("")}`,
  "textarea", "select", `[contenteditable]:not([contenteditable="false" i])`,
].join(", ");

/** 页面上所有看得见的可打字控件（可打字的 input / textarea / select / contenteditable；读屏专用的隐藏控件不算）及其计算字号。 */
export async function readTypableFonts(page: Page): Promise<z.infer<typeof TypableSchema>> {
  await settleFrames(page);
  return TypableSchema.parse(await page.evaluate(`(() => {${HELPERS}
    const typable = document.querySelectorAll(${JSON.stringify(TYPABLE_SELECTOR)});
    return [...typable].filter((el) => shown(el) && !srOnly(el, document.body)).map((el) => ({ label: el.tagName.toLowerCase() + (el.getAttribute("aria-label") ? "[" + el.getAttribute("aria-label") + "]" : ""), fontSize: parseFloat(getComputedStyle(el).fontSize) }));
  })()`));
}

// root 里每段看得见的文字的每一行框（读屏专用的隐藏字、不可见与全透明的不算）。
const LINE_BOXES = `
  const lineBoxes = (root) => {
    const found = []; const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node !== null; node = walk.nextNode()) {
      const host = node.parentElement;
      if (host === null || node.data.trim().length === 0 || srOnly(host, root.parentElement)) continue;
      if (!host.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const range = document.createRange(); range.selectNodeContents(node);
      for (const r of range.getClientRects()) if (r.width > 1 && r.height > 1) found.push({ node, host, text: norm(node.data), r });
    }
    return found;
  };
`;

const CollisionSchema = z.object({
  overlaps: z.array(z.string()),
  clipped: z.array(z.string()),
  docScrollWidth: z.number(),
  docClientWidth: z.number(),
});
type TextCollisions = z.infer<typeof CollisionSchema>;

/**
 * 弹层里的文字有没有互相压住、有没有被裁掉：
 * - overlaps：两段不同文字的行框交叠（宽 > 2px 且高超过两者较矮一行的 30%），报「甲 ↔ 乙」；
 * - clipped：文字伸出了弹层内某个 overflow 不可见的祖先（含 text-overflow: ellipsis 省略），报文字本身；
 * - 以及整页的 scrollWidth / clientWidth（看有没有横向溢出）。
 */
export async function readTextCollisions(sheet: Locator): Promise<TextCollisions> {
  const sel = await tagOf(sheet);
  await settleFrames(sheet.page());
  return CollisionSchema.parse(await sheet.page().evaluate(`(() => {${HELPERS}${LINE_BOXES}
    const root = pick(${sel});
    const boxes = lineBoxes(root); const overlaps = []; const clipped = new Set();
    for (let i = 0; i < boxes.length; i += 1) for (let j = i + 1; j < boxes.length; j += 1) {
      const [a, b] = [boxes[i], boxes[j]]; if (a.node === b.node) continue;
      const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (w > 2 && h > Math.max(2, 0.3 * Math.min(a.r.height, b.r.height))) overlaps.push(a.text + " <-> " + b.text);
    }
    for (const { host, text, r } of boxes) {
      if (getComputedStyle(host).textOverflow === "ellipsis" && host.scrollWidth > host.clientWidth + 1) clipped.add(text);
      for (let cur = host; cur !== null && cur !== root.parentElement; cur = cur.parentElement) {
        const cs = getComputedStyle(cur); if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
        const b = cur.getBoundingClientRect();
        if (r.left < b.left - 0.5 || r.right > b.right + 0.5) clipped.add(text);
      }
    }
    return { overlaps, clipped: [...clipped], docScrollWidth: document.documentElement.scrollWidth, docClientWidth: document.documentElement.clientWidth };
  })()`));
}

/** 元素自己的文字颜色（计算样式）。 */
export async function readTextColor(target: Locator): Promise<string> {
  const sel = await tagOf(target);
  await settleFrames(target.page());
  return z.string().parse(await target.page().evaluate(`(() => {${HELPERS}
    return getComputedStyle(pick(${sel})).color;
  })()`));
}

const norm = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** 副标题可见文字：读屏专用的隐藏字不算，分隔符「·」两边的空白去掉。 */
export async function readSubtitle(meta: Locator): Promise<string> {
  return norm(await readVisibleText(meta)).replace(/\s*·\s*/gu, "·");
}

/** 弹层文字（空白压成一个空格）。 */
export async function readSheetText(sheet: Locator): Promise<string> {
  return norm(await sheet.innerText());
}

const TierTokensSchema = z.object({
  accent: z.string(), waiting: z.string(), dangerSolid: z.string(), dangerFg: z.string(), errorFg: z.string(), borderStrong: z.string(),
});
type TierTokens = z.infer<typeof TierTokensSchema>;

export async function readTierTokens(page: Page): Promise<TierTokens> {
  return TierTokensSchema.parse({
    accent: await readTokenColor(page, "--color-accent"),
    waiting: await readTokenColor(page, "--color-status-waiting-fg"),
    dangerSolid: await readTokenColor(page, "--color-danger-solid"),
    dangerFg: await readTokenColor(page, "--color-danger-fg"),
    errorFg: await readTokenColor(page, "--color-status-error-fg"),
    borderStrong: await readTokenColor(page, "--color-border-strong"),
  });
}

/** 圆圈的档：有红（danger）没黄 = critical；有黄没红 = warning；只有强调色 = normal；只有 border-strong 灰 = gray；其余照实报出颜色。 */
export function tierOf(paint: TriggerPaint, tokens: TierTokens): string {
  const has = (color: string): boolean => paint.colors.includes(color);
  const [red, yellow] = [has(tokens.dangerSolid) || has(tokens.dangerFg), has(tokens.waiting)];
  const detail = `(colors: ${paint.colors.join(" / ")})`;
  if (red && yellow) return `both red and yellow ${detail}`;
  if (red) return "critical";
  if (yellow) return "warning";
  if (has(tokens.accent)) return "normal";
  return has(tokens.borderStrong) ? "gray" : `no tier color ${detail}`;
}
