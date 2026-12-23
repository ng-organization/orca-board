// @vitest-environment happy-dom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarBottomEntries, type BottomNavEntry } from "./SidebarBottomEntries.tsx";

// 底栏只留文字（标准 1），语言键照旧（标准 4）。排得下排不下由真浏览器测试量，这里不管。

const LOCALE_KEY = "locale-toggle";

const LANGUAGES = [
  { locale: "zh-CN", navName: "看板底部入口", localeKeyName: "切换界面语言", labels: ["设备", "工单", "CI", "额度", "中/EN"] },
  { locale: "en", navName: "Board navigation", localeKeyName: "Switch display language", labels: ["Devices", "Issues", "CI", "Quota", "EN/ZH"] },
] as const;

const ENTRIES = [
  { entry: "devices", testId: "devices-open-button", opens: "onOpenDevices" },
  { entry: "issues", testId: "issues-open-button", opens: "onOpenIssues" },
  { entry: "ci", testId: "ci-open-button", opens: "onOpenCi" },
  { entry: "quota", testId: "quota-open-button", opens: "onOpenQuota" },
] as const;

function renderNav(language: (typeof LANGUAGES)[number], activeEntry: BottomNavEntry | null = null) {
  const calls: string[] = [];
  const record = (name: string) => vi.fn(() => { calls.push(name); });
  render(
    <SidebarBottomEntries
      locale={language.locale}
      activeEntry={activeEntry}
      onOpenDevices={record("onOpenDevices")}
      onOpenIssues={record("onOpenIssues")}
      onOpenCi={record("onOpenCi")}
      onOpenQuota={record("onOpenQuota")}
      onToggleLocale={record("onToggleLocale")}
    />,
  );
  return { nav: screen.getByRole("navigation", { name: language.navName }), calls };
}

afterEach(cleanup);

describe.each(LANGUAGES)("底栏（$locale）", (language) => {
  it("标准 1：底栏里没有任何图标，每个按钮只有文字", () => {
    const { nav } = renderNav(language);
    expect(nav.querySelectorAll("svg, img, picture, canvas, [role='img']"), "底栏里的图标").toHaveLength(0);
  });

  it("标准 1：入口的文字、顺序和 data-testid 不变", () => {
    const { nav } = renderNav(language);
    const buttons = within(nav).getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual(language.labels);
    expect(buttons.map((button) => button.dataset["testid"])).toEqual([...ENTRIES.map(({ testId }) => testId), LOCALE_KEY]);
  });

  it.each([null, ...ENTRIES.map(({ entry }) => entry)])("标准 1：当前页是 %s 时只有对应的入口是选中状态", (active) => {
    renderNav(language, active);
    const pressed = ENTRIES.map(({ testId }) => screen.getByTestId(testId).getAttribute("aria-pressed"));
    expect(pressed).toEqual(ENTRIES.map(({ entry }) => String(entry === active)));
  });

  it("标准 1：点每个入口只触发它自己的跳转", async () => {
    const { calls } = renderNav(language);
    for (const { testId } of ENTRIES) await userEvent.click(screen.getByTestId(testId));
    expect(calls).toEqual(ENTRIES.map(({ opens }) => opens));
  });

  it("标准 4：语言键的文字和名称不变，点了只切换语言", async () => {
    const { nav, calls } = renderNav(language);
    const localeKey = within(nav).getByRole("button", { name: language.localeKeyName });
    expect(localeKey.textContent).toBe(language.labels[4]);
    await userEvent.click(localeKey);
    expect(calls).toEqual(["onToggleLocale"]);
  });
});
