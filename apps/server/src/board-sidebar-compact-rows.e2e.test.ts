// 左栏手机两行摆法：高度、行数、一屏几个、横不横滚、内容在哪一行，都在真浏览器里量；一次起后台，几条测试共用。
// 手机全程用手指（hasTouch + tap），安全区按 iPhone 注入 47px / 34px；名字、机器名都是假的。
// 测不了、要真机核对：加到 iPhone 主屏幕打开，看一屏个数、顶上和底下有没有空一块。
import type { Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bootCompactBoard, expandHomeWithFinger, readTreeRows, type CompactBoard, type RowText, type SceneTerminal, type TreeRow,
} from "./board-sidebar-compact-rows-test-fixture.ts";
import { openDesktopSidebar, openPhoneDrawer } from "./testing/board-activity-waiting-1125-test-fixture.ts";

const PHONE = { width: 390, height: 844 } as const;
const SMALL_PHONE = { width: 375, height: 812 } as const;
const HOME = '[data-testid="project-list"]';
const DRAWER = '[role="dialog"]';
const SIDEBAR = "aside.board-sidebar";
const WAIT = { timeout: 8_000, interval: 100 } as const;
const ROW_HEIGHT_PX = 44;

const FARM = "render-farm-with-a-very-long-machine-name-07";
const MACHINES = [{ name: "build-box-01", state: "connected" }, { name: FARM, state: "connected" }, { name: "attic-box", state: "unreachable" }] as const;
const LONG_NAME = "登录页用量与额度的纯计算、纯显示分支（Phase 2）拆开，各写各的测试，再补一遍 end-to-end 的长名字检查";

// zz 开头的两组手机上照旧画组行：都没有异常、名字排最后，不占第一屏的个数。
// 四层：对接 → 旁活、调度 → 负责人 → 工人；另有一个工人自己又派了一个（最里层）。
const SCENE: readonly SceneTerminal[] = [
  { at: "t1", name: "对接", role: "liaison", state: "idle", ago: 3 },
  { at: "t2", name: "原型：把挑好的样子图放成一页", role: "prototyper", parent: "t1", state: "working", ago: 0, msg: "正在排样子图" },
  { at: "t3", name: "调研：读屏软件怎么念截断的字", role: "researcher", state: "working", ago: 12, msg: "正在比三家的做法" },
  { at: "t4", name: "独立审查：Checking 中英混排 names（第二轮）", role: "side_reviewer", state: "working", ago: 0, msg: "正在逐条核对" },
  { at: "t5", name: "调度：第一批", role: "dispatcher", state: "working", ago: 0, msg: "正在派第二批" },
  { at: "t6", name: "负责人：登录页瘦身", role: "lead", group: "wg-login", state: "working", ago: 2, msg: "正在看工人的汇报" },
  { at: "t7", name: `工人：${LONG_NAME}`, role: "worker.simple", group: "wg-login", state: "approval", ago: 6, msg: "Allow Bash(pnpm release)?" },
  { at: "build-box-01/t1", name: "负责人：测试碰到真网络", role: "lead", group: "wg-probe", state: "idle", ago: 1 },
  { at: "build-box-01/t2", name: "工人：挡住真网络", role: "worker.simple", group: "wg-probe", state: "working", ago: 1, msg: "正在补断网的测试，顺带把三份旧夹具里重复的假命令合成一份，再逐条跑一遍" },
  { at: "build-box-01/t3", name: "工人：Mac 后台少调命令", role: "worker.simple", group: "wg-probe", state: "idle", ago: 18 },
  { at: "build-box-01/t4", name: "验收：挡住真网络", role: "verifier", group: "wg-probe", state: "working", ago: 5, msg: "正在写预写测试" },
  { at: "build-box-01/t5", name: "负责人：误报台账与 watchdog 状态命令", role: "lead", group: "wg-ledger", state: "idle", ago: 60 },
  { at: "build-box-01/t6", name: "工人：统一卡住判定、提示框规则表", role: "worker.simple", group: "wg-ledger", state: "done", ago: 41, msg: "写好交接说明" },
  { at: "t8", name: "负责人：模型三档备选", role: "lead", group: "wg-model", state: "idle", ago: 1 },
  { at: `${FARM}/t1`, name: `工人：${LONG_NAME}`, role: "worker.complex", group: "wg-model", state: "idle", ago: 4, msg: "Claude usage limit reached. Your limit will reset at 5pm." },
  { at: `${FARM}/t2`, name: "帮手：最里层的小活，名字也很长很长，长到一行肯定放不下", parent: `${FARM}/t1`, state: "working", ago: 3, msg: "正在跑一段很长很长的核对，写到这里一行也放不下" },
  { at: "t10", name: "工人：刚起的", role: "worker.simple", group: "wg-model", state: "unreported", ago: 7 },
  { at: "t11", name: "工人：半天没动静", role: "worker.simple", group: "wg-model", state: "working", ago: 45, msg: "正在跑全套" },
  { at: "attic-box/t1", name: "审查：断网的那台", role: "reviewer", group: "wg-model", state: "working", ago: 9, msg: "正在读改动" },
  { at: "t12", name: "工人：没有负责人的组", role: "worker.simple", group: "zz-no-lead", state: "idle", ago: 14 },
  { at: "t13", name: "负责人：两个里的旧的", role: "lead", group: "zz-two-leads", state: "idle", ago: 11 },
  { at: "t14", name: "负责人：两个里的新的", role: "lead", group: "zz-two-leads", state: "idle", ago: 12 },
  { at: "t15", name: "审查：两个负责人那组", role: "reviewer", group: "zz-two-leads", state: "idle", ago: 13 },
  { at: "t20", name: "随手起的小活", state: "idle", ago: 50 },
  { at: "t21", name: "开发用终端", state: "shell", ago: 50 },
];
const AI_COUNT = SCENE.filter((t) => t.state !== "shell").length;

