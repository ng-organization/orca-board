// #1125 验收夹具（读行与判定）：从页面外面读左栏 / 抽屉里的每一行，按小单写明的文案判。
// 一行 = [role="treeitem"][data-terminal-id]；读它看得见的文字（同一元素里相邻的字直接连，跨元素加一个空格，空白并成一个）、
// DOM 顺序、aria-selected、data-agent-anomaly（小单举的可测试标记；有就不能在正常行上标成异常），
// 以及整行范围（宽度不小于行宽 80% 的元素）里画出来的底色 / 边框 / 阴影——用来判「异常行有正常行没有的整行样式，不单靠文字颜色」。
// 期望的文案与 AI 名字由测试文件传进来（产品源码规则：中文只准写在词典和测试文件里）；这里的判定条目说明用英文。
import type { Page } from "playwright-core";
import { z } from "zod";
import { ROWS, type RowKey, type SceneNames } from "./board-activity-waiting-1125-test-fixture.ts";

const RowFactsSchema = z.object({
  id: z.string(), text: z.string(), selected: z.boolean(), anomalyAttr: z.string().nullable(), paint: z.array(z.string()),
});
export type RowFacts = z.infer<typeof RowFactsSchema>;

export type RowScope = "sidebar" | "drawer";
const SCOPE_SELECTOR: Readonly<Record<RowScope, string>> = { sidebar: "aside.board-sidebar", drawer: '[role="dialog"]' };

const READ_ROWS = `((scopeSelector) => {
  const scope = [...document.querySelectorAll(scopeSelector)].find((el) => el.checkVisibility());
  if (scope === undefined) return [];
  const clear = (c) => c === "transparent" || /(?:,|\\/)\\s*0(?:\\.0+)?\\s*\\)$/.test(c);
  const paintOf = (li) => {
    const rowWidth = li.getBoundingClientRect().width;
    const out = new Set();
    for (const el of [li, ...li.querySelectorAll("*")]) {
      const r = el.getBoundingClientRect();
      if (r.width < rowWidth * 0.8 || r.height <= 0) continue;
      const cs = getComputedStyle(el);
      if (!clear(cs.backgroundColor)) out.add("bg " + cs.backgroundColor);
      if (cs.backgroundImage !== "none") out.add("bg-image " + cs.backgroundImage);
      for (const side of ["Top", "Right", "Bottom", "Left"]) {
        const width = Number.parseFloat(cs["border" + side + "Width"]);
        if (width > 0 && cs["border" + side + "Style"] !== "none" && !clear(cs["border" + side + "Color"])) out.add("border-" + side + " " + cs["border" + side + "Color"]);
      }
      if (cs.boxShadow !== "none") out.add("shadow " + cs.boxShadow);
    }
    return [...out].sort();
  };
  const textOf = (li) => {
    const parts = [];
    let lastParent = null;
    const walker = document.createTreeWalker(li, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (node.parentElement === null || !node.parentElement.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
      parts.push(node.parentNode === lastParent ? "" : " ", node.textContent ?? "");
      lastParent = node.parentNode;
    }
    return parts.join("").replace(/\\s+/g, " ").trim();
  };
  return [...scope.querySelectorAll('[role="treeitem"][data-terminal-id]')].filter((li) => li.checkVisibility()).map((li) => ({
    id: li.getAttribute("data-terminal-id") ?? "", text: textOf(li), selected: li.getAttribute("aria-selected") === "true",
    anomalyAttr: li.getAttribute("data-agent-anomaly"), paint: paintOf(li),
  }));
})`;

export async function readRows(page: Page, scope: RowScope): Promise<readonly RowFacts[]> {
  const raw: unknown = await page.evaluate(`${READ_ROWS}(${JSON.stringify(SCOPE_SELECTOR[scope])})`);
  return z.array(RowFactsSchema).parse(raw);
}

const MISSING: RowFacts = { id: "(missing)", text: "", selected: false, anomalyAttr: null, paint: [] };

export function rowOf(rows: readonly RowFacts[], key: RowKey): RowFacts {
  return rows.find((row) => row.id === ROWS[key]) ?? MISSING;
}

