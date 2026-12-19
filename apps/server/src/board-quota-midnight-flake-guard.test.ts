// #894 验收（预写）：额度页端到端测试（board-quota.e2e.test.ts）按真实时钟算「重置时间」的期望，上海 22:45–24:00 必挂。
// 页面跨天时在时刻前加日期：「12/20 00:15 重置」（日期和时刻之间是真空格，读屏读得开）；
// 但量页面的 probeRow / countVisibleText 先去掉全部空白，文字变成「12/2000:15重置」，
// localClockPattern 生成的 (?<!\d)0?0:15 前面紧挨着日期的数字，就匹配不上。
// 这里把「现在」固定到几个时刻，重新载入 board-quota-data-test-fixture.ts（它载入时取一次现在当基准），
// 用 board-quota.e2e.test.ts 原样的写法拼出期望正则，对着页面在那一刻会显示的文字（同样去掉空白）比：
// 该对上的要对上；错的钟点、错的分钟、错的日期都不能对上。
// 端到端测试里拼期望的写法另有静态检查锁住（见文件末尾），改了那边这里要跟着改、重新过审。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const E2E_FILE = resolve(import.meta.dirname, "board-quota.e2e.test.ts");
const VITEST_CONFIG = resolve(import.meta.dirname, "../../../vitest.config.ts");

/** probeRow / countVisibleText 的比较规则：可见文字去掉全部空白。 */
const stripSpace = (text: string): string => text.replace(/\s+/gu, "");

