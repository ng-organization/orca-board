// 验收测试：#1171 第 3 条（界面与设备验证）。真后台 + 预打包看板 + 进程内假 herdr-core（夹具 board-header-model-context-943-test-fixture.ts）：
// 三个「处理中」的 agy 终端，各自的 transcript.jsonl 写了多轮带 token 统计的 PLANNER_RESPONSE（造数见 agy-transcript-1171-test-fixture.ts），
// 上下文用量由后台从对话记录算出来（不在浏览器里伪造）；账号额度 GET /quota/agents/{agentId} 在浏览器里回 matched 的两档窗口数据。
// - 电脑 1280×800 用鼠标点右上角圆圈弹出「模型与用量」；手机 390×844（hasTouch）用手指 tap 打开底部抽屉。
// - 圆圈显示百分比并按 70% / 90% 换档（颜色对照页面上的 tokens.css 令牌）；详情同时有上下文「已用 / 上限」与账号 5 小时、7 天额度，
//   不再出现「agy 不报上下文用量」，上下文一栏没有「—」；390 宽整页与抽屉都不横滚、数字不被截断。
//
// 真机核对项（测试里测不了，判单时交负责人转对接在 iPhone 上看，对照 dev-trial/prompts/iphone-pitfalls.md）：
//   1. 第 2、3 条：加到主屏幕的独立窗口里，「模型与用量」底部抽屉贴底部横条的安全区是否刚好（不被横条压住、底下不空一大块）；
//   2. 第 7 条：真手指点右上角圆圈一次就打开抽屉（没有悬停态卡住、不误触旁边的「⋯」菜单）；
//   3. 圆圈里两位数百分比与圆环之间的字距观感（不贴环、不溢出）。
import type { Locator } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { agyRounds } from "../agy-transcript-1171-test-fixture.ts";
import { readTierTokens, tierOf } from "../board-header-model-context-943-cases-test-fixture.ts";
import { readSheetLayout, readTriggerPaint, type TriggerPaint } from "../board-header-model-context-943-measure-test-fixture.ts";
import {
  DESKTOP, PHONE, quotaMatched, startHeaderBoard, type HeaderBoard, type HeaderTerminal, type HeaderViewport, type HeaderWindow, type QuotaBook,
} from "../board-header-model-context-943-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";

const OPUS = "claude-opus-5-5-high";
const SONNET = "claude-sonnet-5-5-high";
const worker = (model: string): Readonly<Record<string, string>> => ({ role: "worker", "orca.managed": "1", "orca.model": model });

const TERMINALS: readonly HeaderTerminal[] = [
  { address: "g1", name: "agy-opus-worker", app: "agy", argv: ["agy"], labels: worker(OPUS),
    records: agyRounds(OPUS, [{ input: 16_815, cacheRead: 0, output: 637 }], { input: 5_388, cacheRead: 444_612, output: 560 }) },
  { address: "g2", name: "agy-sonnet-manual", app: "agy", argv: ["agy", "--model", SONNET, "--mode", "auto"],
    records: agyRounds(SONNET, [{ input: 20_000, cacheRead: 300_000, output: 400 }], { input: 2_684, cacheRead: 747_316, output: 594 }) },
  { address: "g3", name: "agy-opus-full", app: "agy", argv: ["agy"], labels: worker(OPUS),
    records: agyRounds(OPUS, [{ input: 3_000, cacheRead: 600_000, output: 500 }], { input: 930_000, output: 210 }) },
];

const BOOK: QuotaBook = {
  "m1:g1": () => quotaMatched("m1:g1", "agy", { slot: 7, shortName: "agy-pro-07", poolKey: "third_party", fiveHour: 37, sevenDay: 64 }),
  "m1:g2": () => quotaMatched("m1:g2", "agy", { slot: 12, shortName: "agy-ultra-12", poolKey: "third_party", fiveHour: 12, sevenDay: 48 }),
  "m1:g3": () => quotaMatched("m1:g3", "agy", { slot: 7, shortName: "agy-pro-07", poolKey: "third_party", fiveHour: 21, sevenDay: 56 }),
};

