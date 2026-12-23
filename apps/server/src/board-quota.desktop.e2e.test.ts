import { afterAll, beforeAll, expect, it } from "vitest";
import { routeQuotaPayload } from "./board-quota-data-test-fixture.ts";
import { measureBottomNav, probeRow, type NavMetrics } from "./board-quota-measure-test-fixture.ts";
import {
  QUOTA_DESKTOP, quotaHeading, quotaRefreshButton, quotaRoot, startQuotaBoard,
  type QuotaBoard, type QuotaResponder,
} from "./board-quota-test-fixture.ts";
import { openBoardPage } from "./testing/board-open-page-test-fixture.ts";

// #771 验收测试（#738 额度页 5/5），电脑 1280×800、用鼠标：
// 验收 1（左栏点「额度」进页并高亮，左栏底行 5 入口单行无溢出）、验收 3（点「刷新」发 refresh=true、刷新中禁用；
// 单个程序刷新失败且 stale: true 时页头下出温和提示、保留旧数据，别的程序照常）。
// 刷新那条在浏览器里拦下 GET /quota：第一次回正常数据，refresh=true 那次先扣住、再回「Claude Code 过期（rate_limited，
// 8 分钟前的数据）+ agy 正常 + Codex 未配置」。

const TITLE = "额度";
const NAV = /^(看板底部入口|Board navigation)$/u;
const REFRESH = /刷新|冷却|秒/u;
const ZH_ENTRIES = ["设备", "工单", "CI", "额度", "中/EN"];
const CLAUDE_SHORT_NAMES: Readonly<Record<number, string>> = { 1: "主力", 3: "备用" };
const FIRST_ROW = ["#1 · 主力", "24%", "13%"];
const LAST_CLAUDE_ROW = ["#8", "52%", "34%"];
const AGY_ROW = ["#2", "5%", "18%"];

let board: QuotaBoard | null = null;

beforeAll(async () => {
  board = await startQuotaBoard({
    personAlias: "王小明（工具别名）",
    claudeShortNames: { "主力": "1", "备用": "3" },
    agyShortNames: { "Gemini 主号（夜班）": "1" },
  });
});

afterAll(async () => {
  await board?.close();
});

function liveBoard(): QuotaBoard {
  if (board === null) throw new Error("quota board was not started");
  return board;
}

function expectSingleRow(nav: NavMetrics): void {
  expect.soft(nav.right - nav.left, "前提：电脑左栏底行在 320px 宽的左栏里").toBeLessThanOrEqual(320.5);
  expect.soft(nav.buttons.map((b) => b.text), "左栏底行依次为「设备 · 工单 · CI · 额度 · 中/EN」").toEqual(ZH_ENTRIES);
  expect.soft(nav.scrollWidth, `左栏底行没有横向溢出（clientWidth ${String(nav.clientWidth)}）`).toBeLessThanOrEqual(nav.clientWidth);
  const tops = nav.buttons.map((b) => b.top);
  expect.soft(Math.max(...tops) - Math.min(...tops), "5 个入口排成一行").toBeLessThanOrEqual(1);
  for (const b of nav.buttons) {
    expect.soft(b.textLines, `「${b.text}」文字不折成多行`).toBe(1);
    expect.soft(b.scrollWidth, `「${b.text}」文字没被截`).toBeLessThanOrEqual(b.clientWidth);
    expect.soft(b.left, `「${b.text}」左边在底行里`).toBeGreaterThanOrEqual(nav.left - 0.5);
    expect.soft(b.right, `「${b.text}」右边在底行里`).toBeLessThanOrEqual(nav.right + 0.5);
  }
}

