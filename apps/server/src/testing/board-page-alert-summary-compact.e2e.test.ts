import { t } from "@orca-board/i18n";
import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  contrastRatio,
  hueAndSaturation,
  overlaps,
  type Box,
  type Rgba,
} from "./board-page-alert-summary-page-test-fixture.ts";
import {
  DESKTOP,
  IPHONE,
  withSummaryBoard,
  type SceneNames,
  type SummaryBoard,
  type SummaryDevice,
} from "./board-page-alert-summary-test-fixture.ts";
import { aiSays, ownerSays, type ClaudeRecord } from "./board-wide-layout-scrollbar-test-fixture.ts";

// #1613 真浏览器预写验收测试：手机提醒条只写图标加数字、两个按钮都到 44×44、热区不重叠、颜色不变、电脑宽度不变坏。
// - 必红：
//   1. 屏幕上只看得见图标加数字（3、1），看不到「个 AI 等你」整句；读屏仍能读到现成整句；
//   2. 关闭钮和打开区的可点范围都到 44×44（390×844 与 320×568 两个触屏宽度）。
// - 守住的（现在绿、改完还得绿）：
//   3. 点打开区、点关闭钮各自照旧做原来的事，两个热区不重叠；
//   4. 颜色不变（第 85 条：等你琥珀、出错红）；电脑 1280×800 不换行、不被切断。

const LONG_NAMES: SceneNames = {
  viewed: "对接助手-长对话名称用于检查窄屏提醒条不遮挡正文标题",
  w1: "样式回归工人-超长标题-macbook-pro-office-remote-node-01",
  w2: "接口联调工人-超长标题-workstation-linux-ci-runner-alpha",
  w3: "手机回归工人-超长标题-test-host-long-machine-name-beta",
  e1: "发布值守工人-超长标题-build-server-long-machine-name-gamma",
};