interface Case {
  readonly address: string;
  readonly pct: string;
  readonly tier: string;
  readonly model: readonly string[];
  readonly ratio: string;
  readonly quota: readonly string[];
}

const CASES: readonly Case[] = [
  { address: "g1", pct: "45%", tier: "normal", model: ["Claude Opus 5.5", OPUS], ratio: "450k / 1M", quota: ["5 小时", "37%", "7 天", "64%"] },
  { address: "g2", pct: "75%", tier: "warning", model: ["Claude Sonnet 5.5", SONNET], ratio: "750k / 1M", quota: ["5 小时", "12%", "7 天", "48%"] },
  { address: "g3", pct: "93%", tier: "critical", model: ["Claude Opus 5.5", OPUS], ratio: "930k / 1M", quota: ["5 小时", "21%", "7 天", "56%"] },
];
const LABELS = {
  "zh-CN": { trigger: /上下文用量/u, sheetTitle: "模型与用量" },
  en: { trigger: /context usage/iu, sheetTitle: "Model & usage" },
} as const;

let board: HeaderBoard | null = null;

beforeAll(async () => {
  board = await startHeaderBoard(TERMINALS, LABELS);
});

afterAll(async () => {
  await board?.close();
});

async function withWindow(vp: HeaderViewport, body: (win: HeaderWindow) => Promise<void>): Promise<void> {
  if (board === null) throw new Error("#1171 header board was not started");
  const win = await board.open(vp, "zh-CN", BOOK);
  try {
    await body(win);
  } finally {
    await win.close();
  }
}

const norm = (text: string): string => text.replace(/\s+/gu, " ").trim();
/** 详情里从 from 起到 to 之前的那一栏；找不到就是空串。 */
function between(text: string, from: string, to: string): string {
  const [start, end] = [text.indexOf(from), text.lastIndexOf(to)];
  return start >= 0 && end > start ? text.slice(start, end) : "";
}

/** 打开某个 AI，等圆圈显示 pct，先量圆圈（手机抽屉是模态的，打开后圆圈被遮住），再点（手机 tap）圆圈打开详情。 */
async function openDetails(win: HeaderWindow, c: Case): Promise<{ readonly text: string; readonly paint: TriggerPaint }> {
  await win.openAgent(c.address);
  await expect.poll(async () => (await readTriggerPaint(win.trigger)).visibleText, {
    message: `${c.address} 页头圆圈里不用悬停就看得到的字`, timeout: 8_000,
  }).toContain(c.pct);
  const paint = await readTriggerPaint(win.trigger);
  await win.press(win.trigger);
  await win.sheet.waitFor({ state: "visible" });
  return { text: norm(await win.sheet.innerText()), paint };
}

function expectDetails(text: string, c: Case): void {
  for (const piece of [...c.model, c.ratio, c.pct, ...c.quota]) expect.soft(text, `${c.address} 详情里有「${piece}」`).toContain(piece);
  expect.soft(text, "不再说 agy 不报上下文用量").not.toContain("不报上下文用量");
  const context = between(text, "上下文用量", "账号额度");
  expect.soft(context, "详情里有上下文用量一栏").not.toBe("");
  expect.soft(context, "上下文用量一栏没有「—」").not.toContain("—");
  const quota = text.includes("账号额度") ? text.slice(text.lastIndexOf("账号额度")) : "";
  expect.soft(quota, "账号额度一栏有 5 小时与 7 天两档数据，没有「—」").not.toContain("—");
}

const ClipSchema = z.array(z.object({ needle: z.string(), clipped: z.boolean(), why: z.string() }));

interface Taggable { readonly setAttribute: (name: string, value: string) => void }

