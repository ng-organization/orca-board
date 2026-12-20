// #979 验收测试的页面测量：元素先用 Playwright 按读屏名 / role / 可见文字找到，打上临时标记，再交给页面脚本量
// 文字的几何位置与计算样式；返回过 zod 的纯数据。只读外面看得到的东西，不依赖组件的文件名或内部属性。
import type { Locator } from "playwright-core";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";

interface Markable { readonly setAttribute: (name: string, value: string) => void }

let markSeq = 0;

async function markOf(target: Locator): Promise<string> {
  markSeq += 1;
  const value = `q${String(markSeq)}`;
  await target.evaluate((el: Markable, mark: string) => { el.setAttribute("data-e2e-979", mark); }, value);
  await settleFrames(target.page());
  return JSON.stringify(`[data-e2e-979="${value}"]`);
}

// 收集 root 里每段看得见的文字的每一行框（读屏专用的 1px 隐藏字、display:none / visibility:hidden 的不算）。
const LINE_BOXES = `
  const hiddenForSight = (el, stop) => {
    for (let cur = el; cur !== null && cur !== stop; cur = cur.parentElement) {
      const cs = getComputedStyle(cur); const b = cur.getBoundingClientRect();
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return true;
      if ((b.width <= 1.5 || b.height <= 1.5) && cs.overflow !== "visible") return true;
      if (cs.position === "absolute" && cs.clip !== "auto" && cs.clip !== "") return true;
    }
    return false;
  };
  const lineBoxes = (root) => {
    const found = []; const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node !== null; node = walk.nextNode()) {
      const host = node.parentElement;
      if (host === null || node.data.trim().length === 0 || hiddenForSight(host, root.parentElement)) continue;
      const range = document.createRange(); range.selectNodeContents(node);
      for (const r of range.getClientRects()) if (r.width > 1 && r.height > 1) found.push({ node, host, text: node.data.replace(/\\s+/g, " ").trim(), r });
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
export type TextCollisions = z.infer<typeof CollisionSchema>;

/**
 * 弹层里的文字有没有互相压住、有没有被裁掉：
 * - overlaps：两段不同文字的行框交叠（宽 > 2px 且高超过两者较矮一行的 30%），报「甲 ↔ 乙」；
 * - clipped：文字伸出了弹层内某个 overflow 不可见的祖先（含 text-overflow: ellipsis 省略），报文字本身；
 * - 以及整页的 scrollWidth / clientWidth（看有没有横向溢出）。
 */
export async function readTextCollisions(sheet: Locator): Promise<TextCollisions> {
  const sel = await markOf(sheet);
  return CollisionSchema.parse(await sheet.page().evaluate(`(() => {${LINE_BOXES}
    const root = document.querySelector(${sel}); if (root === null) throw new Error("sheet is gone");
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
  const sel = await markOf(target);
  return z.string().parse(await target.page().evaluate(`(() => {
    const el = document.querySelector(${sel}); if (el === null) throw new Error("element is gone");
    return getComputedStyle(el).color;
  })()`));
}