interface E2eExpectations {
  /** board-quota.e2e.test.ts 里的 resetClock：用满的 #2 那一行、以及单个文字节点都要对上。 */
  readonly resetClock: RegExp;
  /** board-quota.e2e.test.ts 里的 lastKnown：请求受限的 #5 那一行要对上。 */
  readonly lastKnown: RegExp;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

/** 在 `nowIso` 这一刻载入夹具，按端到端测试原样的写法拼出两条期望正则。 */
async function expectationsAt(nowIso: string): Promise<E2eExpectations> {
  vi.setSystemTime(new Date(nowIso));
  vi.resetModules();
  const fixture = await import("./board-quota-data-test-fixture.ts");
  expect(fixture.QUOTA_TIME_ZONE, "页面与期望都按上海时区").toBe("Asia/Shanghai");
  expect(fixture.FULL_RESET_OFFSET_MS, "用满的号在基准后 75 分钟重置").toBe(75 * MIN_MS);
  expect(fixture.LAST_KNOWN_OFFSET_MS, "受限的号上次读到是基准前 2 小时").toBe(-2 * HOUR_MS);
  return {
    resetClock: new RegExp(fixture.localClockPattern(fixture.FULL_RESET_OFFSET_MS), "u"),
    lastKnown: new RegExp(`${fixture.localClockPattern(fixture.LAST_KNOWN_OFFSET_MS)}|2小时前|两小时前`, "u"),
  };
}

/** 手机宽度下用满的 #2 那一行的可见文字（innerText，块之间是换行）。 */
function fullRow(fiveHourReset: string, sevenDayReset: string): string {
  return ["#2", "Pro", "已用满", "5 小时", "100%", fiveHourReset, "7 天", "80%", sevenDayReset].join("\n");
}

/** 请求受限的 #5 那一行的可见文字。 */
function limitedRow(lastKnownLine: string): string {
  return ["#5", "Pro", "查不到 · 请求受限", "额度查询请求过于频繁，请稍后刷新。", lastKnownLine].join("\n");
}

interface ResetCase {
  /** 页面这一刻可能写出的重置文字（都要对上）。 */
  readonly shown: readonly string[];
  /** 错的时刻：钟点、分钟或日期不对（都不能对上）。 */
  readonly wrong: readonly string[];
  /** 同一行里 7 天窗口的重置文字（行里另一个带日期的时刻）。 */
  readonly sevenDay: string;
}

/** 用满的 #2：整行（probeRow）和单个文字节点（countVisibleText）去空白后各比一遍，返回对不上和误配的清单。 */
function resetProblems(re: RegExp, c: ResetCase): readonly string[] {
  const problems: string[] = [];
  for (const line of c.shown) {
    const row = stripSpace(fullRow(line, c.sevenDay));
    if (!re.test(row)) problems.push(`用满的 #2 那一行（probeRow 去空白后）「${row}」对不上 ${String(re)}`);
    if (!re.test(stripSpace(line))) problems.push(`重置时间文字节点（countVisibleText 去空白后）「${stripSpace(line)}」对不上 ${String(re)}`);
  }
  for (const line of c.wrong) {
    const row = stripSpace(fullRow(line, c.sevenDay));
    if (re.test(row)) problems.push(`错的时刻：用满一行「${row}」被 ${String(re)} 误配`);
    if (re.test(stripSpace(line))) problems.push(`错的时刻：文字节点「${stripSpace(line)}」被 ${String(re)} 误配`);
  }
  return problems;
}

/** 受限的 #5：整行去空白后，上次读到的时刻要对上，错的时刻不能对上。 */
function lastKnownProblems(re: RegExp, shown: string, wrong: readonly string[]): readonly string[] {
  const problems: string[] = [];
  const row = stripSpace(limitedRow(shown));
  if (!re.test(row)) problems.push(`受限的 #5 那一行「${row}」对不上 ${String(re)}`);
  for (const line of wrong) {
    const wrongRow = stripSpace(limitedRow(line));
    if (re.test(wrongRow)) problems.push(`错的时刻：受限一行「${wrongRow}」被 ${String(re)} 误配`);
  }
  return problems;
}

it("AC-1：上海 23:00 跑（+75 分钟跨到次日 00:15），页面写「12/20 00:15 重置」，去空白后照样对上，不误配 10:15、01:15 或别的日期", async () => {
  const { resetClock } = await expectationsAt("2026-12-19T15:00:00.000Z");
  expect(resetProblems(resetClock, {
    shown: ["12/20 00:15 重置"],
    wrong: ["12/20 10:15 重置", "12/20 01:15 重置", "12/20 00:16 重置", "12/21 00:15 重置", "12/19 00:15 重置"],
    sevenDay: "12/23 23:00 重置",
  }), "上海 12/19 23:00").toEqual([]);
});

it("AC-1：上海 22:45 跑（+75 分钟正好跨到次日 00:00），页面写「12/20 00:00 重置」，去空白后照样对上，不误配 10:00、00:01", async () => {
  const { resetClock } = await expectationsAt("2026-12-19T14:45:00.000Z");
  expect(resetProblems(resetClock, {
    shown: ["12/20 00:00 重置"],
    wrong: ["12/20 10:00 重置", "12/20 00:01 重置", "12/21 00:00 重置"],
    sevenDay: "12/23 22:45 重置",
  }), "上海 12/19 22:45").toEqual([]);
});

it("AC-1：合并队列 12-19 14:46（UTC）那次挂的原样——页面写「12/20 00:01 重置」，去空白后是「…100%12/2000:01重置…」，要对上", async () => {
  const { resetClock } = await expectationsAt("2026-12-19T14:46:00.000Z");
  expect(resetProblems(resetClock, {
    shown: ["12/20 00:01 重置"],
    wrong: ["12/20 10:01 重置", "12/20 00:10 重置", "12/21 00:01 重置"],
    sevenDay: "12/23 22:46 重置",
  }), "上海 12/19 22:46").toEqual([]);
});

it("AC-1：上海 23:59 载入夹具、页面过了零点才渲染——同一个重置时刻页面可能写「12/20 01:14 重置」也可能写「01:14 重置」，两种都要对上", async () => {
  const { resetClock } = await expectationsAt("2026-12-19T15:59:00.000Z");
  expect(resetProblems(resetClock, {
    shown: ["12/20 01:14 重置", "01:14 重置"],
    wrong: ["12/20 11:14 重置", "11:14 重置", "12/20 01:15 重置", "12/21 01:14 重置"],
    sevenDay: "12/23 23:59 重置",
  }), "上海 12/19 23:59 载入、零点前后渲染").toEqual([]);
});

it("AC-2：上海 01:00 跑（上次读到是前一天 23:00、重置是当天 02:15），两条期望都对上，不误配 13:00、03:00、12:15", async () => {
  const { resetClock, lastKnown } = await expectationsAt("2026-12-19T17:00:00.000Z");
  expect(lastKnownProblems(lastKnown, "上次读到 23:00", ["上次读到 13:00", "上次读到 03:00", "上次读到 23:01"]), "上海 12/20 01:00 · 上次读到").toEqual([]);
  expect(resetProblems(resetClock, {
    shown: ["02:15 重置"],
    wrong: ["12:15 重置", "02:16 重置", "12/21 02:15 重置"],
    sevenDay: "12/24 01:00 重置",
  }), "上海 12/20 01:00 · 重置").toEqual([]);
});

it("AC-2：同一天不跨日（上海 12:00 跑，重置 13:15、上次读到 10:00）照常对上，不误配 03:15、23:15、20:00", async () => {
  const { resetClock, lastKnown } = await expectationsAt("2026-12-19T04:00:00.000Z");
  expect(resetProblems(resetClock, {
    shown: ["13:15 重置"],
    wrong: ["03:15 重置", "23:15 重置", "13:16 重置", "12/20 13:15 重置"],
    sevenDay: "12/23 12:00 重置",
  }), "上海 12/19 12:00 · 重置").toEqual([]);
  expect(lastKnownProblems(lastKnown, "上次读到 10:00", ["上次读到 20:00", "上次读到 01:00", "上次读到 10:01"]), "上海 12/19 12:00 · 上次读到").toEqual([]);
});

// ───────── AC-3：端到端测试本身不许靠放宽来「修」 ─────────

const e2eSource = (): string => readFileSync(E2E_FILE, "utf8");

it("AC-3：端到端测试仍用夹具的 localClockPattern 原样拼期望，用满一行、文字节点、受限一行三处断言都在", () => {
  const source = e2eSource();
  const mustHave: readonly (readonly [RegExp, string])[] = [
    [/new RegExp\(\s*localClockPattern\(\s*FULL_RESET_OFFSET_MS\s*\)\s*,\s*"u"\s*\)/u, "resetClock = new RegExp(localClockPattern(FULL_RESET_OFFSET_MS), \"u\")"],
    [/new RegExp\(\s*`\$\{localClockPattern\(\s*LAST_KNOWN_OFFSET_MS\s*\)\}\|2小时前\|两小时前`\s*,\s*"u"\s*\)/u, "lastKnown = new RegExp(`${localClockPattern(LAST_KNOWN_OFFSET_MS)}|2小时前|两小时前`, \"u\")"],
    [/expect\.soft\(\s*full\.text\b[^;]*\.toMatch\(\s*resetClock\s*\)/u, "用满一行 full.text toMatch(resetClock)"],
    [/countVisibleText\(\s*handle\.page\s*,\s*TITLE\s*,\s*resetClock\s*\)[^;]*\.toBeGreaterThan\(\s*0\s*\)/u, "countVisibleText(…, resetClock) > 0"],
    [/\[\s*\.\.\.ROW\.claude5\s*,\s*lastKnown\s*\]/u, "受限一行 [...ROW.claude5, lastKnown]"],
  ];
  for (const [pattern, what] of mustHave) {
    expect.soft(pattern.test(source), `board-quota.e2e.test.ts 仍有：${what}`).toBe(true);
  }
});

it("AC-3：端到端测试不加重试、不跳过、不放宽时限", () => {
  const source = e2eSource();
  const forbidden: readonly (readonly [RegExp, string])[] = [
    [/\.(?:skip|only|todo|fails|concurrent)\b/u, ".skip / .only / .todo / .fails / .concurrent"],
    [/\b(?:skipIf|runIf)\b/u, "skipIf / runIf"],
    [/\bretry\s*:|\.retry\(/u, "retry"],
    [/\brepeats\s*:/u, "repeats"],
    [/\b(?:testTimeout|hookTimeout)\b|vi\.setConfig\(/u, "testTimeout / hookTimeout / vi.setConfig"],
    [/\b(?:it|test)\(\s*(?:"[^"]*"|`[^`]*`)\s*,\s*\{/u, "it(名字, { 选项 }, …)"],
    [/\}\s*,\s*\d[\d_]*\s*\)\s*;/u, "it(名字, fn, 超时毫秒)"],
  ];
  for (const [pattern, what] of forbidden) {
    expect.soft(source.match(pattern)?.[0] ?? "", `board-quota.e2e.test.ts 不许出现 ${what}`).toBe("");
  }
  const timeouts = [...source.matchAll(/\btimeout\s*:\s*([\d_]+)/gu)].map((m) => Number((m[1] ?? "").replaceAll("_", "")));
  expect.soft(timeouts.length, "端到端测试里的等待时限还在").toBeGreaterThan(0);
  expect.soft(timeouts.filter((ms) => ![3_000, 5_000, 8_000].includes(ms)), "等待时限只用原有的 3 / 5 / 8 秒，不新增、不调大").toEqual([]);
  const config = readFileSync(VITEST_CONFIG, "utf8");
  expect.soft(/\bretry\s*:\s*0\s*,/u.test(config), "vitest.config.ts 仍是 retry: 0").toBe(true);
  expect.soft(/name:\s*"e2e"[\s\S]*?testTimeout:\s*20_000\s*,/u.test(config), "e2e 这一组仍是 testTimeout: 20_000").toBe(true);
});
