// #1153 验收测试（看板左栏，iPhone 竖屏 390×844、hasTouch，全程手指 .tap()，对照 iphone-pitfalls.md 第 7 条）：
// 问题 2「窄屏停住行不挤名字」——17 小时 57 分钟没动静的负责人「负责人：按额度挑号」，抽屉里第一行「按额度挑号」完整可见、不被挤成「负责…」，
//   第二行停住标记「停住 17 小时 57 分钟 / Stalled 17h 57m」可见、不被截断、不溢出，且不再写「……前 / … ago」的时间，整页与抽屉不横滚。
// 问题 3「旁活只显示数字」——对接手工起的旁活（终端名 wk-coding-queue、where「orca-board / 4」）在抽屉里显示有意义的名字。
// 真后台 + 预打包看板 + #1124 内存假核心（夹具见 board-sidebar-narrow-1153-test-fixture.ts / board-sidebar-1153-test-fixture.ts）。
// 测不了、留给真机核对的项：真 iPhone / iOS 模拟器上的截图观感（字体回退、刘海与安全区下抽屉的实际宽度）。
import { describe, expect, it } from "vitest";
import { GROUP, MIN, NOW } from "../service/board-activity-1124-test-fixture.ts";
import { NO_OVERFLOW, readOverflow, readRows } from "./board-activity-waiting-1125-rows-test-fixture.ts";
import { openPhoneDrawer } from "./board-activity-waiting-1125-test-fixture.ts";
import { agyTerminal } from "./board-sidebar-1153-test-fixture.ts";
import { CLOCK_LEAD_MS, readDrawerRowCells, withNarrowBoard } from "./board-sidebar-narrow-1153-test-fixture.ts";

// #1340：手机上名字独占第一行、不带角色，角色在第二行写一次。
const LEAD_FULL_NAME = "负责人：按额度挑号";
const LEAD_NAME = "按额度挑号";
const WORKER_NAME = "工人：写验收测试";
const SIDE_NAME = "wk-coding-queue";
const LONG = { timeout: 90_000 } as const;
const WAIT = { timeout: 10_000, interval: 200 } as const;

const SCENE = {
  terminals: [
    agyTerminal("t1", {
      name: "lead-1153", created_ms: NOW - 19 * 60 * MIN, status_ms: NOW - (17 * 60 + 57) * MIN,
      labels: { group: GROUP, role: "lead", "orca.role": "lead", "orca.name": LEAD_FULL_NAME },
    }),
    agyTerminal("t2", { name: "wk-acceptance", labels: { "orca.name": WORKER_NAME }, created_ms: NOW - 60 * MIN, status_ms: NOW - 6 * MIN }),
    agyTerminal("t3", { name: SIDE_NAME, labels: { where: "orca-board / 4" }, created_ms: NOW - 60 * MIN, status_ms: NOW - 3 * MIN }),
  ],
  leadAddress: "t1", bootAtMs: NOW - MIN, settleAtMs: NOW + CLOCK_LEAD_MS,
};

interface NarrowCopy {
  /** 17 小时 57 分钟没动静的停住行该显示的停住标记（整段，允许跑测试时走过 1 分钟）。 */
  readonly leadStalled: string;
  /** 6 分钟前那一行的写法（整段）。 */
  readonly workerTime: string;
  /** 第二行开头写的角色。 */
  readonly leadRole: string;
  /** 相对时间（「……前 / … ago」），停住那一行不该出现。 */
  readonly relativeAgo: RegExp;
}

const COPY: Readonly<Record<"zh-CN" | "en", NarrowCopy>> = {
  "zh-CN": {
    leadStalled: "^停住 17 小时 5[78] 分钟$",
    workerTime: "^6 分钟前$",
    leadRole: "负责人",
    relativeAgo: /(?:\d+\s*(?:天|小时|分钟)\s*)+前|刚刚/u,
  },
  en: {
    leadStalled: "^Stalled 17h 5[78]m$",
    workerTime: "^6m ago$",
    leadRole: "Lead",
    relativeAgo: /\bago\b|\bjust now\b/iu,
  },
};

async function failedNarrowChecks(page: Parameters<typeof readOverflow>[0], copy: NarrowCopy): Promise<string[]> {
  const rows = await readRows(page, "drawer");
  const leadText = rows.find((row) => row.id === "m1:t1")?.text ?? "";
  const lead = await readDrawerRowCells(page, "m1:t1", LEAD_NAME, copy.leadStalled);
  const worker = await readDrawerRowCells(page, "m1:t2", WORKER_NAME, copy.workerTime);
  const overflow = await readOverflow(page);
  const checks: Record<string, boolean> = {
    [`lead name "${LEAD_NAME}" fully visible, not squeezed into an ellipsis`]: lead?.nameShown === true,
    [`lead stalled mark matches ${copy.leadStalled} (row text: "${leadText}")`]: lead?.timeText !== null && lead?.timeText !== undefined,
    [`lead row reads name first, then role "${copy.leadRole}" once`]: leadText.startsWith(`${LEAD_NAME} ${copy.leadRole} `) && !leadText.includes(LEAD_FULL_NAME),
    "lead stalled mark itself visible and not clipped or overflowing": lead?.timeShown === true,
    [`lead row has no relative "... ago" time ${String(copy.relativeAgo)} (row text: "${leadText}")`]: leadText.length > 0 && !copy.relativeAgo.test(leadText),
    [`worker name "${WORKER_NAME}" fully visible`]: worker?.nameShown === true,
    [`worker time ${copy.workerTime} visible`]: worker?.timeShown === true,
    "page and drawer do not scroll sideways, every row inside the screen": JSON.stringify(overflow) === JSON.stringify(NO_OVERFLOW),
  };
  return Object.entries(checks).filter(([, ok]) => !ok).map(([label]) => label);
}

describe.each(["zh-CN", "en"] as const)("#1153 iPhone 390×844 触屏（%s）", (locale) => {
  it(`#1153 问题 2（窄屏停住行不挤名字，${locale}）：抽屉里停住 17 小时 57 分钟的「${LEAD_NAME}」名字完整可见，停住标记可见不截断不溢出，且这一行没有「……前 / … ago」时间`, LONG, async () => {
    await withNarrowBoard(SCENE, async (board) => {
      const page = await board.openPhone(locale);
      await openPhoneDrawer(page);
      await expect.poll(() => failedNarrowChecks(page, COPY[locale]), { message: `抽屉里「${LEAD_NAME}」与「${WORKER_NAME}」两行`, ...WAIT }).toEqual([]);
    });
  });
});

it(`#1153 问题 3（旁活只显示数字）iPhone 390×844 触屏：抽屉里对接手工起的旁活（终端名 ${SIDE_NAME}、where「orca-board / 4」）显示「${SIDE_NAME}」，不显示成「4」`, LONG, async () => {
  await withNarrowBoard(SCENE, async (board) => {
    const page = await board.openPhone("zh-CN");
    await openPhoneDrawer(page);
    const sideRow = async () => {
      const text = (await readRows(page, "drawer")).find((row) => row.id === "m1:t3")?.text ?? "";
      const cells = await readDrawerRowCells(page, "m1:t3", SIDE_NAME, "^\\d+ 分钟前$");
      return { showsSideName: text.includes(SIDE_NAME) && cells?.nameShown === true, startsWithTabNumber: /^4(?:\s|$)/u.test(text), text };
    };
    await expect.poll(sideRow, { message: "抽屉里旁活一行（text 为行里看得见的字）", ...WAIT })
      .toMatchObject({ showsSideName: true, startsWithTabNumber: false });
  });
});
