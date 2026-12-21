import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveLocalMachineDisplayName } from "./adapters/config.ts";
import {
  DETAIL_BOOK, PLAIN_BOOK, headerTerminals, readSubtitle, readTierTokens, tierOf, type Tier,
} from "./board-header-model-context-943-cases-test-fixture.ts";
import { countRedDots, readHeaderLayout, readTriggerPaint, type HeaderLayout } from "./board-header-model-context-943-measure-test-fixture.ts";
import {
  DESKTOP, PHONE, startHeaderBoard, type HeaderBoard, type HeaderViewport, type HeaderWindow, type QuotaBook,
} from "./board-header-model-context-943-test-fixture.ts";
import { compactLine, ownerLine } from "./header-telemetry-940-test-fixture.ts";

// #943 验收测试（#737 对话页头 2/2）第 1、2 条：页头副标题的模型简称与思考强度、390 宽不挤爆；常驻上下文圆圈的位置、
// 三档颜色与灰环、自动压缩后实时回退、账号额度 ≥ 80% 小红点。第 3–5 条在 board-header-model-context-943.details.e2e.test.ts。
// 真后台 + 预打包看板 + 进程内假 herdr-core；模型、强度、上下文用量由后台照 #940 从对话记录与标签算出（不在浏览器里伪造），
// 账号额度 GET /quota/agents/{agentId} 在浏览器里回测试给的数据。元素按读屏名、role、可见文字与已有 data-testid 找，
// 颜色一律对照页面上的 tokens.css 令牌。整个文件只起一次后台、共用一个浏览器；每条测试开自己的浏览器窗口。

const LONG_ROLE = "跨团队发布协调与回滚值守总负责人";
const TERMINALS = headerTerminals({
  ownerAsk: "帮我看下 CI 为什么挂了？顺便确认 iPhone 15 Pro（iOS 18.2）上页头有没有被挤爆。",
  boldReply: "**结论。**后文：构建失败是因为 `pnpm install` 没装上 playwright-core 1.65.1，已改 CI 缓存键；全角标点「」、（）、！？与 English words 混排都照常显示。",
  longReply: [
    "这是一段很长的说明，用来撑满对话区：我们把 retry-with-backoff 从 3 次改成 5 次，每次间隔翻倍（1s → 2s → 4s → 8s → 16s），",
    "并在 Safari 私密模式、Chrome 132 与 Firefox 134 上逐个验证；遇到 HTTP 429 时读 Retry-After 头，没有就按默认值退避。",
    "**注意。**这段话故意不加空格地把中文和English连在一起，也夹着全角标点：「是的」、（括号）、——破折号——以及……省略号。",
  ].join(""),
  longRole: LONG_ROLE,
});
const LABELS = {
  "zh-CN": { trigger: /上下文用量/u, sheetTitle: "模型与用量" },
  en: { trigger: /context usage/iu, sheetTitle: "Model & usage" },
} as const;
const vpLabel = (vp: HeaderViewport): string => (vp.touch ? "手机 390×844（手指 tap）" : "电脑 1280×800（鼠标点）");

const LOCAL_MACHINE = resolveLocalMachineDisplayName(null);
/** 期望的副标题（可见文字，分隔符两边的空白去掉）。 */
const SUBTITLE: Readonly<Record<string, string>> = {
  t1: `负责人·${LOCAL_MACHINE}·Claude Code·Opus 5.5·超高·处理中`,
  t2: `负责人·${LOCAL_MACHINE}·agy·Neon·高·处理中`,
  t3: `${LOCAL_MACHINE}·Claude Code·Opus 5.5·处理中`,
  t7: `工人·${LOCAL_MACHINE}·agy·处理中`,
  t8: `${LONG_ROLE}·${LOCAL_MACHINE}·Claude Code·Sonnet 5.5·最高·处理中`,
};

let board: HeaderBoard | null = null;

beforeAll(async () => {
  board = await startHeaderBoard(TERMINALS, LABELS);
});

afterAll(async () => {
  await board?.close();
});

function liveBoard(): HeaderBoard {
  if (board === null) throw new Error("#943 header board was not started");
  return board;
}

async function withWindow(vp: HeaderViewport, book: QuotaBook, body: (win: HeaderWindow) => Promise<void>): Promise<void> {
  const win = await liveBoard().open(vp, "zh-CN", book);
  try {
    await body(win);
  } finally {
    await win.close();
  }
}

async function waitTriggerText(win: HeaderWindow, text: string): Promise<void> {
  await expect.poll(async () => (await readTriggerPaint(win.trigger)).visibleText, {
    message: "页头圆圈里不用悬停就看得到的字", timeout: 8_000,
  }).toContain(text);
}

