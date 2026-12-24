// 验收测试：看板左栏在头一小时写「等后台：在跑什么、多久」、不标停住，满一小时标停住（决定第 141 条），页面上看得见的样子。
// 真后台 + 预打包看板；场景与等待对象见 board-stalled-test-fixture.ts。时长按后台时钟算。
// 桌面 1280×800 用鼠标；iPhone 390×844、hasTouch，全程 .tap()。只认页面上的字、行属性和横向溢出。
// 留给真机核对：iPhone 主屏幕独立窗口里抽屉与状态栏 / 安全区的间距（iphone-pitfalls.md 第 2、3 条）。
import type { Page } from "playwright-core";
import { afterEach, expect, it } from "vitest";
import {
  NO_OVERFLOW, readOverflow, readRows, type RowFacts, type RowScope,
} from "./board-activity-waiting-1125-rows-test-fixture.ts";
import { openDesktopSidebar, openPhoneDrawer } from "./board-activity-waiting-1125-test-fixture.ts";
import { bootStalledScene, spawnWaitCommand, stopStalledScenes } from "./board-stalled-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { MIN, NOW, claudeAt, type WatchdogRig } from "./watchdog-1168-test-fixture.ts";
import { claude, doneClaude, parkedScreen, silentClaude, sleeper, spawnTree } from "./watchdog-parked-wait-test-fixture.ts";

afterEach(stopStalledScenes);

const TASK = "Run the full test suite";
const NAMES: Readonly<Record<string, string>> = {
  t1: "后台跑测试的工人", t2: "负责：接口压缩", t3: "正常工人", t4: "停住工人", t5: "手下工人", t6: "排队跑检查的工人", t7: "挂着后台等的工人",
};
/** 左栏里三种「自己后台有东西在跑」的行：后台记录、等待命令、挂着后台等候。 */
const WAITING_ROWS = { t1: TASK, t6: "orca-heavy", t7: "" } as const;
/** 后台时钟比 NOW 晚 20 秒：行上的时长稳定落在整分钟上。 */
const CLOCK_LEAD_MS = 20_000;

const VIEWS = {
  desktop: { viewport: { width: 1280, height: 800 }, hasTouch: false, scope: "sidebar", open: openDesktopSidebar },
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, scope: "drawer", open: openPhoneDrawer },
} as const;
type View = keyof typeof VIEWS;

/** 后台类的行都从 `minutes` 分钟前起没有新输出；t4 同样静默但什么都没在跑；t2 在等手下 t5。 */
async function bootScene(distDir: string, minutes: number): Promise<WatchdogRig> {
  const parked = await spawnTree(claude(sleeper));
  const named = (address: string) => ({ name: NAMES[address] ?? address });
  const rig = await bootStalledScene({
    boardDistDir: distDir,
    terminals: [
      silentClaude("t1", null, minutes, { ...named("t1"), records: { b1x: { state: "working", app: "claude-code", title: TASK } } }),
      silentClaude("t2", null, 90, named("t2")),
      claudeAt("t3", named("t3")),
      silentClaude("t4", null, minutes, named("t4")),
      claudeAt("t5", { ...named("t5"), parent: "t2" }),
      silentClaude("t6", spawnWaitCommand(), minutes, named("t6")),
      doneClaude("t7", parked.pid, { ...named("t7"), status_ms: NOW - minutes * MIN }),
    ],
    screens: { t7: parkedScreen(1) },
  });
  rig.scene.core.clock.nowMs = NOW + CLOCK_LEAD_MS;
  return rig;
}

async function withPage(view: View, locale: "zh-CN" | "en", minutes: number, body: (page: Page, rig: WatchdogRig) => Promise<void>): Promise<void> {
  await withBoardTools(async (tools) => {
    const rig = await bootScene(tools.distDir, minutes);
    try {
      const { viewport, hasTouch } = VIEWS[view];
      const page = await tools.openBoard(rig.server, locale, { viewport, hasTouch });
      await VIEWS[view].open(page);
      await body(page, rig);
    } finally {
      await rig.stop();
    }
  });
}

interface Row {
  readonly text: string;
  readonly anomaly: string | null;
}

async function rowsById(page: Page, scope: RowScope): Promise<(address: string) => Row> {
  const rows: readonly RowFacts[] = await readRows(page, scope);
  return (address) => {
    const row = rows.find((candidate) => candidate.id === `m1:${address}`);
    return { text: row?.text ?? "", anomaly: row?.anomalyAttr ?? null };
  };
}

/** 没过的条目名，后面附上各行文字；全过时是空数组。 */
async function failed(page: Page, scope: RowScope, checks: (at: (address: string) => Row) => Record<string, boolean>): Promise<readonly string[]> {
  const at = await rowsById(page, scope);
  const wrong = Object.entries(checks(at)).filter(([, ok]) => !ok).map(([name]) => name);
  return wrong.length === 0 ? [] : [...wrong, "--- rows ---", ...Object.keys(NAMES).map((address) => `${address} | ${at(address).text}`)];
}

