import { describe, expect, it } from "vitest";
import {
  NO_OVERFLOW, anomalyTopFacts, englishOnlyFacts, failedRowChecks, lastActivityFacts, mergeLeadFacts, readOverflow, readRows,
  rowOf, waitingFacts, type RowCopy, type RowFacts,
} from "./board-activity-waiting-1125-rows-test-fixture.ts";
import {
  ROWS, openDesktopSidebar, openPhoneDrawer, withActivityBoard, type BoardLocale, type SceneNames,
} from "./board-activity-waiting-1125-test-fixture.ts";
import { switchBoardLocale } from "./board-open-page-test-fixture.ts";

// #1125 验收测试：看板左栏每行显示「最近一次动静是多久前」、负责人在等什么，停住 / 做完待接手 / 额度已满的 AI 标出并排在前面。
// 真后台 + 预打包看板 + #1124 内存假核心与假 GitHub（场景见 board-activity-waiting-1125-test-fixture.ts，#1124 的前置数据先经接口核对）。
// 桌面 1280×800 用鼠标：首页列表里点开「工人 A · 接口压缩」打开左栏（被比较的行都不处于选中状态），鼠标挪开不压在行上，再读左栏。
// iPhone 390×844、hasTouch，全程手指 .tap()（不用 click() 冒充手指、不靠悬停，对照 iphone-pitfalls.md 第 7 条）：
// 首页列表里点开「负责：接口压缩（Phase 2）」进对话，点左上角拉出抽屉，读抽屉里的左栏行。
// 只认页面上看得见的字、行的 DOM 顺序、选中状态、整行样式和横向溢出，不认新组件的类名。
// 测不了、留给真机核对的项：主屏幕独立窗口里抽屉顶部与状态栏 / 安全区的间距（坑 2、3），真机上长名字截断后的观感。

const NAMES: SceneNames = {
  mergeLead: "负责：合并队列排查（v2）", teamLead: "负责：接口压缩（Phase 2）", workerA: "工人 A · 接口压缩",
  workerB: "工人 B · 文档", approval: "等批准：发布脚本（release）", stalled: "Z-停住工人",
  quota: "X-额度满工人（Claude）", doneIdle: "Y-做完工人（待接手）", normal: "A-正常工人",
};

// 小单「要做」第 1 条写明的文案；{duration} 沿用看板现有时长写法（3 小时 / 3h、30 分钟 / 30m），停住时长允许跑测试时走过 1 分钟。
const COPY: Readonly<Record<BoardLocale, RowCopy>> = {
  "zh-CN": {
    merge: "等合并 #42，第 2 位，3 小时", lastActivity: "3 分钟前", oldHours: /3 小时/u, oldAgo: "3 小时前", processingHours: /处理中\s*3 小时/u,
    childrenOpen: "等手下（2 个：", childrenClose: "）", ownerMarks: ["卡在批准", "等你回应"],
    stalled: /停住 3[01] 分钟/u, doneIdle: "已完成待接手", quota: "额度已满",
    anomalyMarks: ["停住", "已完成待接手", "额度已满", "卡在批准", "卡在登录"],
  },
  en: {
    merge: "Waiting to merge #42, #2 in queue, 3h", lastActivity: "3m ago", oldHours: /\b3h\b/u, oldAgo: "3h ago", processingHours: /Processing\s*3h\b/u,
    childrenOpen: "Waiting on 2 (", childrenClose: ")", ownerMarks: ["Approval needed", "Waiting on you"],
    stalled: /Stalled 3[01]m\b/u, doneIdle: "Done · Unattended", quota: "Quota reached",
    anomalyMarks: ["Stalled", "Done · Unattended", "Quota reached", "Approval needed", "Login needed"],
  },
};

const WAIT = { timeout: 8_000, interval: 200 } as const;
type Check = (rows: readonly RowFacts[]) => Record<string, boolean>;

