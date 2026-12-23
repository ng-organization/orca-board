// #1153 验收夹具（问题 2 窄屏：时间挤掉名字；顺带看问题 3 旁活在左栏里的名字）。
// 真后台 + 预打包看板 + 共享浏览器；后台场景走 board-sidebar-1153-test-fixture.ts（#1124 内存假核心，时钟由测试拨）。
// iPhone 390×844、hasTouch；进抽屉沿用 #1125 的 openPhoneDrawer（首页列表里手指点开 m1:t2 进对话，再点左上角拉出抽屉）。
// 量一行时只认页面外面看得见的东西：行内「文字恰好含名字」的最深那个可见元素、「文字整段符合时间写法」的最深那个可见元素，
// 判它们有没有被截断（scrollWidth 超过 clientWidth，或字的范围伸出任何一层裁剪它的祖先 / 屏幕左右边）；不认组件类名。
// 名字与时间写法（正则源码）由测试文件给（产品源码规则：中文只写在词典和测试文件里）。
import type { Page } from "playwright-core";
import { z } from "zod";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { bootSidebarScene, type SidebarScene } from "./board-sidebar-1153-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";

const PHONE = { width: 390, height: 844 } as const;
/** 看板当前时间比服务端略早几百毫秒；后台时钟停在整分钟后 20 秒，相对时间在测试跑完前稳定落在整分钟上。 */
export const CLOCK_LEAD_MS = 20_000;

export interface NarrowBoard {
  readonly scene: SidebarScene;
  /** 登录后的 iPhone 竖屏看板（390×844、hasTouch），浏览器语言 `locale`。 */
  readonly openPhone: (locale: string) => Promise<Page>;
}

/** 每个测试一套新后台（终端 `terminals`，起服务时在 bootAtMs，之后停在 settleAtMs）；body 结束后停后台、删临时目录。 */
export async function withNarrowBoard(
  spec: { readonly terminals: readonly HerdrTerminal[]; readonly bootAtMs: number; readonly settleAtMs: number; readonly leadAddress?: string },
  body: (board: NarrowBoard) => Promise<void>,
): Promise<void> {
  await withBoardTools(async (tools) => {
    const scene = await bootSidebarScene({ ...spec, distDir: tools.distDir });
    try {
      await body({ scene, openPhone: (locale) => tools.openBoard(scene.server, locale, { viewport: PHONE, hasTouch: true }) });
    } finally {
      await scene.close();
    }
  });
}

const RowCellsSchema = z.object({
  nameText: z.string().nullable(), nameShown: z.boolean(),
  timeText: z.string().nullable(), timeShown: z.boolean(),
}).nullable();
export type RowCells = z.infer<typeof RowCellsSchema>;

const READ_CELLS = `((args) => {
  const scope = [...document.querySelectorAll('[role="dialog"]')].find((el) => el.checkVisibility());
  const row = scope === undefined ? undefined : [...scope.querySelectorAll('[role="treeitem"][data-terminal-id]')]
    .find((li) => li.getAttribute("data-terminal-id") === args.id && li.checkVisibility());
  if (row === undefined) return null;
  const visible = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const textOf = (el) => (el.textContent ?? "").replace(/\\s+/g, " ").trim();
  const deepest = (test) => {
    const hits = [...row.querySelectorAll("*")].filter((el) => visible(el) && test(textOf(el)));
    return hits.find((el) => !hits.some((other) => other !== el && el.contains(other))) ?? null;
  };
  const clips = (cs) => cs.overflowX !== "visible" || cs.textOverflow === "ellipsis";
  const shown = (el) => {
    if (el === null) return false;
    const range = document.createRange();
    range.selectNodeContents(el);
    const r = range.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || el.scrollWidth > el.clientWidth + 1) return false;
    for (let a = el; a !== null && a !== document.body; a = a.parentElement) {
      if (!clips(getComputedStyle(a))) continue;
      const ar = a.getBoundingClientRect();
      if (r.left < ar.left - 1 || r.right > ar.right + 1) return false;
    }
    return r.left >= -0.5 && r.right <= window.innerWidth + 0.5;
  };
  const timeRe = new RegExp(args.timePattern, "u");
  const nameEl = deepest((text) => text.includes(args.name));
  const timeEl = deepest((text) => timeRe.test(text));
  return {
    nameText: nameEl === null ? null : textOf(nameEl), nameShown: shown(nameEl),
    timeText: timeEl === null ? null : textOf(timeEl), timeShown: shown(timeEl),
  };
})`;

/** 抽屉里终端 `terminalId` 那一行：名字 `name` 所在元素、整段符合 `timePattern`（正则源码，如相对时间或停住标记）的元素，各自是否完整显示。 */
export async function readDrawerRowCells(page: Page, terminalId: string, name: string, timePattern: string): Promise<RowCells> {
  const raw: unknown = await page.evaluate(`${READ_CELLS}(${JSON.stringify({ id: terminalId, name, timePattern })})`);
  return RowCellsSchema.parse(raw);
}
