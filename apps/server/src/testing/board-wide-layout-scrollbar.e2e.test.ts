import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { inPage } from "../board-conversation-style-measure-test-fixture.ts";
import { readLeftColumnBox } from "../board-shell-test-fixture.ts";
import {
  drawingOf, measureSidebar, measureWideLayout, readScrollbar, type Box, type WideLayout,
} from "./board-wide-layout-scrollbar-measure-test-fixture.ts";
import {
  DESKTOP_1260, DESKTOP_1920, IPAD_1024, IPAD_1180, IPHONE, aiSays, ownerSays, press, withWideBoard, type BoardDevice, type ClaudeRecord,
} from "./board-wide-layout-scrollbar-test-fixture.ts";

// #1122 预写验收测试（布局部分）：AC-1 / AC-2 电脑宽屏，AC-5 左栏，AC-6 手机与平板不退步（对照 iphone-pitfalls.md）。
// 量的是真浏览器里画出来的位置和尺寸；AC-7（改前改后截图）由 PR 附图核对，不在这里断言。
// 真实结构的对话（纯合成数据）：中文不加空格的加粗（`**结论。**后文`）、全角标点、中英混排、长段落、代码块、Markdown 表格、多轮对话。
const LONG_PARAGRAPH = [
  "**结论。**夜间构建读到了旧的缓存目录（`/var/cache/demo-build/nightly`），安装步骤因此回落到旧包；",
  "`pnpm install --frozen-lockfile` 报出的 ERR_PNPM_OUTDATED_LOCKFILE 只是表象，真正的原因是清理脚本比安装步骤晚跑了一步。",
  "我对照了三天的日志：周一、周二都是先清理再安装，周三起 CI 的步骤顺序被改过，清理挪到了打包之后，",
  "所以 lock 文件里的版本和实际装上的版本对不上，build:nightly 产出的包体比白天大了约 18%。",
].join("");
const CODE_BLOCK = [
  "```bash",
  "pnpm --filter @demo/build run build:nightly -- --cache-dir /var/cache/demo-build/nightly --lockfile pnpm-lock.yaml --report json --verbose --retry 2",
  "node tools/compare-lock.mjs --before /var/cache/demo-build/nightly/lock.before.json --after /var/cache/demo-build/nightly/lock.after.json",
  "```",
].join("\n");
const TABLE = [
  "| 步骤 | 命令 | 结果 | 备注 |",
  "| --- | --- | --- | --- |",
  "| 清理缓存 | `rm -rf /var/cache/demo-build/nightly` | 通过 | 周三起顺序被改到打包之后，需要挪回最前面 |",
  "| 安装依赖 | `pnpm install --frozen-lockfile` | 失败 | ERR_PNPM_OUTDATED_LOCKFILE，lock 与缓存不一致 |",
  "| 夜间打包 | `pnpm run build:nightly` | 跳过 | 等前两步修好后重跑，预计十分钟内出结果 |",
].join("\n");
const REAL_TALK: readonly ClaudeRecord[] = [
  ownerSays(1, "夜间构建又挂了，先读日志，再定怎么修；清理缓存的顺序也写进笔记里。"),
  aiSays(2, `${LONG_PARAGRAPH}\n\n${LONG_PARAGRAPH}`),
  aiSays(3, `复现步骤如下，命令可以直接复制：\n\n${CODE_BLOCK}`),
  aiSays(4, `三步的结果对照：\n\n${TABLE}`),
  ownerSays(5, "好，先把清理挪回最前面，改完跑一次 nightly，看包体是否回到正常大小（大约 42 MB）。"),
  ...[...Array(8).keys()].map((i) => aiSays(10 + i, `**第 ${String(i + 1)} 步。**核对 lock 文件里的版本，确认安装步骤读的是新目录；结果记进构建日志，留给早上复盘——这一步不改代码，只看 CI 输出与 \`lock.after.json\` 是否一致。`)),
];
const OLD_COLUMN_PX = 760;
const MAX_SIDE_GAP_PX = 24;

const gaps = (inner: Box, outer: { readonly left: number; readonly right: number }): { readonly left: number; readonly right: number } =>
  ({ left: inner.left - outer.left, right: outer.right - inner.right });