let board: CompactBoard;
beforeAll(async () => { board = await bootCompactBoard(SCENE, MACHINES); });
afterAll(async () => { await board.stop(); });

async function openHome(viewport: { readonly width: number; readonly height: number }): Promise<Page> {
  const page = await board.openPhone(viewport);
  await expandHomeWithFinger(page);
  return page;
}

const SHELL_NAME = "开发用终端";
const isAi = (row: TreeRow): boolean => row.id !== null && !row.label.startsWith(SHELL_NAME);
const groupRows = (rows: readonly TreeRow[]): readonly string[] => rows.filter((r) => r.label.startsWith("工作组：")).map((r) => r.label.slice("工作组：".length)).sort();
/** 按读屏文字里的全名找行；两个 AI 同名时再用终端号（m1 是本机）分开。 */
function rowNamed(rows: readonly TreeRow[], name: string, id = /./u): TreeRow {
  const row = rows.find((r) => r.id !== null && id.test(r.id) && r.label.startsWith(`${name}，`));
  if (row === undefined) throw new Error(`左栏里没有「${name}」，只有：${rows.map((r) => r.label).join(" / ")}`);
  return row;
}

/** 等全部 AI 都到了再读（几台机器的终端分批上来）。 */
async function allRows(page: Page, scope: string): Promise<readonly TreeRow[]> {
  await expect.poll(async () => (await readTreeRows(page, scope)).filter(isAi).length, { message: `${scope} 里的 AI 都在`, ...WAIT }).toBe(AI_COUNT);
  return readTreeRows(page, scope);
}

const shownCount = (rows: readonly TreeRow[]): number => rows.filter((r) => isAi(r) && r.fullyShown).length;
/** 第一行顶到列表底有多高、按 44px 一行放得下几个：红了先看是行太高，还是顶栏底栏占多了。 */
function roomOf(rows: readonly TreeRow[]): string {
  const room = (rows[0]?.listBottom ?? 0) - (rows[0]?.top ?? 0);
  return `第一行顶 ${String(rows[0]?.top)}px，列表底 ${String(rows[0]?.listBottom)}px，按 44px 放得下 ${(room / ROW_HEIGHT_PX).toFixed(2)} 个`;
}