it("#771 验收 1（电脑 1280×800 鼠标）：左栏点「额度」进入额度页并高亮，左栏底行 5 入口单行无溢出", async () => {
  const handle = await liveBoard().openPage({ viewport: QUOTA_DESKTOP, touch: false });
  const { page } = handle;
  try {
    await openBoardPage(page, "quota", { entryMs: null });
    await quotaHeading(page, TITLE).waitFor({ state: "visible", timeout: 5_000 });
    const nav = await measureBottomNav(page, NAV);
    expectSingleRow(nav);
    const quota = nav.buttons.find((b) => b.text === TITLE);
    const devices = nav.buttons.find((b) => b.text === "设备");
    const marked = quota?.pressed === "true" || quota?.current === "page" || quota?.current === "true";
    expect.soft(marked, "「额度」入口标成选中（aria-pressed / aria-current）").toBe(true);
    expect(quota?.look, "「额度」入口高亮，和没选中的「设备」看起来不同").not.toBe(devices?.look);
  } finally {
    await handle.close();
  }
});

it("#771 验收 3（电脑鼠标）：点「刷新」发 refresh=true、刷新中禁用；Claude Code 刷新失败且 stale 时页头下出温和提示、保留旧数据，agy 照常", async () => {
  const held = Promise.withResolvers<null>();
  const respond: QuotaResponder = async (refresh) => {
    const nowMs = Date.now();
    if (!refresh) return routeQuotaPayload({ nowMs, nextManualRefreshAt: null, claudeShortNames: CLAUDE_SHORT_NAMES });
    await held.promise;
    return routeQuotaPayload({ nowMs, nextManualRefreshAt: null, claudeShortNames: CLAUDE_SHORT_NAMES, staleClaude: true });
  };
  const handle = await liveBoard().openPage({ viewport: QUOTA_DESKTOP, touch: false, respond });
  const { page } = handle;
  try {
    await openBoardPage(page, "quota", { entryMs: null });
    await quotaHeading(page, TITLE).waitFor({ state: "visible", timeout: 5_000 });
    await expect.poll(async () => (await probeRow(page, TITLE, FIRST_ROW)).found, { message: "额度页列出第一次的数据", timeout: 5_000 }).toBe(true);
    const refresh = quotaRefreshButton(quotaRoot(page, TITLE), REFRESH);
    await refresh.click();
    await expect.poll(() => handle.quotaRequests().filter(Boolean).length, { message: "点「刷新」发出 refresh=true", timeout: 5_000 }).toBe(1);
    await expect.poll(() => refresh.isDisabled(), { message: "刷新中按钮禁用", timeout: 3_000 }).toBe(true);
    await expect.poll(() => refresh.innerText(), { message: "刷新中按钮写「刷新中」", timeout: 3_000 }).toMatch(/刷新中/u);

    held.resolve(null);
    await expect.poll(async () => (await probeRow(page, TITLE, [/失败/u])).found, { message: "Claude Code 刷新失败时出降级提示", timeout: 5_000 }).toBe(true);
    const notice = await probeRow(page, TITLE, [/失败/u]);
    const first = await probeRow(page, TITLE, FIRST_ROW);
    expect.soft(notice.text, "降级提示是单独一条，不把账号行包进去").not.toContain("#1·主力");
    expect.soft(notice.top, "降级提示在页头下面").toBeGreaterThanOrEqual(notice.headerBottom - 1);
    expect.soft(notice.bottom, "降级提示在旧数据上面、不盖住账号行").toBeLessThanOrEqual(first.top + 1);
    expect.soft(notice.coral, "降级提示是温和的提示，不用珊瑚红报错色").toBe(0);
    expect.soft(await page.getByTestId("error-banner").isVisible(), "不弹看板报错红条").toBe(false);
    expect.soft(first.found, "Claude Code 保留旧数据（#1 · 主力 24% / 13%）").toBe(true);
    expect.soft((await probeRow(page, TITLE, LAST_CLAUDE_ROW)).found, "Claude Code 旧数据整组都在（#8）").toBe(true);
    const agy = await probeRow(page, TITLE, AGY_ROW);
    expect(agy.found, "agy 照常显示（#2 5% / 18%）").toBe(true);
  } finally {
    held.resolve(null);
    await handle.close();
  }
});
