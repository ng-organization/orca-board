import { z } from "zod";

export const RectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export type Rect = z.infer<typeof RectSchema>;

const ZoomCheckSampleSchema = z.object({
  fontSizePx: z.number(),
  visualViewportScale: z.number(),
  keyboardVisible: z.boolean(),
  composerRect: RectSchema,
  keyboardRect: RectSchema,
});
export type ZoomCheckSample = z.infer<typeof ZoomCheckSampleSchema>;

const MenuItemSampleSchema = z.object({
  label: z.string().min(1),
  rect: RectSchema,
});

const QuoteMenuCheckSampleSchema = z.object({
  menuItems: z.array(MenuItemSampleSchema),
  quoteButtonRect: RectSchema,
  quotePreviewVisibleAfterTap: z.boolean(),
});
export type QuoteMenuCheckSample = z.infer<typeof QuoteMenuCheckSampleSchema>;

export const SampleSchema = z.object({
  zoomCheck: ZoomCheckSampleSchema,
  quoteMenuCheck: QuoteMenuCheckSampleSchema,
});
export type IosCheckSample = z.infer<typeof SampleSchema>;

type CheckStatus = "pass" | "fail";
type PathStatus = "pass" | "fail" | "manual-check" | "skipped";
type ReportStatus = "pass" | "fail" | "skipped";