describe("手机：一屏的个数和每行的高度", () => {
  it.each([["390×844", PHONE, 14, 13], ["375×812", SMALL_PHONE, 13, 12]] as const)("%s（算上安全区）展开项目后，一屏看得全的 AI：抽屉不少于 14 / 13 个，首页列表不少于 13 / 12 个", async (...[, viewport, drawerLeast, homeLeast]) => {
    const home = await openHome(viewport);
    const homeRows = await allRows(home, HOME);
    const page = await board.openPhone(viewport);
    await openPhoneDrawer(page);
    const drawerRows = await allRows(page, DRAWER);
    expect.soft(shownCount(drawerRows), `抽屉一屏看得全的 AI（${roomOf(drawerRows)}）`).toBeGreaterThanOrEqual(drawerLeast);
    expect(shownCount(homeRows), `首页列表一屏看得全的 AI（${roomOf(homeRows)}）`).toBeGreaterThanOrEqual(homeLeast);
  });

  it("每个 AI 正好两行、44px 高、不横滚：长名字、长机器名、又在等又有异常标记、最里层都算", async () => {
    const home = await openHome(PHONE);
    const drawer = await board.openPhone(SMALL_PHONE);
    await openPhoneDrawer(drawer);
    for (const [page, scope] of [[home, HOME], [drawer, DRAWER]] as const) {
      const wrong = (await allRows(page, scope)).filter(isAi)
        .filter((r) => r.lines !== 2 || Math.abs(r.height - ROW_HEIGHT_PX) > 0.5 || !r.fits || r.texts.some((t) => t.line !== t.lastLine))
        .map((r) => `${r.label.slice(0, 16)}：${String(r.lines)} 行、${String(r.height)}px、不溢出=${String(r.fits)}`);
      expect.soft(wrong, `${scope} 里不是两行 44px 的 AI`).toEqual([]);
      expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), `${scope} 整页不横滚`).toBe(true);
    }
  });

  it("767px 宽还是两行、只画没有负责人和有两个的组；768px 宽跟以前一样每组都画", async () => {
    const page = await openHome({ width: 767, height: 1000 });
    const narrow = await allRows(page, HOME);
    expect.soft(groupRows(narrow), "767px 画出来的工作组").toEqual(["zz-no-lead", "zz-two-leads"]);
    expect.soft(rowNamed(narrow, "对接").height, "767px 一行的高度").toBeCloseTo(ROW_HEIGHT_PX, 0);
    await page.setViewportSize({ width: 768, height: 1000 });
    await expect.poll(async () => groupRows(await readTreeRows(page, HOME)), { message: "768px 画出来的工作组", ...WAIT })
      .toEqual(["wg-ledger", "wg-login", "wg-model", "wg-probe", "zz-no-lead", "zz-two-leads"]);
  });
});

interface Place { readonly name: string; readonly id?: RegExp; readonly first: string; readonly second: readonly string[]; readonly absent?: readonly string[]; readonly known?: string }
// second 按从左到右排：角色、机器、标记、在等什么或在干什么、最近一次动静。known = 挤得看不见也要能从悬停或读屏拿到的字。
const PLACES: readonly Place[] = [
  { name: "对接", first: "对接", second: ["等手下（1 个：原型：把挑好的样子图放成一页）", "3 分钟前"] },
  { name: "原型：把挑好的样子图放成一页", first: "把挑好的样子图放成一页", second: ["原型", "正在排样子图", "刚刚"] },
  { name: "调研：读屏软件怎么念截断的字", first: "读屏软件怎么念截断的字", second: ["调研", "正在比三家的做法", "12 分钟前"] },
  { name: "负责人：登录页瘦身", first: "登录页瘦身", second: ["负责人", `等手下（1 个：工人：${LONG_NAME}`, "2 分钟前"], absent: ["正在看工人的汇报"] },
  { name: `工人：${LONG_NAME}`, id: /^m1:/u, first: LONG_NAME, second: ["工人", "卡在批准", "6 分钟前"] },
  { name: "工人：挡住真网络", first: "挡住真网络", second: ["工人", "build-box-01", "正在补断网的测试", "1 分钟前"] },
  { name: `工人：${LONG_NAME}`, id: /^m[2-9]:/u, first: LONG_NAME, second: ["工人", FARM, "额度已满", "4 分钟前"], known: "等手下（1 个：帮手：最里层的小活" },
  { name: "工人：刚起的", first: "刚起的", second: ["工人", "启动时错过上报", "7 分钟前"] },
  { name: "工人：半天没动静", first: "半天没动静", second: ["工人", "停住 45 分钟", "正在跑全套"], absent: ["45 分钟前"] },
  { name: "审查：断网的那台", first: "断网的那台", second: ["审查", "attic-box", "对应电脑连不上", "9 分钟前"] },
  { name: "随手起的小活", first: "随手起的小活", second: ["50 分钟前"], absent: ["local-host", "本机"] },
];