const allFacts = (locale: BoardLocale): Check => (rows) => ({
  ...mergeLeadFacts(rows, COPY[locale]), ...waitingFacts(rows, COPY[locale], NAMES),
  ...anomalyTopFacts(rows, COPY[locale]), ...lastActivityFacts(rows, COPY[locale]),
});

describe.each(["zh-CN", "en"] as const)("#1125 桌面 1280×800（%s）", (locale) => {
  it(`#1125 AC-1 桌面（${locale}）：处理中 3 小时、在等合并 #42 第 2 位的负责人显示「${COPY[locale].merge}」和「${COPY[locale].lastActivity}」，不显示「${locale === "en" ? "Processing 3h" : "处理中 3 小时"}」「${COPY[locale].oldAgo}」，不标异常`, async () => {
    await withActivityBoard(NAMES, async (board) => {
      const page = await board.open("desktop", locale);
      await openDesktopSidebar(page);
      await expect.poll(failedRowChecks(page, "sidebar", (rows) => mergeLeadFacts(rows, COPY[locale])), { message: `左栏「${NAMES.mergeLead}」一行`, ...WAIT }).toEqual([]);
    });
  });
});

it("#1125 AC-2 桌面：等 2 个手下的负责人显示「等手下（2 个：工人 A · 接口压缩、工人 B · 文档）」且不标异常；卡在批准框的 AI 显示等待 / 异常标注", async () => {
  await withActivityBoard(NAMES, async (board) => {
    const page = await board.open("desktop", "zh-CN");
    await openDesktopSidebar(page);
    await expect.poll(failedRowChecks(page, "sidebar", (rows) => waitingFacts(rows, COPY["zh-CN"], NAMES)), { message: `左栏「${NAMES.teamLead}」与「${NAMES.approval}」两行`, ...WAIT }).toEqual([]);
  });
});

it("#1125 AC-3 桌面：停住 30 分钟的 Z-停住工人、做完待接手、额度已满的 AI 带文字标签和整行样式，排在 A-正常工人与等合并负责人前面；鼠标点选正常且顺序不变", async () => {
  await withActivityBoard(NAMES, async (board) => {
    const page = await board.open("desktop", "zh-CN");
    const sidebar = await openDesktopSidebar(page);
    await expect.poll(failedRowChecks(page, "sidebar", (rows) => anomalyTopFacts(rows, COPY["zh-CN"])), { message: "左栏异常置顶", ...WAIT }).toEqual([]);
    const before = (await readRows(page, "sidebar")).map((row) => row.id);
    await sidebar.getByTestId(`agent-open-${ROWS.stalled}`).filter({ visible: true }).first().click();
    await expect.poll(async () => rowOf(await readRows(page, "sidebar"), "stalled").selected, { message: "鼠标点选后 Z-停住工人 处于选中", ...WAIT }).toBe(true);
    const header = page.locator('[data-testid="conversation-view"] header h2').filter({ hasText: NAMES.stalled }).first();
    await expect.poll(() => header.isVisible(), { message: "鼠标点选后打开 Z-停住工人 的对话", ...WAIT }).toBe(true);
    expect((await readRows(page, "sidebar")).map((row) => row.id), "点选后左栏顺序不变").toEqual(before);
  });
});

it("#1125 AC-4 桌面（埋错守卫）：处理中 3 小时、3 分钟前有动静的 A-正常工人，主行显示「3 分钟前」，不显示「3 小时」「3 小时前」", async () => {
  await withActivityBoard(NAMES, async (board) => {
    const page = await board.open("desktop", "zh-CN");
    await openDesktopSidebar(page);
    await expect.poll(failedRowChecks(page, "sidebar", (rows) => lastActivityFacts(rows, COPY["zh-CN"])), { message: `左栏「${NAMES.normal}」一行`, ...WAIT }).toEqual([]);
  });
});

