import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  collectArrays,
  collectFns,
  hasFn,
  joinToks,
  lineAt,
  listE2eFiles,
  loadGraph,
  matchBr,
  num,
  parseNumFor,
  parseTestCall,
  scanHeavySweeps,
  splitArgs,
  tokenize,
  unq,
  type Hit,
  type Mod,
} from "./board-composer-review-sweep-guard-scanner-test-fixture.ts";

// #719 验收测试：守住 board-composer-review 扫宽 e2e 覆盖范围、默认超时与零重试，并挡住高密度逐宽交互扫宽。
const [SERVER_SRC_DIR, MAX_HEAVY_WIDTHS] = [resolve(import.meta.dirname, ".."), 30];
const [REVIEW_E2E_PATH, VITEST_CONFIG_PATH] = [join(SERVER_SRC_DIR, "board-composer-review.e2e.test.ts"), resolve(SERVER_SRC_DIR, "../../..", "vitest.config.ts")];

function scanTimeoutRetry(file: string, src: string): readonly Hit[] {
  const toks = tokenize(src);
  const badKey = (open: number, close: number): string | null => {
    for (let i = open + 1, d = 0; i < close; i += 1) {
      const t = toks[i]?.t ?? "";
      if (t === "{" || t === "(" || t === "[") d += 1;
      else if (t === "}" || t === ")" || t === "]") d -= 1;
      else if (d === 0 && /^(?:timeout|testTimeout|hookTimeout|retry)$/u.test(t) && toks[i + 1]?.t === ":") return t;
    }
    return null;
  };
  return toks.flatMap((tok, i) => {
    const call = parseTestCall(toks, i);
    if (call === null) return [];
    const [args, line] = [splitArgs(toks, call.open + 1, call.close), lineAt(src, tok.pos)];
    if (call.kind === "hook") return args.length >= 2 ? [{ file, line, count: 1, detail: `${tok.t} 自定义超时` }] : [];
    const optHits = args.flatMap(([s]) => { const k = toks[s]?.t === "{" ? badKey(s, matchBr(toks, s)) : null; return k !== null ? [{ file, line, count: 1, detail: `选项对象含 ${k}` }] : []; });
    const third = args[2];
    return call.kind === "test" && third !== undefined && toks[third[0]]?.t !== "{" && !hasFn(toks, third[0], third[1]) ? [...optHits, { file, line, count: 1, detail: `第三参数自定义超时 ${toks[third[0]]?.t ?? ""}` }] : optHits;
  });
}

function checkVitestConfig(src: string): readonly string[] {
  const toks = tokenize(src);
  const rootRetry = /\bretry : (\d[\d_]*)/u.exec(joinToks(toks, 0, toks.length));
  let open = toks.findIndex((x, i) => x.t === "name" && toks[i + 1]?.t === ":" && toks[i + 2]?.k === "str" && unq(toks[i + 2]?.t ?? "") === "e2e");
  for (let d = 0; open >= 0; open -= 1) { if (toks[open]?.t === "}") d += 1; else if (toks[open]?.t === "{" && d === 0) break; else if (toks[open]?.t === "{") d -= 1; }
  const block = open >= 0 ? joinToks(toks, open + 1, matchBr(toks, open)) : "";
  const [e2eTimeout, e2eRetry] = [/\btestTimeout : (\d[\d_]*)/u.exec(block), /\bretry : (\d[\d_]*)/u.exec(block)];
  return [...(rootRetry !== null && num(rootRetry[1] ?? "-1") === 0 ? [] : ["vitest.config.ts 顶层 retry 应为 0"]), ...(e2eTimeout !== null && num(e2eTimeout[1] ?? "-1") === 20_000 ? [] : ["vitest.config.ts e2e testTimeout 应为 20_000"]), ...(e2eRetry === null || num(e2eRetry[1] ?? "-1") === 0 ? [] : ["vitest.config.ts e2e retry 应为 0"])];
}

