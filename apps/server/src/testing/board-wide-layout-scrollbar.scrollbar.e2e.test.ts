import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  SCROLL_AREAS, drawingOf, focusAreaAtTop, readScrollbar, type RawScrollbarLook, type ScrollArea, type ScrollbarDrawing,
} from "./board-wide-layout-scrollbar-measure-test-fixture.ts";
import { DESKTOP_1260, withWideBoard } from "./board-wide-layout-scrollbar-test-fixture.ts";

// #1122 预写验收测试（滚动条部分）：AC-3 静止隐藏、悬停 / 滚动显现、停下消失；AC-4 滚轮、键盘照常能滚。
// 1260×740 电脑、鼠标（精细指针、能悬停）。只看外部表现：滚动条会用什么样式画（厚度、滑块和轨道是否透明），
// 不认实现用了什么属性名。共享的无头浏览器带 --hide-scrollbars，滚动条不画也点不到：读法与缘由见测量夹具；
// 真拖动滑块列在「真机核对项」里。
const NAMES: Readonly<Record<ScrollArea, string>> = { list: "左侧对话列表", conversation: "右侧对话滚动区" };
const MAX_THIN_PX = 8;
const IDLE_DEADLINE_MS = 1_800;
/** A spot on the board's outer padding: inside neither scroll area. */
const OUTSIDE = { x: 2, y: 2 } as const;

async function look(page: Page, which: ScrollArea): Promise<{ readonly raw: RawScrollbarLook; readonly bar: ScrollbarDrawing }> {
  const raw = await readScrollbar(page, which);
  return { raw, bar: drawingOf(raw) };
}

async function overflowingArea(page: Page, which: ScrollArea): Promise<RawScrollbarLook> {
  const raw = await readScrollbar(page, which);
  expect(raw.scrollHeight - raw.clientHeight, `${NAMES[which]}要明显纵向溢出（scrollHeight ${String(raw.scrollHeight)} / clientHeight ${String(raw.clientHeight)}）`).toBeGreaterThan(200);
  return raw;
}

/** Mouse outside both areas, and no scroll in `which` for 2s: the area is at rest. */
async function settleAtRest(page: Page, which: ScrollArea): Promise<void> {
  await page.mouse.move(OUTSIDE.x, OUTSIDE.y);
  await expect.poll(async () => (await readScrollbar(page, which)).sinceScrollMs, { message: `${NAMES[which]}停滚 2s`, timeout: 5_000, interval: 250 }).toBeGreaterThanOrEqual(2_000);
}

/** Waits up to 1s for the thumb to turn `want` (shown / clear); returns whether it is shown at the end. */
async function thumbBecomes(page: Page, which: ScrollArea, want: boolean): Promise<boolean> {
  const deadline = Date.now() + 1_000;
  let shown = (await look(page, which)).bar.thumbVisible;
  while (shown !== want && Date.now() < deadline) {
    await page.evaluate("new Promise((resolve) => requestAnimationFrame(resolve))");
    shown = (await look(page, which)).bar.thumbVisible;
  }
  return shown;
}

/** Wheel distance that can actually scroll the area from where it is now (up when past the middle). */
const wheelDelta = (raw: RawScrollbarLook): number => (raw.scrollTop > (raw.scrollHeight - raw.clientHeight) / 2 ? -300 : 300);

interface Sample { readonly since: number; readonly scrollTop: number; readonly raw: RawScrollbarLook; readonly bar: ScrollbarDrawing }

/** Scrolls by wheel, moves the mouse out at once, then samples the scrollbar every ~100ms until 2.2s after the last scroll. */
async function scrollAndWatch(page: Page, which: ScrollArea): Promise<{ readonly before: number; readonly samples: readonly Sample[] }> {
  const start = await readScrollbar(page, which);
  await page.mouse.move(start.center.x, start.center.y);
  await page.mouse.wheel(0, wheelDelta(start));
  await page.mouse.move(OUTSIDE.x, OUTSIDE.y);
  const samples: Sample[] = [];
  for (let i = 0; i < 60; i += 1) {
    const sampleStart = await page.evaluate(() => performance.now());
    const now = await look(page, which);
    samples.push({ since: Math.round(now.raw.sinceScrollMs), scrollTop: now.raw.scrollTop, ...now });
    if (now.raw.scrollTop !== start.scrollTop && now.raw.sinceScrollMs >= 2_200) break;
    await page.waitForFunction((prev) => performance.now() - prev >= 100, sampleStart);
  }
  return { before: start.scrollTop, samples };
}

const restText = (bar: ScrollbarDrawing): string =>
  bar.thickness === null ? "系统默认滚动条（厚度由平台定、静止常显）" : `厚 ${String(bar.thickness)}px、滑块${bar.thumbVisible ? "可见" : "透明"}、轨道${bar.trackVisible ? "可见" : "透明"}（${bar.channel}）`;