function expectNoSidewaysOverflow(m: WideLayout, label: string): void {
  expect.soft(m.pageOverflowPx, `${label}：页面横向可滚出的宽度（px）`).toBeLessThanOrEqual(0.5);
  expect.soft(m.scrollOverflowPx, `${label}：对话滚动区里内容比滚动区宽出的 px（宽了会被横向裁掉）`).toBeLessThanOrEqual(1);
  expect.soft(m.outside, `${label}：伸出右侧面板左右边的元素`).toEqual([]);
}

function expectFillsPanel(m: WideLayout, what: string, box: Box, label: string): void {
  const g = gaps(box, m.stage);
  expect.soft(box.width / m.stage.width, `${label}：${what}宽 ${box.width.toFixed(0)}px / 右侧面板宽 ${m.stage.width.toFixed(0)}px`).toBeGreaterThanOrEqual(0.9);
  expect.soft(g.left, `${label}：${what}左缘到右侧面板左缘的留白（px）`).toBeLessThanOrEqual(MAX_SIDE_GAP_PX);
  expect.soft(g.right, `${label}：${what}右缘到右侧面板右缘的留白（px）`).toBeLessThanOrEqual(MAX_SIDE_GAP_PX);
}

it("AC-1 1260×740 电脑宽屏（鼠标）：正文占右侧面板 ≥90%、左右留白各 ≤24px；顶栏与输入框胶囊随面板变宽（留白 ≤24px，明显宽于旧 760px）；无横向溢出", async () => {
  await withWideBoard({ devices: [DESKTOP_1260], conversation: REAL_TALK }, async ({ page }, device) => {
    const m = await measureWideLayout(page);
    expectFillsPanel(m, "对话正文（conversation-blocks）", m.blocks, device.label);
    expectFillsPanel(m, "AI 回复块（合起来）", m.replies, device.label);
    expectFillsPanel(m, "顶栏", m.header, device.label);
    expectFillsPanel(m, "输入框胶囊", m.capsule, device.label);
    for (const [what, box] of [["顶栏", m.header], ["输入框胶囊", m.capsule]] as const) {
      expect.soft(box.width, `${device.label}：${what}宽（旧版封顶 ${String(OLD_COLUMN_PX)}px）`).toBeGreaterThan(OLD_COLUMN_PX + 60);
    }
    expectNoSidewaysOverflow(m, device.label);
  });
});

it("AC-2 1920×1080 电脑宽屏（鼠标）：顶栏与滚动区铺满右侧面板（差 ≤2px）；正文与输入框胶囊宽在 1100–1300px、左右居中（差 ≤2px）；无横向溢出", async () => {
  await withWideBoard({ devices: [DESKTOP_1920], conversation: REAL_TALK }, async ({ page }, device) => {
    const m = await measureWideLayout(page);
    for (const [what, box] of [["顶栏", m.header], ["对话滚动区", m.scroll]] as const) {
      const g = gaps(box, m.stage);
      expect.soft(Math.max(Math.abs(g.left), Math.abs(g.right)), `${device.label}：${what}左右沿与右侧面板左右沿的差（左 ${g.left.toFixed(1)}、右 ${g.right.toFixed(1)}）`).toBeLessThanOrEqual(2);
    }
    for (const [what, box, around] of [["对话正文", m.blocks, m.scrollClient], ["输入框胶囊", m.capsule, m.stage]] as const) {
      const g = gaps(box, around);
      expect.soft(box.width, `${device.label}：${what}宽（旧版 ${String(OLD_COLUMN_PX)}px，上限约 1280px）`).toBeGreaterThanOrEqual(1100);
      expect.soft(box.width, `${device.label}：${what}宽（旧版 ${String(OLD_COLUMN_PX)}px，上限约 1280px）`).toBeLessThanOrEqual(1300);
      expect.soft(Math.abs(g.left - g.right), `${device.label}：${what}左留白 ${g.left.toFixed(1)}px、右留白 ${g.right.toFixed(1)}px`).toBeLessThanOrEqual(2);
    }
    expectNoSidewaysOverflow(m, device.label);
  });
});

