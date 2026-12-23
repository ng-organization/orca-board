import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { openSignedInBoard } from "./board-devices-page-test-fixture.ts";
import { withPairingBoard } from "./board-pairing-page-test-fixture.ts";
import { measureBottomNav, type NavMetrics } from "./board-quota-measure-test-fixture.ts";

// 底栏只留文字后排不排得下：现有 4 个入口加语言键（标准 2），以及以后的 6 个入口加语言键（标准 3）。
// 多出来的两个入口是把页面上真的入口按钮克隆出来改字，用的是真的样式。
// withPairingBoard 自己把 ORCA_TAILSCALE_BIN 指到一个不存在的隔离路径，这里不用再给。

const NAV = /^(看板底部入口|Board navigation)$/u;
const HEIGHT = 800;
const DRAWER_WIDTH = 271;

const LANGUAGES = [
  { name: "中文", now: ["设备", "工单", "CI", "额度", "中/EN"], first: "总览", last: "编排" },
  { name: "英文", now: ["Devices", "Issues", "CI", "Quota", "EN/ZH"], first: "Work", last: "Roles" },
] as const;
type Language = (typeof LANGUAGES)[number];

function sixEntries({ now, first, last }: Language): readonly string[] {
  return [first, ...now.slice(0, -1), last, ...now.slice(-1)];
}

function rowCount(nav: NavMetrics): number {
  const tops = nav.buttons.map((button) => button.top).sort((a, b) => a - b);
  return tops.filter((top, index) => index === 0 || top - (tops[index - 1] ?? top) > 1).length;
}

/** 在页面里跑：`body` 能用 `nav`（当前看得见的底栏）。 */
function inNav(page: Page, body: string): Promise<unknown> {
  return page.evaluate(`(() => {
    const nav = [...document.querySelectorAll("nav")].find((el) => ${String(NAV)}.test(el.getAttribute("aria-label") ?? "") && el.getClientRects().length > 0);
    if (nav === undefined) throw new Error("bottom navigation not found");
    ${body}
  })()`);
}

/** 看不全的字：出了底栏或屏幕，或者被别的东西盖住、裁掉。 */
async function hiddenGlyphs(page: Page): Promise<readonly string[]> {
  return z.array(z.string()).parse(await inNav(page, `
    const box = nav.getBoundingClientRect(); const hidden = [];
    for (const button of nav.querySelectorAll("button")) {
      const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        for (let i = 0; i < node.length; i += 1) {
          const range = document.createRange(); range.setStart(node, i); range.setEnd(node, i + 1);
          const r = range.getBoundingClientRect();
          const inside = r.width > 0 && r.left >= box.left - 0.5 && r.right <= box.right + 0.5 && r.top >= box.top - 0.5 && r.bottom <= Math.min(box.bottom, window.innerHeight) + 0.5;
          const onTop = [r.left + 1, r.right - 1].every((x) => button.contains(document.elementFromPoint(x, (r.top + r.bottom) / 2)));
          if (!inside || !onTop) hidden.push(button.textContent + " 的「" + node.data[i] + "」");
        }
      }
    }
    return hidden;`));
}

async function fontSizes(page: Page): Promise<readonly string[]> {
  const raw = await inNav(page, 'return [...new Set([...nav.querySelectorAll("button, button *")].filter((el) => [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE)).map((el) => getComputedStyle(el).fontSize))];');
  return z.array(z.string()).parse(raw);
}