/** 详情里这些字是否完整可见：在视口与弹层框内、没被任何 overflow 不可见的祖先裁掉、所在元素没有省略号截断。 */
async function readClippedNeedles(sheet: Locator, needles: readonly string[]): Promise<z.infer<typeof ClipSchema>> {
  await sheet.evaluate((el: Taggable) => { el.setAttribute("data-e2e-1171", "sheet"); });
  await settleFrames(sheet.page());
  return ClipSchema.parse(await sheet.page().evaluate(`(() => {
    const root = document.querySelector('[data-e2e-1171="sheet"]'); const rb = root.getBoundingClientRect();
    const nodes = []; const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) nodes.push(n);
    return ${JSON.stringify(needles)}.map((needle) => {
      const node = nodes.find((n) => n.data.includes(needle)); if (node === undefined) return { needle, clipped: true, why: "not found" };
      const start = node.data.indexOf(needle); const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + needle.length);
      const r = range.getBoundingClientRect(); const own = node.parentElement; const hit = (why) => ({ needle, clipped: true, why });
      if (r.width < 1 || r.left < -0.5 || r.right > innerWidth + 0.5 || r.left < rb.left - 0.5 || r.right > rb.right + 0.5) return hit("outside viewport or sheet");
      if (own !== null && getComputedStyle(own).textOverflow === "ellipsis" && own.scrollWidth > own.clientWidth + 1) return hit("ellipsis");
      for (let cur = own; cur !== null && cur !== document.body; cur = cur.parentElement) {
        const cs = getComputedStyle(cur); if (cs.overflowX === "visible") continue;
        const b = cur.getBoundingClientRect(); if (r.left < b.left - 0.5 || r.right > b.right + 0.5) return hit("clipped by " + cur.tagName.toLowerCase());
      }
      return { needle, clipped: false, why: "" };
    });
  })()`));
}

describe("#1171 第 3 条 agy 对话页头的上下文圆圈与「模型与用量」", () => {
  for (const c of CASES) {
    it(`#1171 第 3 条 电脑 1280×800 鼠标点圆圈（${c.address}）：圆圈 ${c.pct}（${c.tier}），详情有 ${c.ratio} 与 5 小时 / 7 天额度`, async () => {
      await withWindow(DESKTOP, async (win) => {
        const { text, paint } = await openDetails(win, c);
        expect.soft(tierOf(paint, await readTierTokens(win.page)), `${c.address} 圆圈的颜色档`).toBe(c.tier);
        expectDetails(text, c);
      });
    });
  }

  for (const c of CASES) {
    it(`#1171 第 3 条 手机 390×844 手指 tap 圆圈打开底部抽屉（${c.address}）：圆圈 ${c.pct}，${c.ratio} 与 5 小时 / 7 天额度都在，整页与抽屉不横滚、数字不截断`, async () => {
      await withWindow(PHONE, async (win) => {
        const { text, paint } = await openDetails(win, c);
        expectDetails(text, c);
        expect.soft(paint.textInside, `圆圈里的 ${c.pct} 没溢出按钮`).toBe(true);
        expect.soft(tierOf(paint, await readTierTokens(win.page)), "圆圈的颜色档").toBe(c.tier);
        const layout = await readSheetLayout(win.sheet);
        expect.soft(Math.abs(layout.box.bottom - layout.innerHeight), "抽屉贴着屏幕底边").toBeLessThanOrEqual(1.5);
        expect.soft(layout.scrollWidth, "抽屉内没有横向溢出").toBeLessThanOrEqual(layout.clientWidth + 1);
        expect.soft(layout.maxRight, "抽屉里的东西不伸出右边").toBeLessThanOrEqual(layout.box.right + 1);
        expect.soft(layout.docScroll, "整页没有横向滚动").toBeLessThanOrEqual(layout.docClient);
        const clipped = (await readClippedNeedles(win.sheet, [c.ratio, c.pct, ...c.quota])).filter((n) => n.clipped);
        expect(clipped, "抽屉里的数字都完整可见").toEqual([]);
      });
    });
  }
});