it.each(SCROLL_AREAS)("AC-3 %s：静止且鼠标不在上面时轨道与滑块透明、厚度 ≤8px；鼠标移入滑块显现、移出恢复透明；滚动时显现、停滚 1.8s 内恢复透明；显隐切换内容宽度不跳（≤1px）", async (which) => {
  await withWideBoard({ devices: [DESKTOP_1260] }, async ({ page }) => {
    const name = NAMES[which];
    await overflowingArea(page, which);
    await settleAtRest(page, which);
    const rest = await look(page, which);
    expect.soft(rest.bar.thickness, `${name}静止：${restText(rest.bar)}，应为 ≤${String(MAX_THIN_PX)}px 的细条`).not.toBeNull();
    expect.soft(rest.bar.thickness ?? Infinity, `${name}静止：滚动条厚度（px）`).toBeLessThanOrEqual(MAX_THIN_PX);
    expect.soft(rest.bar.thumbVisible, `${name}静止：滑块应透明（${restText(rest.bar)}）`).toBe(false);
    expect.soft(rest.bar.trackVisible, `${name}静止：轨道应透明（${restText(rest.bar)}）`).toBe(false);

    await page.mouse.move(rest.raw.center.x, rest.raw.center.y);
    expect.soft(await thumbBecomes(page, which, true), `${name}鼠标移入后滑块应显现`).toBe(true);
    const hover = await look(page, which);
    await page.mouse.move(OUTSIDE.x, OUTSIDE.y);
    expect.soft(await thumbBecomes(page, which, false), `${name}鼠标移出后滑块应恢复透明`).toBe(false);

    await settleAtRest(page, which);
    const watched = await scrollAndWatch(page, which);
    const trail = watched.samples.map((s) => `${String(s.since)}ms:${s.bar.thumbVisible ? "显" : "隐"}`).join(" ");
    const moving = watched.samples.find((s) => s.scrollTop !== watched.before);
    expect(moving, `${name}滚轮没滚动（scrollTop 一直是 ${String(watched.before)}）`).toBeDefined();
    expect.soft(moving?.bar.thumbVisible, `${name}滚动中（鼠标已移到外面）滑块应显现；采样（距上次滚动）：${trail}`).toBe(true);
    const late = watched.samples.filter((s) => s.since >= IDLE_DEADLINE_MS);
    expect.soft(late.length, `${name}要采到停滚 ${String(IDLE_DEADLINE_MS)}ms 之后的样本；采样：${trail}`).toBeGreaterThan(0);
    expect.soft(late.filter((s) => s.bar.thumbVisible).map((s) => s.since), `${name}停滚 ${String(IDLE_DEADLINE_MS)}ms 后仍显现的采样；全部采样：${trail}`).toEqual([]);

    for (const [state, other] of [["悬停", hover], ["滚动中", moving ?? rest]] as const) {
      expect.soft(Math.abs((other.bar.thickness ?? 0) - (rest.bar.thickness ?? 0)), `${name}${state}与静止的滚动条厚度差（静止 ${String(rest.bar.thickness)}、${state} ${String(other.bar.thickness)}）`).toBeLessThanOrEqual(1);
      expect.soft(Math.abs(other.raw.clientWidth - rest.raw.clientWidth), `${name}${state}与静止的可用宽度差（px）`).toBeLessThanOrEqual(1);
      expect.soft(Math.abs(other.raw.firstChildWidth - rest.raw.firstChildWidth), `${name}${state}与静止的内容宽度差（px）`).toBeLessThanOrEqual(1);
    }
  });
});

const scrollTopOf = (page: Page, which: ScrollArea): Promise<number> => readScrollbar(page, which).then((r) => r.scrollTop);

/** Puts the area at its top with keyboard focus, then presses `keys` one by one; each must scroll it further down. */
async function keyboardScroll(page: Page, which: ScrollArea, keys: readonly string[]): Promise<readonly number[]> {
  await focusAreaAtTop(page, which);
  const tops: number[] = [await scrollTopOf(page, which)];
  for (const key of keys) {
    await page.keyboard.press(key);
    const previous = tops[tops.length - 1] ?? 0;
    await expect.poll(() => scrollTopOf(page, which), { message: `${NAMES[which]}按 ${key} 后 scrollTop 应从 ${String(previous)} 增加`, timeout: 2_000 }).toBeGreaterThan(previous);
    tops.push(await scrollTopOf(page, which));
  }
  return tops;
}

it.each(SCROLL_AREAS)("AC-4 %s：鼠标滚轮能滚；聚焦后键盘 PageDown、ArrowDown 能滚；滑块显现时有可拖的厚度（>0）、区域仍可滚动且接收指针", async (which) => {
  await withWideBoard({ devices: [DESKTOP_1260] }, async ({ page }) => {
    const name = NAMES[which];
    const start = await overflowingArea(page, which);
    await page.mouse.move(start.center.x, start.center.y);
    await page.mouse.wheel(0, wheelDelta(start));
    await expect.poll(async () => Math.abs((await scrollTopOf(page, which)) - start.scrollTop), { message: `${name}滚轮后 scrollTop 的变化（px）`, timeout: 2_000 }).toBeGreaterThanOrEqual(40);

    const tops = await keyboardScroll(page, which, ["PageDown", "ArrowDown"]);
    expect(tops.length, `${name}键盘滚动的 scrollTop 记录：${tops.join(" → ")}`).toBe(3);

    await page.mouse.move(start.center.x, start.center.y);
    expect.soft(await thumbBecomes(page, which, true), `${name}鼠标移入后滑块应显现（才能去拖）`).toBe(true);
    const shown = await look(page, which);
    expect.soft(shown.bar.thickness ?? 1, `${name}显现时滚动条厚度（px，0 = 被去掉了，拖不到）`).toBeGreaterThan(0);
    expect.soft(shown.raw.overflowY, `${name}显现时 overflow-y`).toMatch(/^(auto|scroll)$/u);
    expect.soft(shown.raw.pointerEvents, `${name}显现时 pointer-events（none 时滚动条拖不动）`).not.toBe("none");
  });
});