async function expectFits(page: Page, where: string, texts: readonly string[], maxRows: number): Promise<void> {
  await settleFrames(page);
  const nav = await measureBottomNav(page, NAV);
  expect.soft(nav.buttons.map((button) => button.text), `${where}：入口的文字和顺序`).toEqual(texts);
  expect.soft(rowCount(nav), `${where}：排成几行`).toBeLessThanOrEqual(maxRows);
  expect.soft(nav.scrollWidth, `${where}：底栏不横向溢出`).toBeLessThanOrEqual(nav.clientWidth);
  const cut = nav.buttons.filter((button) => button.textLines !== 1 || button.scrollWidth > button.clientWidth);
  expect.soft(cut.map((button) => button.text), `${where}：文字被截断或折行的入口`).toEqual([]);
  expect.soft(await hiddenGlyphs(page), `${where}：看不全的字`).toEqual([]);
  expect.soft(await fontSizes(page), `${where}：不靠缩字，字号仍是 13px`).toEqual(["13px"]);
}

async function addTwoEntries(page: Page, { first, last }: Language): Promise<void> {
  await inNav(page, `
    const entry = (testId) => nav.querySelector('[data-testid="' + testId + '"]');
    const cloneAs = (text) => {
      const copy = entry("issues-open-button").cloneNode(true); copy.dataset.testid = "future-entry";
      const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT); walker.nextNode().data = text;
      return copy;
    };
    entry("devices-open-button").before(cloneAs(${JSON.stringify(first)}));
    entry("quota-open-button").after(cloneAs(${JSON.stringify(last)}));`);
}

async function setNavWidth(page: Page, width: number): Promise<void> {
  await inNav(page, `nav.style.width = "${String(width)}px";`);
  const nav = await measureBottomNav(page, NAV);
  expect(nav.right - nav.left, "前提：底栏真的收到了这个宽度").toBeCloseTo(width, 0);
}

async function restoreNav(page: Page): Promise<void> {
  await inNav(page, `nav.style.width = ""; for (const el of nav.querySelectorAll('[data-testid="future-entry"]')) el.remove();`);
}

async function navTexts(page: Page): Promise<readonly string[]> {
  return (await measureBottomNav(page, NAV)).buttons.map((button) => button.text);
}

async function waitForLanguage(page: Page, language: Language): Promise<void> {
  await expect.poll(() => navTexts(page), { message: `底栏换成${language.name}`, timeout: 5_000 }).toEqual(language.now);
}

it("标准 2、3、4：底栏在手机 320、390 和电脑 1280 都是一行不截断；放 6 个入口时 320 仍是一行，收到 271 时不溢出且每个字看得到，语言键照常切换（中英文）", async () => {
  await withPairingBoard(async (env) => {
    const phone = await openSignedInBoard(env, { profile: "android_chrome", locale: "zh-CN", viewport: { width: 320, height: HEIGHT } });
    const desktop = await openSignedInBoard(env, { profile: "desktop_chrome", locale: "zh-CN", viewport: { width: 1280, height: HEIGHT } });
    try {
      for (const language of LANGUAGES) {
        await waitForLanguage(phone.page, language);
        await waitForLanguage(desktop.page, language);
        await expectFits(desktop.page, `标准 2，${language.name}，电脑 1280`, language.now, 1);
        for (const width of [390, 320]) {
          await phone.page.setViewportSize({ width, height: HEIGHT });
          await expectFits(phone.page, `标准 2，${language.name}，手机 ${String(width)}`, language.now, 1);
        }

        await addTwoEntries(phone.page, language);
        await expectFits(phone.page, `标准 3，${language.name}，6 个入口，手机 320`, sixEntries(language), 1);
        await setNavWidth(phone.page, DRAWER_WIDTH);
        await expectFits(phone.page, `标准 3，${language.name}，6 个入口，底栏收到 271`, sixEntries(language), 2);
        await restoreNav(phone.page);

        await phone.page.getByTestId("locale-toggle").filter({ visible: true }).tap();
        await desktop.page.getByTestId("locale-toggle").filter({ visible: true }).click();
      }
      await expect.poll(() => navTexts(phone.page), { message: "标准 4：语言键再按一次换回中文", timeout: 5_000 }).toEqual(LANGUAGES[0].now);
    } finally {
      await phone.close();
      await desktop.close();
    }
  });
});
