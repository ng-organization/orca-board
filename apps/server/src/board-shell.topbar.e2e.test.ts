import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  boxOf,
  firstInMainArea,
  readLeftColumnBox,
  withShellBoard,
  type Box,
  type ShellTerminal,
} from "./board-shell-test-fixture.ts";
import { switchBoardLocale } from "./testing/board-open-page-test-fixture.ts";

// #641 改写自 #398 验收第 3 条：全局顶栏与连接状态小标退场后，列表顶部放「对话」与等待数摘要，
// 列表底部放「设备」与「中/EN」入口；宽屏均位于常驻左栏内，窄屏分列满屏列表上下；中英文按钮平时背景透明且可切语言。
const TERMINALS: readonly ShellTerminal[] = [
  { address: "t1", name: "alpha-waiting", project: "alpha-repo", status: "blocked" },
  { address: "t2", name: "alpha-working", project: "alpha-repo", status: "working" },
  { address: "t3", name: "beta-idle", project: "beta-repo", status: "idle" },
];

type Lang = "zh-CN" | "en";
const LIST_HEADING: Readonly<Record<Lang, string>> = { "zh-CN": "对话", en: "Conversations" };

function shellEntryItems(page: Page, lang: Lang): Readonly<Record<string, Locator>> {
  const header = page.getByTestId("sidebar-header").filter({ visible: true });
  const bottom = page.getByTestId("sidebar-bottom-entries").filter({ visible: true });
  return {
    列表标题: header.getByText(LIST_HEADING[lang], { exact: true }),
    等待数: header.getByTestId("waiting-count"),
    设备按钮: bottom.getByTestId("devices-open-button"),
    中英文按钮: bottom.getByTestId("locale-toggle"),
  };
}

async function readEntryBoxes(page: Page, lang: Lang): Promise<ReadonlyMap<string, Box>> {
  const boxes = new Map<string, Box>();
  for (const [label, locator] of Object.entries(shellEntryItems(page, lang))) {
    await locator.waitFor({ state: "visible", timeout: 3_000 });
    boxes.set(label, await boxOf(locator));
  }
  return boxes;
}

async function expectEntriesInLeftColumn(page: Page, lang: Lang): Promise<void> {
  expect(await page.locator(".board-header").count(), `1280×800 ${lang}：无全局 .board-header`).toBe(0);
  expect(await page.getByTestId("connection-status").count(), `1280×800 ${lang}：无连接状态小标`).toBe(0);
  const column = await readLeftColumnBox(page);
  expect(column, `1280×800 ${lang}：左栏在`).not.toBeNull();
  if (column === null) throw new Error("unreachable");
  expect(column.top, `1280×800 ${lang}：左栏上方无横跨主区的顶栏`).toBeLessThanOrEqual(24);
  const boxes = await readEntryBoxes(page, lang);
  for (const [label, box] of boxes) {
    expect(box.left, `1280×800 ${lang}：${label}左沿在左栏内`).toBeGreaterThanOrEqual(column.left - 0.5);
    expect(box.right, `1280×800 ${lang}：${label}右沿在左栏内`).toBeLessThanOrEqual(column.right + 0.5);
    expect(box.top, `1280×800 ${lang}：${label}上沿在左栏内`).toBeGreaterThanOrEqual(column.top - 0.5);
    expect(box.bottom, `1280×800 ${lang}：${label}下沿在左栏内`).toBeLessThanOrEqual(column.bottom + 0.5);
  }
  const devices = boxes.get("设备按钮");
  const locale = boxes.get("中英文按钮");
  if (devices !== undefined && locale !== undefined) {
    expect(Math.max(devices.top, locale.top), `1280×800 ${lang}：底部两入口同行`).toBeLessThan(Math.min(devices.bottom, locale.bottom));
  }
}

async function expectEntriesFramingMobileList(page: Page, lang: Lang): Promise<void> {
  expect(await page.locator(".board-header").count(), `390×844 ${lang}：无全局 .board-header`).toBe(0);
  expect(await page.getByTestId("connection-status").count(), `390×844 ${lang}：无连接状态小标`).toBe(0);
  const boxes = await readEntryBoxes(page, lang);
  const content = await boxOf(await firstInMainArea(page, page.getByTestId("project-list")));
  for (const [label, box] of boxes) {
    expect(box.left, `390×844 ${lang}：${label}不伸出窗口左边`).toBeGreaterThanOrEqual(-0.5);
    expect(box.right, `390×844 ${lang}：${label}不伸出窗口右边`).toBeLessThanOrEqual(390.5);
  }
  const titleBox = boxes.get("列表标题");
  const devices = boxes.get("设备按钮");
  const locale = boxes.get("中英文按钮");
  if (titleBox !== undefined) {
    expect(titleBox.bottom, `390×844 ${lang}：列表标题在项目列表上方`).toBeLessThanOrEqual(content.top + 0.5);
  }
  if (devices !== undefined && locale !== undefined) {
    expect(Math.max(devices.top, locale.top), `390×844 ${lang}：底部两入口在同一行`).toBeLessThan(Math.min(devices.bottom, locale.bottom));
    expect(devices.top, `390×844 ${lang}：设备入口在列表下方底栏`).toBeGreaterThanOrEqual(content.bottom - 0.5);
  }
}

async function readLocaleButtonAlpha(page: Page): Promise<number> {
  const color = z.string().parse(await page.evaluate(`(() => {
    const shown = [...document.querySelectorAll('[data-testid="locale-toggle"]')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    if (shown.length !== 1) throw new Error("expected exactly one visible locale button, found " + shown.length);
    return getComputedStyle(shown[0]).backgroundColor;
  })()`));
  const parts = (/^rgba?\(([^)]*)\)$/u.exec(color)?.[1] ?? "").split(/[\s,/]+/u).filter((p) => p.length > 0);
  return parts.length === 4 ? Number(parts[3]) : 1;
}

async function expectLocaleSwitchesToEnglish(page: Page, size: string): Promise<void> {
  await switchBoardLocale(page);
  await expect.poll(() => page.evaluate("document.documentElement.lang"), { message: `${size}：点中英文按钮后界面换成英文`, timeout: 3_000 }).toBe("en");
  const header = page.getByTestId("sidebar-header").filter({ visible: true });
  await header.getByText(LIST_HEADING.en, { exact: true }).waitFor({ state: "visible", timeout: 3_000 });
  expect(await header.getByText(LIST_HEADING["zh-CN"], { exact: true }).count(), `${size}：中文列表标题已换掉`).toBe(0);
}

it("#641 列表头与底部入口（宽屏）：1280×800 无全局顶栏，列表标题与底部入口均在左栏内，中英文按钮平时透明且可切语言", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    const page = await openBoard({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
    await expectEntriesInLeftColumn(page, "zh-CN");
    expect(await readLocaleButtonAlpha(page), "1280×800：中英文按钮平时背景透明").toBe(0);
    await expectLocaleSwitchesToEnglish(page, "1280×800");
    await expectEntriesInLeftColumn(page, "en");
  });
});

it("#641 列表头与底部入口（窄屏）：390×844 无全局顶栏，列表顶标题与底部同行入口完整在视口内，中英文按钮平时透明且可切语言", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    const page = await openBoard({ viewport: { width: 390, height: 844 }, locale: "zh-CN" });
    await expectEntriesFramingMobileList(page, "zh-CN");
    expect(await readLocaleButtonAlpha(page), "390×844：中英文按钮平时背景透明").toBe(0);
    await expectLocaleSwitchesToEnglish(page, "390×844");
    await expectEntriesFramingMobileList(page, "en");
  });
});
