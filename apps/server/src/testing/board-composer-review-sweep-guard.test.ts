import { relative, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  collectArrays, collectFns, listE2eFiles, loadGraph, scanHeavySweeps, tokenize, type Mod,
} from "./board-composer-review-sweep-guard-scanner-test-fixture.ts";

// #719 验收测试：挡住 e2e 里高密度的逐宽交互扫宽。
const [SERVER_SRC_DIR, MAX_HEAVY_WIDTHS] = [resolve(import.meta.dirname, ".."), 30];

it("[AC-3] apps/server/src 下全部 e2e 测试及辅助文件不得在单条测试里对 ≥30 个宽度逐次执行 setViewportSize + 点击/按键开关交互", () => {
  const [files, cache] = [listE2eFiles(SERVER_SRC_DIR), new Map<string, Mod>()];
  expect(files.length).toBeGreaterThan(0);
  const hits = files.flatMap((p) => scanHeavySweeps(relative(SERVER_SRC_DIR, p), loadGraph(SERVER_SRC_DIR, p, cache), p, MAX_HEAVY_WIDTHS));
  expect(hits, hits.map((h) => `${h.file}:${String(h.line)} 单条测试累计 ${String(h.count)} 宽逐宽执行 setViewportSize + 开关交互：${h.detail}`).join("\n")).toEqual([]);
});
it("[AC-3] 守卫自检：挡住高密度逐宽交互，同时放行开窗后批量测宽、缩减断点、分测试拆分等合理改法", () => {
  const mkMod = (src: string): Mod => { const toks = tokenize(src); const arrs = collectArrays(toks); return { src, toks, arrs, fns: collectFns(toks, arrs), deps: [] }; };
  const mk = (e: string, h = ""): ReadonlyMap<string, Mod> => new Map([["e", mkMod(e)], ...(h === "" ? [] : [["h", mkMod(h)] as const])]);
  const [badH, badCross] = ['export async function sweep(page, widths) { for (const w of widths) { await page.setViewportSize({ width: w, height: 844 }); await page.getByTestId("stop").click(); await page.keyboard.press("Escape"); } }', 'const W = [...Array(129).keys()].map((i) => 320 + i * 10); it("bad", async () => { await sweep(page, W); });'];
  expect(scanHeavySweeps("bad.e2e.test.ts", mk(badCross, badH), "e", MAX_HEAVY_WIDTHS).map((h) => h.count)).toEqual([129]);
  expect(scanHeavySweeps("bad-for.e2e.test.ts", mk('it("b", async () => { for (let w = 320; w <= 1600; w += 10) { await page.setViewportSize({ width: w, height: 844 }); await stopBtn.click(); await page.keyboard.press("Escape"); } });'), "e", MAX_HEAVY_WIDTHS).map((h) => h.count)).toEqual([129]);
  expect(scanHeavySweeps("good-batch.e2e.test.ts", mk(badCross, 'export async function sweep(page, widths) { for (const w of widths) { await page.setViewportSize({ width: w, height: 844 }); await readBefore(page); } await stopBtn.click(); for (const w of widths) { await page.setViewportSize({ width: w, height: 844 }); await readAfter(page); } await page.keyboard.press("Escape"); }'), "e", MAX_HEAVY_WIDTHS)).toEqual([]);
  expect(scanHeavySweeps("good-reduced.e2e.test.ts", mk('const W = [320, 360, 390, 767, 768, 1023, 1024, 1600]; it("ok", async () => { await sweep(page, W); });', badH), "e", MAX_HEAVY_WIDTHS)).toEqual([]);
  expect(scanHeavySweeps("good-sliced.e2e.test.ts", mk('const W = [...Array(129).keys()].map((i) => 320 + i * 10); it("p1", async () => { await sweep(page, W.slice(0, 25)); }); it("p2", async () => { await sweep(page, W.slice(25, 50)); });', badH), "e", MAX_HEAVY_WIDTHS)).toEqual([]);
});
