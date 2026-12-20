// #986 验收测试夹具（#972 对话额度 4/4）：手机 375×812 上对照 dev-trial/prompts/iphone-pitfalls.md 量两样东西。
// - 坑 1：页面上看得见的可输入元素（input / textarea / select / contenteditable）的计算字号，小于 16px 时 iOS 一点就整页放大；
// - 坑 3：注入底部安全区（改根元素的 --space-safe-bottom，同 board-quota-measure-test-fixture.ts 的做法）后，
//   量底部抽屉里最后一行字离屏幕底的距离——让出了安全区、但没有层层叠出两份空白。
import type { Locator, Page } from "playwright-core";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";

interface Taggable { readonly setAttribute: (name: string, value: string) => void }

const InputFontsSchema = z.array(z.object({ what: z.string(), px: z.number() }));

/** 看得见、能打字的元素（iOS 一点就放大的那类：文本类 input、可编辑的 textarea、select、contenteditable）及其计算字号。 */
export async function readInputFontSizes(page: Page): Promise<readonly { readonly what: string; readonly px: number }[]> {
  return InputFontsSchema.parse(await page.evaluate(`(() => {
    const TEXT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "password", "number"]);
    const typing = (el) => el.matches("textarea, select, [contenteditable='true'], [contenteditable='']")
      ? !el.readOnly && el.getAttribute("aria-hidden") !== "true"
      : TEXT_TYPES.has((el.getAttribute("type") ?? "").toLowerCase());
    const inputs = [...document.querySelectorAll("input, textarea, select, [contenteditable='true'], [contenteditable='']")];
    return inputs.filter((el) => el.getClientRects().length > 0 && typing(el)).map((el) => ({
      what: el.tagName.toLowerCase() + "[" + (el.getAttribute("data-testid") ?? el.getAttribute("type") ?? "") + "]",
      px: Number.parseFloat(getComputedStyle(el).fontSize),
    }));
  })()`));
}

export async function setSafeBottom(page: Page, px: number): Promise<void> {
  await page.evaluate(`document.documentElement.style.setProperty("--space-safe-bottom", "${String(px)}px")`);
  await settleFrames(page);
}

/** 抽屉滚到底后，最后一行字的下沿离视口底的距离（px）。 */
export async function readBottomGap(sheet: Locator): Promise<number> {
  await sheet.evaluate((el: Taggable) => { el.setAttribute("data-e2e-986", "sheet"); });
  await settleFrames(sheet.page());
  return z.number().parse(await sheet.page().evaluate(`(() => {
    const root = document.querySelector('[data-e2e-986="sheet"]');
    if (root === null) throw new Error("sheet is gone");
    for (const el of [root, ...root.querySelectorAll("*")]) el.scrollTop = el.scrollHeight;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let bottom = -Infinity;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (node.textContent.trim().length === 0) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.height > 0) bottom = Math.max(bottom, rect.bottom);
    }
    return window.innerHeight - bottom;
  })()`));
}