// ───────── 第 1 条：副标题 ─────────
for (const vp of [DESKTOP, PHONE]) {
  it(`#943 第 1 条 ${vpLabel(vp)}：副标题按「角色 · AI 程序 · 模型简称 · 思考强度 · 状态」显示；手动起不报强度时不显示强度；无模型时不显示模型和强度`, async () => {
    await withWindow(vp, PLAIN_BOOK, async (win) => {
      for (const [address, expected] of Object.entries(SUBTITLE)) {
        await win.openAgent(address);
        await expect.poll(() => readSubtitle(win.meta), { message: `${address} 的页头副标题`, timeout: 8_000 }).toBe(expected);
      }
    });
  });
}

const NARROW_CASES = [
  { address: "t1", segments: ["负责人", "Opus 5.5", "超高", "处理中"] },
  { address: "t2", segments: ["负责人", "Neon", "高", "处理中"] },
  { address: "t8", segments: ["Sonnet 5.5", "最高", "处理中"] },
] as const;

function expectNarrowHeader(layout: HeaderLayout, tag: string): void {
  expect.soft(layout.headerScroll, `${tag}：页头没有横向溢出（scrollWidth ≤ clientWidth）`).toBeLessThanOrEqual(layout.headerClient);
  expect.soft(Math.max(layout.trigger.right, layout.menu.right), `${tag}：页头右侧按钮不超出视口`).toBeLessThanOrEqual(layout.docClient + 0.5);
  if (layout.left !== null) {
    expect.soft(layout.left.right, `${tag}：左边抽屉按钮不压标题`).toBeLessThanOrEqual(layout.title.left + 0.5);
    expect.soft(layout.left.right, `${tag}：左边抽屉按钮不压副标题`).toBeLessThanOrEqual(layout.meta.left + 0.5);
  }
  expect.soft(layout.title.right, `${tag}：标题不压右边的上下文圆圈`).toBeLessThanOrEqual(layout.trigger.left + 0.5);
  expect.soft(layout.meta.right, `${tag}：副标题不压右边的上下文圆圈`).toBeLessThanOrEqual(layout.trigger.left + 0.5);
  expect.soft(layout.trigger.right, `${tag}：上下文圆圈不压「⋯」`).toBeLessThanOrEqual(layout.menu.left + 0.5);
  for (const seg of layout.segments) {
    expect.soft(seg, `${tag}：副标题里的「${seg.seg}」完整可见（没被省略号或容器裁掉）`).toMatchObject({ found: true, clipped: false });
    expect.soft(seg.right, `${tag}：「${seg.seg}」不伸到上下文圆圈底下`).toBeLessThanOrEqual(layout.trigger.left + 0.5);
  }
}

it("#943 第 1 条 手机 390×844：页头无横向溢出、左中右不重叠，模型简称 / 思考强度 / 状态词 / 短角色名「负责人」完整可见（含长角色名）", async () => {
  await withWindow(PHONE, PLAIN_BOOK, async (win) => {
    for (const { address, segments } of NARROW_CASES) {
      await win.openAgent(address);
      await win.trigger.waitFor({ state: "visible", timeout: 8_000 });
      await expect.poll(() => readSubtitle(win.meta), { message: `${address} 副标题就位` }).toBe(SUBTITLE[address]);
      expectNarrowHeader(await readHeaderLayout(win, segments), `手机 ${address}`);
    }
  });
});

// ───────── 第 2 条：常驻上下文圆圈 ─────────
for (const vp of [DESKTOP, PHONE]) {
  it(`#943 第 2 条 ${vpLabel(vp)}：上下文圆圈常驻在页头右上角「⋯」左侧、垂直居中，不用悬停就看得到圈里的百分比 24%`, async () => {
    await withWindow(vp, PLAIN_BOOK, async (win) => {
      await win.openAgent("t1");
      await waitTriggerText(win, "24%");
      const paint = await readTriggerPaint(win.trigger);
      expect.soft(paint.textInside, "百分比文字整个在圆圈按钮框内，没溢出").toBe(true);
      expect.soft(paint.minOpacity, "百分比文字不透明（不是悬停才显示）").toBeGreaterThanOrEqual(0.5);
      const layout = await readHeaderLayout(win, []);
      expect.soft(layout.trigger.right, "圆圈在「⋯」左边").toBeLessThanOrEqual(layout.menu.left + 0.5);
      expect.soft(layout.menu.left - layout.trigger.right, "圆圈紧挨着「⋯」（间距 ≤ 16px）").toBeLessThanOrEqual(16);
      const [triggerMid, menuMid] = [(layout.trigger.top + layout.trigger.bottom) / 2, (layout.menu.top + layout.menu.bottom) / 2];
      expect.soft(Math.abs(triggerMid - menuMid), "圆圈与「⋯」垂直居中对齐").toBeLessThanOrEqual(2);
      expect(layout.trigger.left, "圆圈在页头右半边").toBeGreaterThan(layout.docClient / 2);
    });
  });
}