const unmarked = (row: Row): boolean => row.text.length > 0 && row.anomaly === null && !row.text.includes("停住") && !row.text.includes("已完成待接手");

/** 头一小时：后台类的行写「等后台：…在跑什么…30 分钟」、不标停住；别的行照旧。 */
function firstHour(at: (address: string) => Row): Record<string, boolean> {
  const waiting = Object.entries(WAITING_ROWS).flatMap(([address, what]) => [
    [`${address} shows 等后台 with what runs and how long`, new RegExp(`等后台：.*${what}.*(?:29|30|31) 分钟(?!前)`, "u").test(at(address).text)],
    [`${address} is not marked stalled`, unmarked(at(address))],
  ] as const);
  return {
    ...Object.fromEntries(waiting),
    "t4 (nothing running) is stalled": /停住 3[01] 分钟/u.test(at("t4").text) && at("t4").anomaly === "stalled",
    "t4 does not show 等后台": !at("t4").text.includes("等后台"),
    "t2 shows 等手下 only": at("t2").text.includes("等手下") && !at("t2").text.includes("等后台") && unmarked(at("t2")),
    "t3 is plain": !at("t3").text.includes("等后台") && unmarked(at("t3")),
  };
}

/** 满一小时：后台类的行标停住、不再写等后台；等手下的仍不标。 */
function afterAnHour(at: (address: string) => Row): Record<string, boolean> {
  const stalled = Object.keys(WAITING_ROWS).flatMap((address) => [
    [`${address} is stalled`, at(address).text.includes("停住") && at(address).anomaly === "stalled"],
    [`${address} no longer shows 等后台`, !at(address).text.includes("等后台")],
  ] as const);
  return { ...Object.fromEntries(stalled), "t2 is still waiting on children": at("t2").text.includes("等手下") && unmarked(at("t2")) };
}

const WAIT = { timeout: 5_000, interval: 200 } as const;

it("桌面：停了 30 分钟、后台还在跑的行写「等后台：在跑什么、多久」不标停住；什么都没在跑的照标停住", async () => {
  await withPage("desktop", "zh-CN", 30, async (page) => {
    await expect.poll(() => failed(page, VIEWS.desktop.scope, firstHour), WAIT).toEqual([]);
  });
});

it("iPhone：抽屉里停了 30 分钟、后台还在跑的行写「等后台…」不标停住，字多了也不横向溢出", async () => {
  await withPage("phone", "zh-CN", 30, async (page) => {
    await expect.poll(() => failed(page, VIEWS.phone.scope, firstHour), WAIT).toEqual([]);
    await expect.poll(() => readOverflow(page), WAIT).toEqual(NO_OVERFLOW);
  });
});

it.each(["desktop", "phone"] as const)("%s：页面开着，后台的事过了一小时没新输出，行自己从「等后台」变成停住，不用刷新", async (view) => {
  await withPage(view, "zh-CN", 59, async (page, rig) => {
    const beforeTheHour = (at: (address: string) => Row) => Object.fromEntries(Object.keys(WAITING_ROWS).flatMap((address) => [
      [`${address} shows 等后台`, at(address).text.includes("等后台：")], [`${address} is not stalled`, unmarked(at(address))],
    ] as const));
    await expect.poll(() => failed(page, VIEWS[view].scope, beforeTheHour), WAIT).toEqual([]);
    rig.scene.core.clock.nowMs = NOW + CLOCK_LEAD_MS + 2 * MIN;
    await rig.server.boardService.pollMachinesOnce();
    await expect.poll(() => failed(page, VIEWS[view].scope, afterAnHour), WAIT).toEqual([]);
  });
});

it("英文界面（桌面）：等后台那行也是英文，写明在跑什么，不标 Stalled", async () => {
  await withPage("desktop", "en", 30, async (page) => {
    const english = (at: (address: string) => Row) => ({
      "t1 says what runs": at("t1").text.includes(TASK),
      "t6 says what runs": at("t6").text.includes("orca-heavy"),
      "no Chinese besides names": ["t1", "t6", "t7"].every((address) => !/[\p{Script=Han}：，]/u.test(at(address).text.replace(NAMES[address] ?? "", ""))),
      "not stalled": ["t1", "t6", "t7"].every((address) => at(address).anomaly === null && !at(address).text.includes("Stalled")),
      "t4 is Stalled": at("t4").text.includes("Stalled"),
    });
    await expect.poll(() => failed(page, VIEWS.desktop.scope, english), WAIT).toEqual([]);
  });
});
