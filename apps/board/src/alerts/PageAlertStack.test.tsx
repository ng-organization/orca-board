// @vitest-environment happy-dom
// 顶部提醒条「多个 AI 有事」那一行，不管几个等你、几个出错都该成立的规则：
// - 手机宽度（<1024）：屏幕上只剩不为零的个数（先等你、后出错），读屏名字和鼠标悬停是同一句完整的话；
// - 电脑宽度（>=1024）：屏幕上照旧显示整句，读屏名字和鼠标悬停也是同一句完整的话。
// 期望的整句在这里照词典写成字面，不跟实现用同一段拼法。
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { PageAlertStack } from "./PageAlertStack.tsx";

const noop = (): void => undefined;
const COUNTS = [0, 1, 2, 3, 12] as const;
const PAIRS = COUNTS.flatMap((waiting) => COUNTS.map((error) => ({ waiting, error }))).filter(({ waiting, error }) => waiting + error >= 2);

const SENTENCES: Readonly<Record<Locale, (waiting: number, error: number) => string>> = {
  "zh-CN": (waiting, error) => {
    if (waiting === 0) return `${String(error)} 个 AI 出错`;
    return `${String(waiting)} 个 AI 等你${error > 0 ? ` · ${String(error)} 个出错` : ""}`;
  },
  en: (waiting, error) => {
    const ais = (count: number): string => `${String(count)} ${count === 1 ? "AI" : "AIs"}`;
    if (waiting === 0) return `${ais(error)} Error`;
    return `${ais(waiting)} Waiting${error > 0 ? ` · ${String(error)} Error` : ""}`;
  },
};

const STATUS_WORDS: Readonly<Record<Locale, Readonly<Record<"waiting" | "error", string>>>> = {
  "zh-CN": { waiting: "等你", error: "出错" },
  en: { waiting: "Waiting", error: "Error" },
};

const originalInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

function setViewportWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: undefined });
}

afterEach(() => {
  cleanup();
  if (originalInnerWidth !== undefined) Object.defineProperty(window, "innerWidth", originalInnerWidth);
  if (originalMatchMedia !== undefined) Object.defineProperty(window, "matchMedia", originalMatchMedia);
});

it.each(["zh-CN", "en"] as const)("手机宽度（390px，%s）：任意个数，屏幕上只写不为零的个数，读屏和悬停都是同一句整话", (locale) => {
  setViewportWidth(390);
  for (const { waiting, error } of PAIRS) {
    render(
      <PageAlertStack
        locale={locale}
        summary={{ kind: "multiple", waitingCount: waiting, errorCount: error }}
        pushDeliveryAlerts={[]}
        showEnablePushPrompt={false}
        showDeniedPushHint={false}
        canReenableOnThisDevice={() => false}
        onOpenAlertAgent={noop}
        onDismissSummary={noop}
        onDismissPushDeliveryAlert={noop}
        onRequestPushPermission={noop}
      />,
    );
    const open = screen.getByTestId("page-alert-summary-open");
    const when = `${String(waiting)} 个等你、${String(error)} 个出错`;
    const shown = [...open.querySelectorAll("[data-summary-status]")].map((el) => [el.getAttribute("data-summary-status"), el.textContent]);
    const expected = [["waiting", waiting], ["error", error]].filter(([, count]) => count !== 0).map(([status, count]) => [status, String(count)]);
    expect(shown, `${when}：各自的个数`).toEqual(expected);
    expect(open.textContent, `${when}：除了个数没有别的字`).toBe(expected.map(([, count]) => count).join(""));
    const sentence = SENTENCES[locale](waiting, error);
    expect(open.getAttribute("aria-label"), `${when}：读屏念整句`).toBe(sentence);
    expect(open.getAttribute("title"), `${when}：悬停看得到整句`).toBe(sentence);
    cleanup();
  }
});

it.each(["zh-CN", "en"] as const)("电脑宽度（1280px，%s）：任意个数，屏幕上照旧显示整句，读屏和悬停都是同一句整话", (locale) => {
  setViewportWidth(1280);
  for (const { waiting, error } of PAIRS) {
    render(
      <PageAlertStack
        locale={locale}
        summary={{ kind: "multiple", waitingCount: waiting, errorCount: error }}
        pushDeliveryAlerts={[]}
        showEnablePushPrompt={false}
        showDeniedPushHint={false}
        canReenableOnThisDevice={() => false}
        onOpenAlertAgent={noop}
        onDismissSummary={noop}
        onDismissPushDeliveryAlert={noop}
        onRequestPushPermission={noop}
      />,
    );
    const open = screen.getByTestId("page-alert-summary-open");
    const when = `${String(waiting)} 个等你、${String(error)} 个出错`;
    const sentence = SENTENCES[locale](waiting, error);
    const shown = [...open.querySelectorAll("[data-summary-status]")].map((el) => [el.getAttribute("data-summary-status"), el.textContent]);
    const expected = (["waiting", "error"] as const)
      .filter((status) => (status === "waiting" ? waiting : error) > 0)
      .map((status) => [status, STATUS_WORDS[locale][status]]);
    expect(shown, `${when}：状态词`).toEqual(expected);
    expect(open.textContent, `${when}：屏幕上显示整句`).toBe(sentence);
    expect(open.getAttribute("aria-label"), `${when}：读屏念整句`).toBe(sentence);
    expect(open.getAttribute("title"), `${when}：悬停看得到整句`).toBe(sentence);
    cleanup();
  }
});