function placeProblems(rows: readonly TreeRow[], place: Place): readonly string[] {
  const row = rowNamed(rows, place.name, place.id);
  const onLine = (n: number): readonly RowText[] => row.texts.filter((t) => t.line === n).sort((a, b) => a.left - b.left);
  const out: string[] = [];
  const firstLine = onLine(1).map((t) => t.text).join(" ");
  if (firstLine !== place.first) out.push(`第一行该只有「${place.first}」，现在是「${firstLine}」`);
  const second = onLine(2);
  if (place.first === place.name && second.some((t) => t.text === place.name)) out.push(`第二行不该再重复写「${place.name}」`);
  let from = -1;
  for (const want of place.second) {
    const at = second.findIndex((t, i) => i > from && t.text.includes(want));
    if (at < 0) out.push(`第二行在第 ${String(from + 1)} 段后面找不到「${want}」，第二行是「${second.map((t) => t.text).join(" | ")}」`);
    else from = at;
  }
  const time = second.at(-1);
  if (time?.text !== place.second.at(-1) || time?.cut === true) out.push("最近一次动静不在第二行最右边，或者被截断");
  for (const gone of place.absent ?? []) if (row.texts.some((t) => t.text.includes(gone))) out.push(`不该写「${gone}」`);
  if (place.known !== undefined && !row.tips.includes(place.known)) out.push(`悬停和读屏都拿不到「${place.known}」`);
  if (row.dotLine !== 1 || row.familyLine !== 2) out.push(`状态点该在第 1 行、哪家 AI 的图标该在第 2 行，现在是 ${String(row.dotLine)}、${String(row.familyLine)}`);
  const extra = row.buttons.filter((b) => b.visible);
  if (extra.length > 0) out.push(`第一行右边该空着，现在有按钮：${extra.map((b) => b.label).join("、")}`);
  return out.map((line) => `${place.name.slice(0, 14)}：${line}`);
}

it("手机：名字独占第一行，角色、机器、标记、在等什么或在干什么、最近一次动静依次在第二行，状态点和图标各在一行；截断的字悬停或读屏拿得到全文", async () => {
  const page = await board.openPhone(PHONE);
  await openPhoneDrawer(page);
  const rows = await allRows(page, DRAWER);
  expect.soft(PLACES.flatMap((place) => placeProblems(rows, place)), "放错位置的").toEqual([]);
  const lost = rows.filter(isAi).flatMap((r) => r.texts.filter((t) => t.cut && !t.tip.includes(t.text)).map((t) => `${r.label.slice(0, 14)}：${t.text}`));
  expect(lost, "截断了、悬停和读屏都拿不到全文的字").toEqual([]);
});

it.each([["随手起的小活", "最上边", 4], ["工人：挡住真网络", "最下边", ROW_HEIGHT_PX - 4]] as const)("手机：手指点「%s」那一行的%s，打得开它的对话，能点的高度不小于 34px", async (...[name, , offset]) => {
  const page = await board.openPhone(PHONE);
  await openPhoneDrawer(page);
  const id = rowNamed(await allRows(page, DRAWER), name).id ?? "";
  await page.locator(`${DRAWER} [data-terminal-id="${id}"]`).scrollIntoViewIfNeeded();
  const row = rowNamed(await readTreeRows(page, DRAWER), name);
  expect(row.openHeight, "能点的高度").toBeGreaterThanOrEqual(34);
  expect.soft(row.height, "一行的高度").toBeCloseTo(ROW_HEIGHT_PX, 0);
  await page.touchscreen.tap(160, row.top + offset);
  await expect.poll(() => page.locator('[data-testid="conversation-view"] header').first().innerText(), { message: "打开的对话", ...WAIT })
    .toContain(name.replace("工人：", ""));
});