export interface CheckVerdict {
  readonly id: string;
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

export interface PathOutcome {
  readonly id: string;
  readonly title: string;
  readonly status: PathStatus;
  readonly detail: string;
  readonly screenshot: string | null;
}

export interface ManualCheckItem {
  readonly id: string;
  readonly title: string;
  readonly issues: readonly string[];
  readonly note: string;
}

export interface IosSimReport {
  readonly status: ReportStatus;
  readonly reason: string | null;
  readonly timestamp: string;
  readonly outDir: string;
  readonly checks: readonly CheckVerdict[];
  readonly paths: readonly PathOutcome[];
  readonly manualCheckItems: readonly ManualCheckItem[];
}

export interface LiveZoomInput {
  readonly fontSizePx: number;
  readonly visualViewportScale: number;
  readonly keyboardVisible: boolean;
  readonly composerRect: Rect;
  readonly viewportOffsetTop: number;
  readonly viewportHeight: number;
}

const MIN_COMPOSER_FONT_SIZE_PX = 16;
const MAX_VIEWPORT_SCALE = 1.01;
const KEYBOARD_OVERLAP_TOLERANCE_PX = 1;

export const MANUAL_CHECK_ITEMS: readonly ManualCheckItem[] = [
  {
    id: "home-screen-standalone-100dvh",
    title: "加到主屏幕独立窗口 100dvh 顶底间距与页头是否压状态栏",
    issues: ["#613", "#690"],
    note: "模拟器 Safari 浏览器标签页无法完全复现主屏幕独立窗口的 100dvh 视口行为，需在真机加到主屏幕后人工核对。",
  },
  {
    id: "safe-area-single-layer",
    title: "刘海与底部横条安全区是否只让一次",
    issues: ["#613"],
    note: "核对页头顶部、底部输入框与抽屉底边在竖屏和横屏下有无重复留白。",
  },
  {
    id: "touch-selection-feel",
    title: "手指长按选字、拖动选区手柄与引用点击手感",
    issues: ["#736", "#722"],
    note: "核对真实手指按下时选区不会被清掉，且固定引用条始终可点。",
  },
  {
    id: "background-suspend-reconnect",
    title: "真实手机后台挂起数分钟再切回前台的重连表现",
    issues: ["#720"],
    note: "核对切回前台时能立即重连，不同时弹出持续的黄条与红条。",
  },
];

export function rectsIntersect(a: Rect, b: Rect): boolean {
  const overlapWidth = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const overlapHeight = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return overlapWidth > 0 && overlapHeight > 0;
}

/** Sample-mode zoom verdict (compares composerRect against keyboardRect directly). */
export function evaluateZoomCheck(sample: ZoomCheckSample): CheckVerdict {
  const reasons: string[] = [];
  if (sample.fontSizePx < MIN_COMPOSER_FONT_SIZE_PX) {
    reasons.push(`输入框计算字号 ${String(sample.fontSizePx)}px < ${String(MIN_COMPOSER_FONT_SIZE_PX)}px`);
  }
  if (sample.visualViewportScale > MAX_VIEWPORT_SCALE) {
    reasons.push(`visualViewport.scale ${String(sample.visualViewportScale)} > ${String(MAX_VIEWPORT_SCALE)}`);
  }
  if (!sample.keyboardVisible) {
    reasons.push("未检测到软键盘（XCUIElementTypeKeyboard）");
  }
  const composerBottom = sample.composerRect.y + sample.composerRect.height;
  const keyboardLimit = sample.keyboardRect.y + KEYBOARD_OVERLAP_TOLERANCE_PX;
  if (composerBottom > keyboardLimit) {
    reasons.push(`输入框底边 ${String(composerBottom)} 超过软键盘顶部容差 ${String(keyboardLimit)}`);
  }
  return {
    id: "composer-zoom-check",
    name: "zoomCheck（点输入框弹软键盘不整页放大）",
    status: reasons.length === 0 ? "pass" : "fail",
    detail:
      reasons.length === 0
        ? `字号 ${String(sample.fontSizePx)}px，scale=${String(sample.visualViewportScale)}，输入框底边 ${String(composerBottom)} <= 键盘顶 ${String(keyboardLimit)}`
        : reasons.join("；"),
  };
}

export interface ViewportBoundsInput {
  readonly composerRect: Rect;
  readonly viewportOffsetTop: number;
  readonly viewportHeight: number;
}

export function isComposerVisibleInViewport(input: ViewportBoundsInput): boolean {
  if (input.composerRect.width <= 0 || input.composerRect.height <= 0) {
    return false;
  }
  const top = input.composerRect.y;
  const bottom = input.composerRect.y + input.composerRect.height;
  return (
    top >= input.viewportOffsetTop - KEYBOARD_OVERLAP_TOLERANCE_PX &&
    bottom <= input.viewportOffsetTop + input.viewportHeight + KEYBOARD_OVERLAP_TOLERANCE_PX
  );
}

/**
 * Live-mode zoom verdict: compares composerRect strictly in web CSS pixels
 * against `visualViewport.offsetTop + visualViewport.height` (never mixing
 * DOM coordinates with NATIVE_APP screen points).
 */
export function evaluateLiveZoomCheck(input: LiveZoomInput): CheckVerdict {
  const reasons: string[] = [];
  if (input.fontSizePx < MIN_COMPOSER_FONT_SIZE_PX) {
    reasons.push(`输入框计算字号 ${String(input.fontSizePx)}px < ${String(MIN_COMPOSER_FONT_SIZE_PX)}px`);
  }
  if (input.visualViewportScale > MAX_VIEWPORT_SCALE) {
    reasons.push(`visualViewport.scale ${String(input.visualViewportScale)} > ${String(MAX_VIEWPORT_SCALE)}`);
  }
  if (!input.keyboardVisible) {
    reasons.push("未检测到软键盘（XCUIElementTypeKeyboard）");
  }
  const composerTop = input.composerRect.y;
  const composerBottom = input.composerRect.y + input.composerRect.height;
  const viewportTop = input.viewportOffsetTop - KEYBOARD_OVERLAP_TOLERANCE_PX;
  const viewportBottom = input.viewportOffsetTop + input.viewportHeight + KEYBOARD_OVERLAP_TOLERANCE_PX;
  if (composerTop < viewportTop) {
    reasons.push(`输入框顶边 ${String(composerTop)} 超出可视视口顶 ${String(viewportTop)}`);
  }
  if (composerBottom > viewportBottom) {
    reasons.push(`输入框底边 ${String(composerBottom)} 超过可视视口底 ${String(viewportBottom)}（被键盘或底栏遮挡）`);
  }
  return {
    id: "composer-zoom-check",
    name: "zoomCheck（点输入框弹软键盘不整页放大）",
    status: reasons.length === 0 ? "pass" : "fail",
    detail:
      reasons.length === 0
        ? `字号 ${String(input.fontSizePx)}px，scale=${String(input.visualViewportScale)}，输入框 [${String(composerTop)}, ${String(composerBottom)}] 在可视视口 [${String(input.viewportOffsetTop)}, ${String(input.viewportOffsetTop + input.viewportHeight)}] 内`
        : reasons.join("；"),
  };
}

export function evaluateQuoteMenuCheck(sample: QuoteMenuCheckSample): CheckVerdict {
  const reasons: string[] = [];
  if (sample.menuItems.length === 0) {
    reasons.push("未捕获到系统编辑菜单（XCUIElementTypeMenuItem 为 0 项）");
  }
  const colliding = sample.menuItems
    .filter((item) => rectsIntersect(item.rect, sample.quoteButtonRect))
    .map((item) => item.label);
  if (colliding.length > 0) {
    reasons.push(`系统编辑菜单项与引用按钮矩形相交：${colliding.join("、")}`);
  }
  if (!sample.quotePreviewVisibleAfterTap) {
    reasons.push("点击引用按钮后输入框上方未出现引用预览条");
  }
  return {
    id: "quote-menu-check",
    name: "quoteMenuCheck（系统拷贝菜单出现后引用操作仍可点击）",
    status: reasons.length === 0 ? "pass" : "fail",
    detail:
      reasons.length === 0
        ? `共核对 ${String(sample.menuItems.length)} 个菜单项，与引用按钮零重叠，点击后引用预览条已显示`
        : reasons.join("；"),
  };
}

export function evaluateSample(sample: IosCheckSample, outDir: string): IosSimReport {
  const zoomCheck = evaluateZoomCheck(sample.zoomCheck);
  const quoteMenuCheck = evaluateQuoteMenuCheck(sample.quoteMenuCheck);
  const checks: readonly CheckVerdict[] = [zoomCheck, quoteMenuCheck];
  const allPassed = checks.every((item) => item.status === "pass");
  return {
    status: allPassed ? "pass" : "fail",
    reason: allPassed ? null : checks.filter((c) => c.status === "fail").map((c) => c.detail).join("；"),
    timestamp: new Date().toISOString(),
    outDir,
    checks,
    paths: [
      { id: "composer-zoom", title: "点输入框弹软键盘不整页放大", status: zoomCheck.status, detail: zoomCheck.detail, screenshot: null },
      { id: "quote-menu", title: "长按选字时系统拷贝菜单出现后引用操作仍点得到", status: quoteMenuCheck.status, detail: quoteMenuCheck.detail, screenshot: null },
    ],
    manualCheckItems: MANUAL_CHECK_ITEMS,
  };
}