const MOBILE_320: SummaryDevice = {
  touch: true,
  context: {
    viewport: { width: 320, height: 568 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
    locale: "zh-CN",
  },
};

const TOUCH_DEVICES: readonly { readonly label: string; readonly device: SummaryDevice }[] = [
  { label: "390×844 触屏", device: IPHONE },
  { label: "320×568 触屏", device: MOBILE_320 },
];

const LAST_LINE_MARK = "最新回复最后一行";
const MIN_HIT_PX = 44;
const WAIT = { timeout: 8_000, interval: 100 } as const;

const BoxWithSizeSchema = z.object({
  top: z.number(),
  bottom: z.number(),
  left: z.number(),
  right: z.number(),
  width: z.number(),
  height: z.number(),
});
const RgbaSchema = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const CompactSnapshotSchema = z.object({
  cardBox: BoxWithSizeSchema,
  openBox: BoxWithSizeSchema,
  dismissBox: BoxWithSizeSchema,
  visibleText: z.string(),
  accessibleText: z.string(),
  dismissAriaLabel: z.string(),
  hasWaitingIcon: z.boolean(),
  hasErrorIcon: z.boolean(),
  waitingColor: RgbaSchema.nullable(),
  errorColor: RgbaSchema.nullable(),
  cardBg: RgbaSchema,
  pageBg: RgbaSchema,
  borderColor: RgbaSchema,
  textLines: z.number(),
  clipped: z.boolean(),
  horizontalOverflow: z.boolean(),
});
type CompactSnapshot = z.infer<typeof CompactSnapshotSchema>;

const READ_COMPACT_SCRIPT = `(() => {
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const rgba = (css) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  };
  const seenBg = (el) => {
    const layers = [];
    for (let n = el; n !== null; n = n.parentElement) {
      const c = rgba(getComputedStyle(n).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 0.99) break;
    }
    let out = [255, 255, 255];
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      const [r, g, b, a] = layers[i];
      out = [r * a + out[0] * (1 - a), g * a + out[1] * (1 - a), b * a + out[2] * (1 - a)];
    }
    return [...out, 1];
  };
  const toBox = (r) => ({ top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height });
  const isVisuallyHidden = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return true;
    if (cs.clipPath && cs.clipPath.includes("inset(50%)")) return true;
    const r = el.getBoundingClientRect();
    return r.width <= 1.5 && r.height <= 1.5 && (cs.overflow === "hidden" || cs.overflow === "clip");
  };
  const collectText = (root, skipVisuallyHidden) => {
    const parts = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      const raw = n.data.trim();
      if (!raw) continue;
      let skip = false;
      for (let el = n.parentElement; el !== null && el !== root; el = el.parentElement) {
        if (el.getAttribute("aria-hidden") === "true") { skip = true; break; }
        if (skipVisuallyHidden && isVisuallyHidden(el)) { skip = true; break; }
      }
      if (!skip) parts.push(raw);
    }
    return parts.join(" ");
  };
  const lineCount = (root) => {
    const tops = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      if (!n.data.trim()) continue;
      let skip = false;
      for (let el = n.parentElement; el !== null && el !== root; el = el.parentElement) {
        if (el.getAttribute("aria-hidden") === "true" || isVisuallyHidden(el)) { skip = true; break; }
      }
      if (skip) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) {
        if (r.width < 1 || r.height < 1) continue;
        if (!tops.some((t) => Math.abs(t - r.top) < 3)) tops.push(r.top);
      }
    }
    return tops.length;
  };
  const card = [...document.querySelectorAll('[data-testid="page-alert-summary"]')].find((el) => el.getBoundingClientRect().height > 0);
  if (!card) return null;
  const openBtn = card.querySelector('[data-testid="page-alert-summary-open"]');
  const dismissBtn = card.querySelector('[data-testid="page-alert-summary-dismiss"]');
  if (!openBtn || !dismissBtn) return null;
  const cardRect = card.getBoundingClientRect();
  const openRect = openBtn.getBoundingClientRect();
  const dismissRect = dismissBtn.getBoundingClientRect();
  const waitIcon = card.querySelector('.status-dot--waiting');
  const errIcon = card.querySelector('.status-dot--error');
  const waitRect = waitIcon ? waitIcon.getBoundingClientRect() : null;
  const errRect = errIcon ? errIcon.getBoundingClientRect() : null;
  const ariaLabel = (openBtn.getAttribute("aria-label") || "").trim();
  const cardCs = getComputedStyle(card);
  const region = card.closest('[role="region"]') || card;
  return {
    cardBox: toBox(cardRect),
    openBox: toBox(openRect),
    dismissBox: toBox(dismissRect),
    visibleText: collectText(openBtn, true),
    accessibleText: ariaLabel || collectText(openBtn, false),
    dismissAriaLabel: (dismissBtn.getAttribute("aria-label") || "").trim(),
    hasWaitingIcon: waitRect !== null && waitRect.width > 0 && waitRect.height > 0,
    hasErrorIcon: errRect !== null && errRect.width > 0 && errRect.height > 0,
    waitingColor: waitIcon ? rgba(getComputedStyle(waitIcon).color) : null,
    errorColor: errIcon ? rgba(getComputedStyle(errIcon).color) : null,
    cardBg: seenBg(card),
    pageBg: seenBg(region.parentElement || region),
    borderColor: rgba(cardCs.borderTopColor),
    textLines: lineCount(openBtn),
    clipped: openRect.left < cardRect.left - 1 || dismissRect.right > cardRect.right + 1 || cardRect.right > innerWidth + 1,
    horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
  };
})()`;

function conversationRecords(): readonly ClaudeRecord[] {
  return [
    ownerSays(1, "核对手机提醒条改版后的热区尺寸与紧凑文字。"),
    aiSays(2, `已记下要检查的几项：热区 44×44、图标加数字、读屏整句、颜色不变。${LAST_LINE_MARK}。`),
  ];
}

async function fireFourAlerts(board: SummaryBoard): Promise<void> {
  for (const key of ["w1", "w2", "w3", "e1"] as const) {
    await board.fire(key);
  }
  await expect
    .poll(() => board.page.getByTestId("page-alert-summary").filter({ visible: true }).count(), {
      message: "顶部显示一行提醒摘要",
      ...WAIT,
    })
    .toBe(1);
}

async function readSnapshot(page: Page): Promise<CompactSnapshot> {
  const raw: unknown = await page.evaluate(READ_COMPACT_SCRIPT);
  return CompactSnapshotSchema.parse(raw);
}

function isAmberHue(color: Rgba): boolean {
  const { hue, saturation } = hueAndSaturation(color);
  return hue >= 25 && hue <= 60 && saturation >= 0.4;
}

function isRedHue(color: Rgba): boolean {
  const { hue, saturation } = hueAndSaturation(color);
  return (hue <= 20 || hue >= 340) && saturation >= 0.4;
}

async function withFourAlerts(
  device: SummaryDevice,
  body: (snap: CompactSnapshot, board: SummaryBoard) => Promise<void> | void,
): Promise<void> {
  await withSummaryBoard(
    { device, scheme: "dark", names: LONG_NAMES, conversation: conversationRecords(), lastText: LAST_LINE_MARK },
    async (board) => {
      await fireFourAlerts(board);
      const snap = await readSnapshot(board.page);
      await body(snap, board);
    },
  );
}

function toBox(rect: { top: number; bottom: number; left: number; right: number }): Box {
  return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
}

describe.each(TOUCH_DEVICES)("手机提醒条（$label）", ({ label, device }) => {
  it(`必红（${label}）：关闭钮和打开区可点范围都到 44×44`, async () => {
    expect.hasAssertions();
    await withFourAlerts(device, (snap) => {
      expect(snap.openBox.width, "打开区宽度 >= 44px").toBeGreaterThanOrEqual(MIN_HIT_PX);
      expect(snap.openBox.height, "打开区高度 >= 44px").toBeGreaterThanOrEqual(MIN_HIT_PX);
      expect(snap.dismissBox.width, "关闭钮宽度 >= 44px").toBeGreaterThanOrEqual(MIN_HIT_PX);
      expect(snap.dismissBox.height, "关闭钮高度 >= 44px").toBeGreaterThanOrEqual(MIN_HIT_PX);
    });
  });

  it(`必红（${label}）：屏幕上只有图标加数字，读屏仍能读到现成整句`, async () => {
    expect.hasAssertions();
    await withFourAlerts(device, (snap) => {
      expect(snap.hasWaitingIcon, "显示等你图标").toBe(true);
      expect(snap.hasErrorIcon, "显示出错图标").toBe(true);
      expect(snap.visibleText, "屏幕上保留数字 3 和 1").toMatch(/3.*1/u);
      expect(snap.visibleText, "屏幕上不出现整句中文或英文").not.toMatch(/[\p{Script=Han}A-Za-z]/u);
      expect(snap.accessibleText, "读屏包含 lead 整句前缀").toContain(t("zh-CN", "board.page_alert_summary_lead", { count: 3 }).trim());
      expect(snap.accessibleText, "读屏包含等你状态词").toContain(t("zh-CN", "board.status_waiting"));
      expect(snap.accessibleText, "读屏包含 more 分段").toContain(t("zh-CN", "board.page_alert_summary_more", { count: 1 }).trim());
      expect(snap.accessibleText, "读屏包含出错状态词").toContain(t("zh-CN", "board.status_error"));
    });
  });

  it(`守住（${label}）：两个热区不重叠，不横向溢出，轻触打开区拉出列表、轻触关闭钮收起提醒`, async () => {
    expect.hasAssertions();
    await withFourAlerts(device, async (snap, board) => {
      expect(overlaps(toBox(snap.openBox), toBox(snap.dismissBox)), "打开区和关闭钮热区不重叠").toBe(false);
      expect(snap.horizontalOverflow, "页面无横向溢出").toBe(false);
      expect(snap.dismissAriaLabel, "关闭钮有读屏名字").toBe(t("zh-CN", "board.page_alert_dismiss_aria"));

      await board.press(board.page.getByTestId("page-alert-summary-open").filter({ visible: true }));
      await expect
        .poll(() => board.page.getByRole("dialog").filter({ visible: true }).getByTestId("project-list").count(), {
          message: "轻触打开区拉出对话列表抽屉",
          ...WAIT,
        })
        .toBe(1);

      await board.page.keyboard.press("Escape");
      await board.press(board.page.getByTestId("page-alert-summary-dismiss").filter({ visible: true }));
      await expect
        .poll(() => board.page.getByTestId("page-alert-summary").filter({ visible: true }).count(), {
          message: "轻触关闭钮收起提醒条",
          ...WAIT,
        })
        .toBe(0);
    });
  });
});

it("守住（桌面 1280×800）：颜色不变（等你琥珀、出错红），不换行、不被切断、不重叠，点击照常生效", async () => {
  expect.hasAssertions();
  await withFourAlerts(DESKTOP, async (snap, board) => {
    expect(contrastRatio(snap.cardBg, snap.pageBg), "卡片底色与页面底色同体系").toBeLessThanOrEqual(1.6);
    expect(contrastRatio(snap.borderColor, snap.cardBg), "卡片边框保持浅边框").toBeLessThanOrEqual(3);
    expect(snap.waitingColor !== null && isAmberHue(snap.waitingColor), "等你图标保持琥珀色（第 85 条）").toBe(true);
    expect(snap.errorColor !== null && isRedHue(snap.errorColor), "出错图标保持红色（第 85 条）").toBe(true);
    expect(snap.textLines, "电脑宽度下文字只占一行").toBe(1);
    expect(snap.clipped, "电脑宽度下不被切断").toBe(false);
    expect(snap.horizontalOverflow, "电脑宽度下无横向溢出").toBe(false);
    expect(overlaps(toBox(snap.openBox), toBox(snap.dismissBox)), "电脑宽度下两个热区不重叠").toBe(false);

    await board.press(board.page.getByTestId("page-alert-summary-open").filter({ visible: true }));
    expect(
      await board.page.getByTestId("conversation-view").filter({ visible: true }).first().innerText(),
      "点打开区不跳走当前对话",
    ).toContain(LONG_NAMES.viewed);

    await board.press(board.page.getByTestId("page-alert-summary-dismiss").filter({ visible: true }));
    await expect
      .poll(() => board.page.getByTestId("page-alert-summary").filter({ visible: true }).count(), {
        message: "点关闭钮收起提醒条",
        ...WAIT,
      })
      .toBe(0);
  });
});