function checkReviewCoverage(): readonly string[] {
  const mods = loadGraph(SERVER_SRC_DIR, REVIEW_E2E_PATH);
  const entry = mods.get(REVIEW_E2E_PATH);
  if (entry === undefined) return ["缺少 board-composer-review.e2e.test.ts"];
  const [entryCode, allCode] = [joinToks(entry.toks, 0, entry.toks.length), [...mods.values()].map((m) => joinToks(m.toks, 0, m.toks.length)).join("\n")];
  const hasCart = /["']zh-CN["'][\s\S]*["']en["']|["']en["'][\s\S]*["']zh-CN["']/u.test(entryCode) && /["']t_long["'][\s\S]*["']t_short["']|["']t_short["'][\s\S]*["']t_long["']/u.test(entryCode);
  const issues = ([["zh-CN", "t_long"], ["zh-CN", "t_short"], ["en", "t_long"], ["en", "t_short"]] as const).filter(([loc, ag]) => !new RegExp(`["']${loc}["'][^;]{0,160}["']${ag}["']|["']${ag}["'][^;]{0,160}["']${loc}["']`, "u").test(entryCode) && !(/\b(?:for|each)\b/u.test(entryCode) && hasCart)).map(([loc, ag]) => `缺少扫宽场景 (${loc}, ${ag})`);
  const ws = [...new Set([...mods.values()].flatMap((m) => [...[...m.arrs.values()].flatMap((a) => a.vals), ...m.toks.flatMap((x, i) => (x.t === "for" && m.toks[i + 1]?.t === "(" ? (parseNumFor(joinToks(m.toks, i + 2, matchBr(m.toks, i + 1)))?.vals ?? []) : []))]).filter((v) => v >= 200 && v <= 2000))];
  const inR = (lo: number, hi: number): boolean => ws.some((w) => w >= lo && w <= hi);
  const sweepCode = [...mods.entries()].map(([f, m]) => joinToks(tokenize(f === REVIEW_E2E_PATH ? m.src.replace(/async function verifyStopConfirmEscAndHint[\s\S]*?^\}/mu, "") : m.src), 0, m.toks.length)).join("\n");
  const checks: readonly (readonly [boolean, string])[] = [
    [allCode.includes("t_long") && allCode.includes("t_short") && allCode.includes("ai") && allCode.includes("labels"), "缺少长名带标签或短名 ai 终端定义"],
    [ws.includes(320) && ws.includes(1600) && ws.includes(360) && ws.includes(390) && inR(750, 767) && inR(768, 780) && inR(1010, 1023) && inR(1024, 1040), "扫宽未完整覆盖 320–1600px 边界、360/390px 及 768/1024px 断点两侧"],
    [sweepCode.includes("stop-confirm-dialog") && /\. left\b[\s\S]*\. right\b[\s\S]*\. top\b[\s\S]*\. bottom\b/u.test(sweepCode) && sweepCode.includes("stop-confirm-button") && sweepCode.includes("stop-cancel-button"), "缺少弹窗及确认/取消两键在视口与弹窗内的几何检查"],
    [sweepCode.includes("conversation-view") && /Math \. abs \(/u.test(sweepCode), "缺少页头高度差 ≤1px 检查"],
    [sweepCode.includes("stop-agent-button") && /\. click \(/u.test(sweepCode) && /\. press \( ["']Escape["'] \)/u.test(sweepCode), "缺少点击叫停打开与 Escape 关闭交互"],
  ];
  return [...issues, ...checks.filter(([ok]) => !ok).map(([, msg]) => msg)];
}

it("[AC-1] board-composer-review.e2e.test.ts 保留 4 组扫宽场景、320–1600px 关键范围、3 项核心几何检查及点击/Escape 交互", () => { expect(checkReviewCoverage()).toEqual([]); });
it("[AC-2] vitest.config.ts 保持 e2e 20_000ms 超时与 0 重试，且 e2e 测试不传入自定义超时或 retry", () => {
  expect(checkVitestConfig(readFileSync(VITEST_CONFIG_PATH, "utf8"))).toEqual([]);
  const files = listE2eFiles(SERVER_SRC_DIR);
  expect(files.length).toBeGreaterThan(0);
  expect(files.flatMap((p) => scanTimeoutRetry(relative(SERVER_SRC_DIR, p), readFileSync(p, "utf8")))).toEqual([]);
});
it("[AC-3] apps/server/src 下全部 e2e 测试及辅助文件不得在单条测试里对 ≥30 个宽度逐次执行 setViewportSize + 点击/按键开关交互", () => {
  const [files, cache] = [listE2eFiles(SERVER_SRC_DIR), new Map<string, Mod>()];
  expect(files.length).toBeGreaterThan(0);
  const hits = files.flatMap((p) => scanHeavySweeps(relative(SERVER_SRC_DIR, p), loadGraph(SERVER_SRC_DIR, p, cache), p, MAX_HEAVY_WIDTHS));
  expect(hits, hits.map((h) => `${h.file}:${String(h.line)} 单条测试累计 ${String(h.count)} 宽逐宽执行 setViewportSize + 开关交互：${h.detail}`).join("\n")).toEqual([]);
});
it("[AC-2][AC-3] 守卫自检：挡住高密度逐宽交互与超时/重试覆盖，同时放行开窗后批量测宽、缩减断点、分测试拆分等合理改法", () => {
  const mkMod = (src: string): Mod => { const toks = tokenize(src); const arrs = collectArrays(toks); return { src, toks, arrs, fns: collectFns(toks, arrs), deps: [] }; };
  const mk = (e: string, h = ""): ReadonlyMap<string, Mod> => new Map([["e", mkMod(e)], ...(h === "" ? [] : [["h", mkMod(h)] as const])]);
  const [badH, badCross] = ['export async function sweep(page, widths) { for (const w of widths) { await page.setViewportSize({ width: w, height: 844 }); await page.getByTestId("stop").click(); await page.keyboard.press("Escape"); } }', 'const W = [...Array(129).keys()].map((i) => 320 + i * 10); it("bad", async () => { await sweep(page, W); });'];
  expect(scanHeavySweeps("bad.e2e.test.ts", mk(badCross, badH), "e", MAX_HEAVY_WIDTHS).map((h) => h.count)).toEqual([129]);
  expect(scanHeavySweeps("bad-for.e2e.test.ts", mk('it("b", async () => { for (let w = 320; w <= 1600; w += 10) { await page.setViewportSize({ width: w, height: 844 }); await stopBtn.click(); await page.keyboard.press("Escape"); } });'), "e", MAX_HEAVY_WIDTHS).map((h) => h.count)).toEqual([129]);
  expect(scanHeavySweeps("good-batch.e2e.test.ts", mk(badCross, 'export async function sweep(page, widths) { for (const w of widths) { await page.setViewportSize({ width: w, height: 844 }); await readBefore(page); } await stopBtn.click(); for (const w of widths) { await page.setViewportSize({ width: w, height: 844 }); await readAfter(page); } await page.keyboard.press("Escape"); }'), "e", MAX_HEAVY_WIDTHS)).toEqual([]);
  expect(scanHeavySweeps("good-reduced.e2e.test.ts", mk('const W = [320, 360, 390, 767, 768, 1023, 1024, 1600]; it("ok", async () => { await sweep(page, W); });', badH), "e", MAX_HEAVY_WIDTHS)).toEqual([]);
  expect(scanHeavySweeps("good-sliced.e2e.test.ts", mk('const W = [...Array(129).keys()].map((i) => 320 + i * 10); it("p1", async () => { await sweep(page, W.slice(0, 25)); }); it("p2", async () => { await sweep(page, W.slice(25, 50)); });', badH), "e", MAX_HEAVY_WIDTHS)).toEqual([]);
  expect(scanTimeoutRetry("t.e2e.test.ts", 'it("a", async () => {}, 60_000); it("b", { timeout: 60_000 }, async () => {}); it("c", { retry: 2 }, async () => {});')).toHaveLength(3);
  expect(scanTimeoutRetry("t.e2e.test.ts", 'it("ok", async () => { await expect.poll(() => ok(), { timeout: 2_000 }).toBe(true); });')).toEqual([]);
});