it("#1125 AC-5 桌面：中文打开后点左栏底部「中/EN」切到英文，最近动静、等合并、等手下、异常标注都换成英文且去掉名字后不留中文；再点一次切回中文", async () => {
  await withActivityBoard(NAMES, async (board) => {
    const page = await board.open("desktop", "zh-CN");
    await openDesktopSidebar(page);
    await expect.poll(failedRowChecks(page, "sidebar", allFacts("zh-CN")), { message: "切换前（中文）", ...WAIT }).toEqual([]);
    await switchBoardLocale(page);
    await page.mouse.move(1_279, 799);
    await expect.poll(failedRowChecks(page, "sidebar", (rows) => ({ ...allFacts("en")(rows), ...englishOnlyFacts(rows, NAMES) })), { message: "切到英文后", ...WAIT }).toEqual([]);
    await switchBoardLocale(page);
    await page.mouse.move(1_279, 799);
    await expect.poll(failedRowChecks(page, "sidebar", allFacts("zh-CN")), { message: "切回中文后", ...WAIT }).toEqual([]);
  });
});

describe.each(["zh-CN", "en"] as const)("#1125 iPhone 390×844 触屏（%s）", (locale) => {
  it(`#1125 AC-1 iPhone（${locale}）：抽屉里等合并 #42 第 2 位的负责人显示「${COPY[locale].merge}」和「${COPY[locale].lastActivity}」，不显示「${COPY[locale].oldAgo}」，不标异常`, async () => {
    await withActivityBoard(NAMES, async (board) => {
      const page = await board.open("phone", locale);
      await openPhoneDrawer(page);
      await expect.poll(failedRowChecks(page, "drawer", (rows) => ({ ...mergeLeadFacts(rows, COPY[locale]), ...lastActivityFacts(rows, COPY[locale]) })), { message: `抽屉里「${NAMES.mergeLead}」一行`, ...WAIT }).toEqual([]);
    });
  });
});

it("#1125 AC-2 iPhone 390×844 触屏：抽屉里等 2 个手下（中英混排短名）的负责人显示「等手下（2 个：…）」且不标异常，卡在批准框的 AI 显示等待 / 异常标注", async () => {
  await withActivityBoard(NAMES, async (board) => {
    const page = await board.open("phone", "zh-CN");
    await openPhoneDrawer(page);
    await expect.poll(failedRowChecks(page, "drawer", (rows) => waitingFacts(rows, COPY["zh-CN"], NAMES)), { message: `抽屉里「${NAMES.teamLead}」与「${NAMES.approval}」两行`, ...WAIT }).toEqual([]);
  });
});

it("#1125 AC-3 iPhone 390×844 触屏：抽屉打开后停住 / 做完待接手 / 额度已满的 AI 带文字标签与整行样式、排在正常 AI 和等合并负责人前面，整页与抽屉都不横向溢出；手指 tap Z-停住工人 后抽屉收起、打开它的对话", async () => {
  await withActivityBoard(NAMES, async (board) => {
    const page = await board.open("phone", "zh-CN");
    const drawer = await openPhoneDrawer(page);
    await expect.poll(failedRowChecks(page, "drawer", (rows) => anomalyTopFacts(rows, COPY["zh-CN"])), { message: "抽屉里异常置顶", ...WAIT }).toEqual([]);
    await expect.poll(() => readOverflow(page), { message: "抽屉打开后整页、抽屉都不横向溢出，每行都在屏幕宽度以内", ...WAIT }).toEqual(NO_OVERFLOW);
    await drawer.getByTestId(`agent-open-${ROWS.stalled}`).filter({ visible: true }).first().tap();
    await drawer.waitFor({ state: "hidden", timeout: 5_000 });
    const header = page.locator('[data-testid="conversation-view"] header h2').filter({ hasText: NAMES.stalled }).first();
    await expect.poll(() => header.isVisible(), { message: "手指 tap 后打开 Z-停住工人 的对话", ...WAIT }).toBe(true);
  });
});