const TIER_CASES: readonly { readonly address: string; readonly text: string; readonly tier: Tier; readonly why: string }[] = [
  { address: "t1", text: "24%", tier: "normal", why: "< 70% 普通色" },
  { address: "t3", text: "78%", tier: "warning", why: "70%–89% 黄色" },
  { address: "t4", text: "93%", tier: "critical", why: "≥ 90% 红色" },
  { address: "t6", text: "100%", tier: "critical", why: "100% 红色" },
  { address: "t2", text: "—", tier: "gray", why: "agy 不报上下文：灰环 + —" },
  { address: "t7", text: "—", tier: "gray", why: "无模型无上下文数据：灰环 + —" },
];

it("#943 第 2 条 电脑：< 70%（24%）普通色、70%–89%（78%）黄色、≥ 90%（93%、100%）红色，agy 或无上下文数据时灰环显示 —（颜色对照 tokens.css）", async () => {
  await withWindow(DESKTOP, PLAIN_BOOK, async (win) => {
    const tokens = await readTierTokens(win.page);
    for (const c of TIER_CASES) {
      await win.openAgent(c.address);
      await waitTriggerText(win, c.text);
      const paint = await readTriggerPaint(win.trigger);
      expect.soft(tierOf(paint, tokens), `${c.address}「${c.text}」应为${c.why}`).toBe(c.tier);
      expect.soft(paint.textInside, `${c.address}「${c.text}」文字在圆圈内`).toBe(true);
      expect.soft(c.tier !== "gray" || !/\d%/u.test(paint.visibleText), `${c.address} 没数据时不猜百分比（实际：${paint.visibleText}）`).toBe(true);
    }
  });
});

it("#943 第 2 条 电脑：自动压缩后对话流推 conversation_telemetry_updated，圆圈从 93% 红色实时退回 28% 普通色（不刷新页面）", async () => {
  await withWindow(DESKTOP, PLAIN_BOOK, async (win) => {
    const tokens = await readTierTokens(win.page);
    await win.openAgent("t5");
    await waitTriggerText(win, "93%");
    expect(tierOf(await readTriggerPaint(win.trigger), tokens), "压缩前 93% 是红色").toBe("critical");
    await win.page.evaluate("window.__header943NoReload = true");
    const marker = "压缩前最后一句：先把 93% 的上下文收一收。";
    liveBoard().append("t5", ownerLine(40, marker));
    await win.page.getByText(marker).first().waitFor({ state: "visible", timeout: 8_000 });
    liveBoard().append("t5", compactLine(41, 930_000, 280_000));
    await waitTriggerText(win, "28%");
    const after = await readTriggerPaint(win.trigger);
    expect.soft(after.visibleText, "退回后不再显示 93%").not.toContain("93%");
    expect.soft(tierOf(after, tokens), "退回 28% 后是普通色").toBe("normal");
    expect(await win.page.evaluate("window.__header943NoReload === true"), "实时更新，没有刷新页面").toBe(true);
  });
});

async function dotsAfterQuota(win: HeaderWindow): Promise<{ readonly dots: number; readonly name: string }> {
  const answered = win.page.waitForResponse((res) => res.url().includes("/quota/agents/"), { timeout: 8_000 });
  await win.openAgent("t1");
  await answered;
  await waitTriggerText(win, "24%");
  await win.page.waitForTimeout(500);
  const t = await readTierTokens(win.page);
  return { dots: await countRedDots(win.trigger, [t.dangerSolid, t.dangerFg, t.errorFg]), name: await win.trigger.ariaSnapshot() };
}

it("#943 第 2 条 电脑：quota.forAgent 回 hasHighUsage: true（5 小时 81%）时圆圈旁出现小红点，读屏名读出触发窗口与百分比", async () => {
  await withWindow(DESKTOP, DETAIL_BOOK, async (win) => {
    const { dots, name } = await dotsAfterQuota(win);
    expect.soft(dots, "圆圈旁有一个小红点").toBe(1);
    expect(name, "读屏名读出「账号 5 小时 额度已用 81%」").toMatch(/button "上下文用量\s*24%[^"]*5\s*小时[^"]*81%/u);
  });
});

it("#943 第 2 条 电脑：quota.forAgent 回 hasHighUsage: false 时圆圈旁没有小红点，读屏名不提额度", async () => {
  await withWindow(DESKTOP, PLAIN_BOOK, async (win) => {
    const { dots, name } = await dotsAfterQuota(win);
    expect.soft(dots, "没有小红点").toBe(0);
    expect(name, "读屏名是普通的「上下文用量 24%，查看模型与账号额度」").toMatch(/button "上下文用量\s*24%，查看模型与账号额度"/u);
  });
});