it("AC-5 1260×740 左栏：顶栏、项目卡片、底栏左右对齐且贴齐左栏（≤1px，无多余右缘空隙）；不横向溢出；在视野里的项目与 AI 行文字（项目名、时长）不被裁切、不压在滚动条下", async () => {
  await withWideBoard({ devices: [DESKTOP_1260], conversation: REAL_TALK }, async ({ page }, device) => {
    const s = await measureSidebar(page);
    expect(s.cards.length, "左栏项目卡片数").toBe(5);
    for (const [what, box] of [["顶栏", s.header], ["底栏", s.bottom], ...s.cards.map((c, i) => [`第 ${String(i + 1)} 张项目卡片`, c] as const)] as const) {
      const g = gaps(box, s.column);
      expect.soft(Math.abs(g.left), `${device.label}：${what}左缘与左栏左缘的差（px）`).toBeLessThanOrEqual(1);
      expect.soft(Math.abs(g.right), `${device.label}：${what}右缘与左栏右缘的差（px，正数是右边空出的缝）`).toBeLessThanOrEqual(1);
    }
    expect.soft(s.listOverflowPx, `${device.label}：左栏列表横向可滚出的宽度（px）`).toBeLessThanOrEqual(1);
    expect.soft(s.columnOverflowPx, `${device.label}：左栏横向可滚出的宽度（px）`).toBeLessThanOrEqual(1);
    expect.soft(s.cut, `${device.label}：在视野里被横向裁掉的项目 / AI 行文字`).toEqual([]);
    const bar = drawingOf(await readScrollbar(page, "list"));
    expect.soft(s.rightmostText, `${device.label}：行内文字最右沿须在列表右沿减去滚动条厚度（${String(bar.thickness ?? 0)}px）以内`).toBeLessThanOrEqual(s.list.right - (bar.thickness ?? 0));
  });
});

const PhoneSchema = z.object({
  headerTop: z.number(), capsuleGapBelow: z.number(), smallInputs: z.array(z.string()), customScrollbars: z.array(z.string()),
});

/** Top bar top, room under the composer capsule, inputs under 16px, and scroll areas with a styled scrollbar. */
async function readPhone(page: Page): Promise<z.infer<typeof PhoneSchema>> {
  await settleFrames(page);
  return inPage(page, `
    const header = conversation().querySelector("header");
    let capsule = document.querySelector('[data-testid="composer-textarea"]');
    while (capsule !== null && !(borderWidths(capsule)[1] > 0 && borderWidths(capsule)[3] > 0)) capsule = capsule.parentElement;
    if (header === null || capsule === null) throw new Error("missing top bar or composer capsule");
    const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"]):not([type="file"]), textarea, select, [contenteditable]:not([contenteditable="false"])'));
    const scrollers = Array.from(document.querySelectorAll("*")).filter((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowY));
    return {
      headerTop: boxOf(header).top, capsuleGapBelow: window.innerHeight - boxOf(capsule).bottom,
      smallInputs: inputs.filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => describe(el) + " " + getComputedStyle(el).fontSize),
      customScrollbars: scrollers.filter((el) => {
        const s = getComputedStyle(el); const bar = getComputedStyle(el, "::-webkit-scrollbar");
        return s.scrollbarWidth !== "auto" || s.scrollbarColor !== "auto" || bar.width !== "auto" || bar.display === "none";
      }).map(describe),
    };
  `, PhoneSchema);
}

/** iOS keyboard opened: the visual viewport shrinks to `height` (window size unchanged) and says so once. */
async function openFakeKeyboard(page: Page, height: number): Promise<void> {
  await page.evaluate(`(() => {
    const vv = window.visualViewport;
    if (vv === null || vv === undefined) throw new Error("no visualViewport");
    for (const [key, value] of [["height", ${String(height)}], ["offsetTop", 0], ["pageTop", 0]]) Object.defineProperty(vv, key, { configurable: true, get: () => value });
    vv.dispatchEvent(new Event("resize"));
  })()`);
  await settleFrames(page);
}

const ComposerSpotSchema = z.object({ top: z.number(), bottom: z.number() });

