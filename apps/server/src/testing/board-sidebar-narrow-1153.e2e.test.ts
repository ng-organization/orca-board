// #1153 验收测试（看板左栏，iPhone 竖屏 390×844、hasTouch，全程手指 .tap()，对照 iphone-pitfalls.md 第 7 条）：
// 问题 2「窄屏时间挤掉名字」——17 小时 57 分钟没动静的负责人「负责人：按额度挑号」，抽屉里第一行「按额度挑号」完整可见、不被挤成「负责…」，
//   时间用短写法（17 或 18 小时前 / 17h 或 18h ago，不再拼「17 小时 57 分钟前」），且时间本身可见、不溢出，整页与抽屉不横滚。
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
  /** 17 小时 57 分钟前那一行该显示的短写法（整段）。 */
  readonly leadTime: string;
  /** 6 分钟前那一行的写法（整段）。 */
  readonly workerTime: string;
  /** 第二行开头写的角色。 */
  readonly leadRole: string;
  /** 旧的「小时 + 分钟」长写法，任何一行都不该再出现。 */
  readonly longForm: RegExp;
}

const COPY: Readonly<Record<"zh-CN" | "en", NarrowCopy>> = {
  "zh-CN": { leadTime: "^1[78] 小时前$", workerTime: "^6 分钟前$", leadRole: "负责人", longForm: /\d+\s*小时\s*\d+\s*分钟前/u },
  en: { leadTime: "^1[78]h ago$", workerTime: "^6m ago$", leadRole: "Lead", longForm: /\d+h\s*\d+m ago/u },
};

async function failedNarrowChecks(page: Parameters<typeof readOverflow>[0], copy: NarrowCopy): Promise<string[]> {
  const rows = await readRows(page, "drawer");
  const leadText = rows.find((row) => row.id === "m1:t1")?.text ?? "";
  const lead = await readDrawerRowCells(page, "m1:t1", LEAD_NAME, copy.leadTime);
  const worker = await readDrawerRowCells(page, "m1:t2", WORKER_NAME, copy.workerTime);
  const overflow = await readOverflow(page);
  const checks: Record<string, boolean> = {
    [`lead name "${LEAD_NAME}" fully visible, not squeezed into an ellipsis`]: lead?.nameShown === true,
    [`lead time uses the short form ${copy.leadTime} (row text: "${leadText}")`]: lead?.timeText !== null && lead?.timeText !== undefined,
    [`lead row reads name first, then role "${copy.leadRole}" once`]: leadText.startsWith(`${LEAD_NAME} ${copy.leadRole} `) && !leadText.includes(LEAD_FULL_NAME),
    "lead time itself visible and not clipped or overflowing": lead?.timeShown === true,
    [`lead row no longer shows the long form ${String(copy.longForm)}`]: leadText.length > 0 && !copy.longForm.test(leadText),
    [`worker name "${WORKER_NAME}" fully visible`]: worker?.nameShown === true,
    [`worker time ${copy.workerTime} visible`]: worker?.timeShown === true,
    "page and drawer do not scroll sideways, every row inside the screen": JSON.stringify(overflow) === JSON.stringify(NO_OVERFLOW),
  };
  return Object.entries(checks).filter(([, ok]) => !ok).map(([label]) => label);
}

describe.each(["zh-CN", "en"] as const)("#1153 iPhone 390×844 触屏（%s）", (locale) => {
  it(`#1153 问题 2（窄屏时间挤掉名字，${locale}）：抽屉里 17 小时 57 分钟没动静的「${LEAD_NAME}」名字完整可见，时间用短写法且可见不溢出，不出现「小时 + 分钟」长写法`, LONG, async () => {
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