/** 一种语言下要看到 / 不准看到的文案（由测试文件按小单「要做」第 1 条给出）。 */
export interface RowCopy {
  /** 等合并（有位次）整句，如「等合并 #42，第 2 位，3 小时」。 */
  readonly merge: string;
  /** 最近一次动静，如「3 分钟前」。 */
  readonly lastActivity: string;
  /** 旧的状态持续时间（3 小时）及「3 小时前」「处理中 3 小时」的写法。 */
  readonly oldHours: RegExp;
  readonly oldAgo: string;
  readonly processingHours: RegExp;
  /** 等手下整句的开头与结尾（中间是手下名字）。 */
  readonly childrenOpen: string;
  readonly childrenClose: string;
  /** 卡在批准框的 AI 可接受的标注（异常或等交办人）。 */
  readonly ownerMarks: readonly string[];
  readonly stalled: RegExp;
  readonly doneIdle: string;
  readonly quota: string;
  /** 任何一个出现就算「标了异常」。 */
  readonly anomalyMarks: readonly string[];
}

type Facts = Record<string, boolean>;

function unmarked(row: RowFacts, copy: RowCopy): boolean {
  const attr = row.anomalyAttr?.trim().toLowerCase() ?? "";
  return row.text.length > 0 && copy.anomalyMarks.every((mark) => !row.text.includes(mark)) && ["", "none", "false", "null"].includes(attr);
}

/** AC-1：等合并队列的负责人。 */
export function mergeLeadFacts(rows: readonly RowFacts[], copy: RowCopy): Facts {
  const row = rowOf(rows, "mergeLead");
  const shown = row.text.length > 0;
  return {
    [`merge lead shows "${copy.merge}"`]: row.text.includes(copy.merge),
    [`merge lead shows last activity "${copy.lastActivity}"`]: row.text.includes(copy.lastActivity),
    [`merge lead does not show "${copy.oldAgo}"`]: shown && !row.text.includes(copy.oldAgo),
    [`merge lead does not show ${String(copy.processingHours)}`]: shown && !copy.processingHours.test(row.text),
    [`merge lead shows ${String(copy.oldHours)} only inside the merge text`]: shown && !copy.oldHours.test(row.text.replace(copy.merge, "")),
    "merge lead is not marked as an anomaly": unmarked(row, copy),
  };
}

/** AC-4：处理中 3 小时、3 分钟前有动静的 A-正常工人（没有等待对象）。 */
export function lastActivityFacts(rows: readonly RowFacts[], copy: RowCopy): Facts {
  const row = rowOf(rows, "normal");
  return {
    [`normal AI shows last activity "${copy.lastActivity}"`]: row.text.includes(copy.lastActivity),
    [`normal AI shows neither ${String(copy.oldHours)} nor "${copy.oldAgo}"`]: row.text.length > 0 && !copy.oldHours.test(row.text) && !row.text.includes(copy.oldAgo),
  };
}

/** AC-2：等 2 个手下的负责人、卡在批准框的 AI。 */
export function waitingFacts(rows: readonly RowFacts[], copy: RowCopy, names: SceneNames): Facts {
  const lead = rowOf(rows, "teamLead");
  const start = lead.text.indexOf(copy.childrenOpen);
  const end = start < 0 ? -1 : lead.text.indexOf(copy.childrenClose, start + copy.childrenOpen.length);
  const listed = end < 0 ? "" : lead.text.slice(start + copy.childrenOpen.length, end);
  const approval = rowOf(rows, "approval");
  return {
    [`team lead shows "${copy.childrenOpen}…${copy.childrenClose}"`]: end > start,
    "the two worker names are listed inside": listed.includes(names.workerA) && listed.includes(names.workerB),
    "team lead is not marked as an anomaly": unmarked(lead, copy),
    [`approval-stuck AI shows one of ${JSON.stringify(copy.ownerMarks)}`]: copy.ownerMarks.some((mark) => approval.text.includes(mark)),
  };
}

/** 异常行比正常行多出来的整行样式（两行都没选中、都找得到时才算）。 */
function extraPaint(row: RowFacts, normal: RowFacts): readonly string[] {
  if (row.id === MISSING.id || normal.id === MISSING.id || row.selected || normal.selected) return [];
  return row.paint.filter((p) => !normal.paint.includes(p));
}

const ANOMALY_KEYS = ["stalled", "doneIdle", "quota"] as const;

function hasLabel(text: string, label: RegExp | string): boolean {
  return typeof label === "string" ? text.includes(label) : label.test(text);
}