// 改之前（主干 0843dd3c）量下来的：第几层、行高、写了什么、有没有图钉按钮；先后照看板的排法。
const DESKTOP_ROWS: readonly string[] = [
  "1 折行 对接 · 3 分钟前 · 等手下（1 个：原型：把挑好的样子图放成一页） +图钉",
  "2 44 原型：把挑好的样子图放成一页 · 刚刚 · 正在排样子图 +图钉",
  "2 44 独立审查：Checking 中英混排 names（第二轮） · 刚刚 · 正在逐条核对 +图钉",
  "2 44 调度：第一批 · 刚刚 · 正在派第二批 +图钉",
  "3 34 wg-ledger",
  "4 40 负责人：误报台账与 watchdog 状态命令 · build-box-01 · 1 小时前 · 已完成待接手 +图钉",
  "5 44 工人：统一卡住判定、提示框规则表 · build-box-01 · 41 分钟前 · 写好交接说明 +图钉",
  "3 34 wg-model",
  "4 折行 负责人：模型三档备选 · 1 分钟前 · 等手下（2 个：审查：断网的那台、工人：半天没动静） +图钉",
  "5 44 工人：半天没动静 · 停住 45 分钟 · 正在跑全套 +图钉",
  `5 折行 工人：${LONG_NAME} · ${FARM} · 4 分钟前 · 额度已满 · 等手下（1 个：帮手：最里层的小活，名字也很长很长，长到一行肯定放不下） · Claude usage limit reached. Your limit will reset at 5pm. +图钉`,
  `6 44 帮手：最里层的小活，名字也很长很长，长到一行肯定放不下 · ${FARM} · 3 分钟前 · 正在跑一段很长很长的核对，写到这里一行也放不下 +图钉`,
  "5 44 审查：断网的那台 · attic-box · 对应电脑连不上 · 9 分钟前 · 正在读改动 +图钉",
  "5 44 工人：刚起的 · 7 分钟前 · 启动时错过上报，重开这个 AI 即可恢复报状态 +图钉",
  "3 34 wg-login",
  `4 折行 负责人：登录页瘦身 · 2 分钟前 · 等手下（1 个：工人：${LONG_NAME}） · 正在看工人的汇报 +图钉`,
  `5 40 工人：${LONG_NAME} · 6 分钟前 · 卡在批准 +图钉`,
  "3 34 wg-probe",
  "4 折行 负责人：测试碰到真网络 · build-box-01 · 1 分钟前 · 等手下（2 个：工人：挡住真网络、验收：挡住真网络） +图钉",
  "5 34 工人：Mac 后台少调命令 · build-box-01 · 18 分钟前 +图钉",
  "5 44 工人：挡住真网络 · build-box-01 · 1 分钟前 · 正在补断网的测试，顺带把三份旧夹具里重复的假命令合成一份，再逐条跑一遍 +图钉",
  "5 44 验收：挡住真网络 · build-box-01 · 5 分钟前 · 正在写预写测试 +图钉",
  "3 34 zz-no-lead",
  "4 34 工人：没有负责人的组 · 14 分钟前 +图钉",
  "3 34 zz-two-leads",
  "4 34 负责人：两个里的新的 · 12 分钟前 +图钉",
  "4 34 负责人：两个里的旧的 · 11 分钟前 +图钉",
  "2 44 调研：读屏软件怎么念截断的字 · 12 分钟前 · 正在比三家的做法 +图钉",
  "1 34 随手起的小活 · 50 分钟前 +图钉",
  "1 34 普通终端 1 个",
];

it("电脑 1280px 一点不变：行高、内容、层次、每行的图钉按钮跟改之前一样，工作组每组都画", async () => {
  const page = await board.openDesktop();
  await openDesktopSidebar(page);
  const rows = await allRows(page, SIDEBAR);
  // 「等手下」那句会折行，折几行看字体，只比内容不比高度。
  const shown = rows.map((r) => `${String(r.level)} ${r.written.includes("等手下") ? "折行" : r.height.toFixed(0)} ${r.written}${r.buttons.some((b) => b.label.includes("置顶")) ? " +图钉" : ""}`);
  // 两个负责人那组的组员挂在谁下面，由「不止一个就谁都不当挂靠点」那张单定，这里不比它那一行。
  const settled = (line: string): boolean => !line.includes("审查：两个负责人那组");
  expect(shown.filter(settled)).toEqual(DESKTOP_ROWS);
});

const PINNED = "随手起的小活";
/** 列表最上面那一行是谁、有没有图钉标记，以及还有几个图钉按钮（普通终端也算）。 */
async function pinFacts(page: Page, scope: string): Promise<{ readonly top: string; readonly marks: readonly string[]; readonly pinButtons: number }> {
  const rows = (await readTreeRows(page, scope)).filter((r) => r.id !== null);
  const nameOf = (r: TreeRow): string => r.label.split("，")[0] ?? "";
  return {
    top: rows[0] === undefined ? "" : nameOf(rows[0]), marks: rows.filter((r) => r.pinLine === 1).map(nameOf),
    pinButtons: rows.flatMap((r) => r.buttons).filter((b) => b.label.includes("置顶")).length,
  };
}

