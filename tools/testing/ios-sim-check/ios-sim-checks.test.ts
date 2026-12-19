import { describe, expect, it } from "vitest";
import {
  MANUAL_CHECK_ITEMS,
  evaluateQuoteMenuCheck,
  evaluateSample,
  evaluateZoomCheck,
  rectsIntersect,
  type IosCheckSample,
} from "./ios-sim-checks.ts";

const VALID_SAMPLE: IosCheckSample = {
  zoomCheck: {
    fontSizePx: 16,
    visualViewportScale: 1,
    keyboardVisible: true,
    composerRect: { x: 12, y: 340, width: 378, height: 44 },
    keyboardRect: { x: 0, y: 590, width: 402, height: 226 },
  },
  quoteMenuCheck: {
    menuItems: [{ label: "Copy", rect: { x: 20, y: 189, width: 68, height: 44 } }],
    quoteButtonRect: { x: 12, y: 663, width: 120, height: 44 },
    quotePreviewVisibleAfterTap: true,
  },
};

describe("ios-sim-checks 纯判定函数", () => {
  it("rectsIntersect 仅在正面积重叠时返回 true，贴边不相交", () => {
    const a = { x: 10, y: 10, width: 50, height: 40 };
    expect(rectsIntersect(a, { x: 60, y: 10, width: 50, height: 40 })).toBe(false);
    expect(rectsIntersect(a, { x: 10, y: 50, width: 50, height: 40 })).toBe(false);
    expect(rectsIntersect(a, { x: 59, y: 49, width: 50, height: 40 })).toBe(true);
  });

  it("evaluateZoomCheck 对临界值判 pass，对违规项判 fail", () => {
    expect(
      evaluateZoomCheck({
        ...VALID_SAMPLE.zoomCheck,
        fontSizePx: 16,
        visualViewportScale: 1.01,
        composerRect: { x: 12, y: 547, width: 378, height: 44 },
      }).status,
    ).toBe("pass");
    expect(evaluateZoomCheck({ ...VALID_SAMPLE.zoomCheck, fontSizePx: 15.9 }).status).toBe("fail");
    expect(evaluateZoomCheck({ ...VALID_SAMPLE.zoomCheck, visualViewportScale: 1.02 }).status).toBe("fail");
    expect(evaluateZoomCheck({ ...VALID_SAMPLE.zoomCheck, keyboardVisible: false }).status).toBe("fail");
    expect(
      evaluateZoomCheck({
        ...VALID_SAMPLE.zoomCheck,
        composerRect: { x: 12, y: 548, width: 378, height: 44 },
      }).status,
    ).toBe("fail");
  });

  it("evaluateQuoteMenuCheck 检测任意菜单项重叠与预览条缺失", () => {
    expect(evaluateQuoteMenuCheck(VALID_SAMPLE.quoteMenuCheck).status).toBe("pass");
    expect(
      evaluateQuoteMenuCheck({
        ...VALID_SAMPLE.quoteMenuCheck,
        menuItems: [{ label: "Look Up", rect: { x: 100, y: 670, width: 80, height: 44 } }],
      }).status,
    ).toBe("fail");
    expect(
      evaluateQuoteMenuCheck({
        ...VALID_SAMPLE.quoteMenuCheck,
        quotePreviewVisibleAfterTap: false,
      }).status,
    ).toBe("fail");
  });

  it("evaluateSample 汇总状态并保留主屏幕独立窗口 100dvh 核对项", () => {
    const report = evaluateSample(VALID_SAMPLE, "/tmp/demo-out");
    expect(report.status).toBe("pass");
    expect(report.manualCheckItems).toBe(MANUAL_CHECK_ITEMS);
    expect(report.manualCheckItems.some((item) => item.title.includes("100dvh"))).toBe(true);
  });
});