/** AC-3：停住 / 做完待接手 / 额度已满的 AI 带文字标签与整行样式，排在 A-正常工人和等合并负责人前面。 */
export function anomalyTopFacts(rows: readonly RowFacts[], copy: RowCopy): Facts {
  const at = (key: RowKey): number => rows.findIndex((row) => row.id === ROWS[key]);
  const normal = rowOf(rows, "normal");
  const comparable = (row: RowFacts): boolean =>
    row.id !== MISSING.id && normal.id !== MISSING.id && !row.selected && !normal.selected;
  const labels = { stalled: copy.stalled, doneIdle: copy.doneIdle, quota: copy.quota } as const;
  const facts: Facts = {};
  for (const key of ANOMALY_KEYS) {
    const row = rowOf(rows, key);
    facts[`${key} shows ${String(labels[key])}`] = hasLabel(row.text, labels[key]);
    if (key === "quota") {
      facts[`${key} has a row-wide background / border / shadow the normal AI does not`] = extraPaint(row, normal).length > 0;
    } else {
      facts[`${key} has no extra row-wide background / border / shadow compared with the normal AI`] =
        comparable(row) && extraPaint(row, normal).length === 0;
    }
    facts[`${key} comes before the normal AI`] = at(key) >= 0 && at(key) < at("normal");
    facts[`${key} comes before the merge lead`] = at(key) >= 0 && at(key) < at("mergeLead");
  }
  facts["normal AI is not marked as an anomaly"] = unmarked(normal, copy);
  return facts;
}

const HAN_OR_FULL_WIDTH = /[\p{Script=Han}、，：（）]/u;

/** AC-5：英文界面里，各行去掉 AI 名字后不留中文字和全角标点（新增文案都换成了英文）。 */
export function englishOnlyFacts(rows: readonly RowFacts[], names: SceneNames): Facts {
  const facts: Facts = {};
  for (const [key, id] of Object.entries(ROWS)) {
    const text = rows.find((row) => row.id === id)?.text ?? "";
    let rest = text;
    for (const name of Object.values(names)) rest = rest.split(name).join("");
    facts[`${key} has no Chinese once names are removed`] = text.length > 0 && !HAN_OR_FULL_WIDTH.test(rest);
  }
  return facts;
}

/**
 * 给 expect.poll 用：读一次 `scope` 里的行，返回没过的条目；有没过的，后面再附上每行文字（方便看红在哪）。
 * 全过时返回空数组。
 */
export function failedRowChecks(page: Page, scope: RowScope, check: (rows: readonly RowFacts[]) => Facts): () => Promise<readonly string[]> {
  return async () => {
    const rows = await readRows(page, scope);
    const facts = check(rows);
    const failed = Object.keys(facts).filter((key) => facts[key] !== true);
    if (failed.length === 0) return [];
    return [...failed, "--- rows ---", ...rows.map((row) => `${row.id}${row.selected ? " (selected)" : ""} | ${row.text}`)];
  };
}

const OverflowSchema = z.object({ pageFits: z.boolean(), drawerFits: z.boolean(), rowsOutside: z.array(z.string()) });
type OverflowFacts = z.infer<typeof OverflowSchema>;
export const NO_OVERFLOW: OverflowFacts = { pageFits: true, drawerFits: true, rowsOutside: [] };

/** 手机：整页、抽屉有没有横向溢出（scrollWidth 超过 clientWidth / 视口宽），抽屉里哪些行伸出了屏幕左右边。 */
export async function readOverflow(page: Page): Promise<OverflowFacts> {
  const raw: unknown = await page.evaluate(`(() => {
    const doc = document.documentElement;
    const drawer = [...document.querySelectorAll('[role="dialog"]')].find((el) => el.checkVisibility());
    const rows = drawer === undefined ? [] : [...drawer.querySelectorAll('[role="treeitem"][data-terminal-id]')].filter((li) => li.checkVisibility());
    return {
      pageFits: doc.scrollWidth <= doc.clientWidth && doc.scrollWidth <= window.innerWidth,
      drawerFits: drawer !== undefined && drawer.scrollWidth <= drawer.clientWidth,
      rowsOutside: rows.filter((li) => { const r = li.getBoundingClientRect(); return r.left < -0.5 || r.right > window.innerWidth + 0.5; })
        .map((li) => li.getAttribute("data-terminal-id") ?? ""),
    };
  })()`);
  return OverflowSchema.parse(raw);
}