/** 从对话页右上角「⋯」里点 `action`；手机用手指，电脑用鼠标。 */
async function pickFromMenu(page: Page, action: string, press: "tap" | "click"): Promise<void> {
  await page.getByTestId("conversation-menu-trigger").filter({ visible: true }).first()[press]();
  const item = page.getByTestId("conversation-menu-pin");
  await expect.poll(() => item.innerText(), { message: "菜单里的置顶项", ...WAIT }).toBe(action);
  await item[press]();
}

describe("置顶：手机只从对话页「⋯」里点，电脑行上的图钉照留", () => {
  it("手机用手指：置顶后排到最上面、名字旁边有标记，再从「⋯」取消；左栏每行都没有图钉按钮，普通终端也一样", async ({ onTestFailed }) => {
    const page = await openHome(PHONE);
    onTestFailed(() => board.printScene(page));
    const id = rowNamed(await allRows(page, HOME), PINNED).id ?? "";
    await page.locator(`${HOME} [data-testid^="plain-terminals-toggle-"]`).first().tap();
    await expect.poll(async () => (await readTreeRows(page, HOME)).some((r) => r.label.startsWith(SHELL_NAME)), { message: "普通终端展开了", ...WAIT }).toBe(true);
    expect.soft((await pinFacts(page, HOME)).pinButtons, "首页列表里的图钉按钮").toBe(0);
    await page.getByTestId(`agent-open-${id}`).filter({ visible: true }).first().tap();
    await pickFromMenu(page, "置顶", "tap");
    await page.getByTestId("mobile-drawer-trigger").first().tap();
    await expect.poll(() => pinFacts(page, DRAWER), { message: "置顶以后的抽屉", ...WAIT }).toMatchObject({ top: PINNED, marks: [PINNED] });
    await page.locator(DRAWER).getByTestId(`agent-open-${id}`).tap();
    await pickFromMenu(page, "取消置顶", "tap");
    await page.getByTestId("mobile-drawer-trigger").first().tap();
    await expect.poll(() => pinFacts(page, DRAWER), { message: "取消置顶以后的抽屉", ...WAIT }).toEqual({ top: "对接", marks: [], pinButtons: 0 });
  });

  it("电脑用鼠标：每行的图钉按钮还在、点得动，置顶后排到最上面、名字旁边有标记；从「⋯」能取消也能再置顶", async () => {
    const page = await board.openDesktop();
    const sidebar = await openDesktopSidebar(page);
    const id = rowNamed(await allRows(page, SIDEBAR), PINNED).id ?? "";
    await sidebar.locator('[data-testid^="plain-terminals-toggle-"]').first().click();
    await sidebar.getByText(SHELL_NAME, { exact: true }).waitFor({ state: "visible" });
    await sidebar.getByTestId(`agent-open-${id}`).click();
    const row = sidebar.locator(`[data-terminal-id="${id}"]`);
    const pinned = { top: PINNED, marks: [PINNED], pinButtons: SCENE.length };
    const unpinned = { top: "对接", marks: [], pinButtons: SCENE.length };
    await row.hover();
    await row.getByRole("button", { name: `置顶 ${PINNED}`, exact: true }).click();
    await expect.poll(() => pinFacts(page, SIDEBAR), { message: "点行上的图钉以后", ...WAIT }).toEqual(pinned);
    await pickFromMenu(page, "取消置顶", "click");
    await expect.poll(() => pinFacts(page, SIDEBAR), { message: "从「⋯」取消以后", ...WAIT }).toEqual(unpinned);
    await pickFromMenu(page, "置顶", "click");
    await expect.poll(() => pinFacts(page, SIDEBAR), { message: "从「⋯」置顶以后", ...WAIT }).toEqual(pinned);
    await row.hover();
    await row.getByRole("button", { name: `取消置顶 ${PINNED}`, exact: true }).click();
    await expect.poll(() => pinFacts(page, SIDEBAR), { message: "点行上的图钉取消以后", ...WAIT }).toEqual(unpinned);
  });
});