it("AC-6 iPhone 竖屏 390×844（手指）：无横向滚动；输入框字号 ≥16px（坑 1）；安全区只让一次（坑 3）；键盘开着时又来回复，输入框仍在可见区内（坑 4）；滚动条保留系统默认", async () => {
  await withWideBoard({ devices: [IPHONE], conversation: REAL_TALK }, async ({ page, appendReply }, device) => {
    expectNoSidewaysOverflow(await measureWideLayout(page), device.label);
    const before = await readPhone(page);
    expect.soft(before.smallInputs, `${device.label}：计算字号小于 16px 的输入框`).toEqual([]);
    expect.soft(before.customScrollbars, `${device.label}：被改了滚动条样式的滚动区（手机应保留系统默认）`).toEqual([]);
    await page.evaluate(`(() => { const s = document.documentElement.style; s.setProperty("--space-safe-top", "47px"); s.setProperty("--space-safe-bottom", "34px"); })()`);
    const inset = await readPhone(page);
    expect.soft(Math.abs(inset.headerTop - before.headerTop - 47), `${device.label}：注入顶部安全区 47px 后顶栏下移 ${String(inset.headerTop - before.headerTop)}px（只让一次应为 47）`).toBeLessThanOrEqual(1);
    expect.soft(Math.abs(inset.capsuleGapBelow - before.capsuleGapBelow - 34), `${device.label}：注入底部安全区 34px 后输入框胶囊上移 ${String(inset.capsuleGapBelow - before.capsuleGapBelow)}px（只让一次应为 34）`).toBeLessThanOrEqual(1);
    await press(device, page.getByTestId("composer-textarea"));
    const keyboardTop = 844 - 336;
    await openFakeKeyboard(page, keyboardTop);
    appendReply("WIDE_1122_KEYBOARD 键盘开着时 AI 又回了一段话，列表变长；输入框不能被挤到键盘后面。");
    await page.getByTestId("conversation-view").getByText("WIDE_1122_KEYBOARD").waitFor({ state: "attached", timeout: 8_000 });
    await settleFrames(page);
    const spot = await inPage(page, `const r = document.querySelector('[data-testid="composer-textarea"]').getBoundingClientRect(); return { top: r.top, bottom: r.bottom };`, ComposerSpotSchema);
    expect.soft(spot.bottom, `${device.label}：键盘开着又来回复后，输入框底边须在键盘上沿 ${String(keyboardTop)}px 以上`).toBeLessThanOrEqual(keyboardTop + 1);
    expect.soft(spot.top, `${device.label}：输入框顶边不跑出屏幕上方`).toBeGreaterThanOrEqual(0);
  });
});

function expectTabletSplit(m: WideLayout, column: Box | null, device: BoardDevice): void {
  expect.soft(column?.width ?? 0, `${device.label}：左栏宽（px，不挤）`).toBeGreaterThanOrEqual(300);
  expect.soft(m.stage.width, `${device.label}：右侧面板宽（px，不挤）`).toBeGreaterThanOrEqual(600);
  for (const [what, box] of [["顶栏", m.header], ["对话正文", m.blocks], ["输入框胶囊", m.capsule]] as const) {
    const g = gaps(box, m.stage);
    expect.soft(box.width / m.stage.width, `${device.label}：${what}宽 ${box.width.toFixed(0)}px 占右侧面板（改前 1024 宽约 96%、1180 宽约 89%）`).toBeGreaterThanOrEqual(0.85);
    expect.soft(Math.min(g.left, g.right), `${device.label}：${what}不伸出右侧面板（左 ${g.left.toFixed(1)}、右 ${g.right.toFixed(1)}）`).toBeGreaterThanOrEqual(-1);
    expect.soft(Math.abs(g.left - g.right), `${device.label}：${what}在右侧面板里左右居中（左 ${g.left.toFixed(1)}、右 ${g.right.toFixed(1)}）`).toBeLessThanOrEqual(2);
  }
  expectNoSidewaysOverflow(m, device.label);
}

it("AC-6 iPad 横屏 1024×768 与 1180×820（触屏）：左右分栏不挤、无横向溢出，顶栏 / 正文 / 输入框胶囊不比改前窄（占右侧面板 ≥85%）、左右居中、不伸出", async () => {
  await withWideBoard({ devices: [IPAD_1024, IPAD_1180], conversation: REAL_TALK }, async ({ page }, device) => {
    const column = await readLeftColumnBox(page);
    expect(column, `${device.label}：左栏常开`).not.toBeNull();
    expectTabletSplit(await measureWideLayout(page), column, device);
  });
});
