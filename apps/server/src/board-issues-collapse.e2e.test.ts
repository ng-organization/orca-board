import type { Locator } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  WAITING_HEX, WAITING_RGB, startCollapseBoard,
  type CollapseBoard, type IssueRow, type IssuesWindow, type OpenOptions, type ProjectSpec, type ViewportSpec,
} from "./board-issues-collapse-test-fixture.ts";
import {
  escapeRe, labelOrder, measureLayout, panelVisible, parseGroupCounts, readCountColor, readExpanded, readHeaderText,
  readPageGroups, readPanelGroups, toggleOf, type GroupReading, type IssuesLayout,
} from "./board-issues-collapse-measure-test-fixture.ts";

// #930 验收测试（照决定第 104 条）：工单页「全部项目」视图下每个项目默认折起，标题行带各组单数。
// 真后台 + 预打包看板 + 假 herdr-core 造四个 remote_repo 项目，工单列表在浏览器里用 context.route 回假数据：
//   atlas-board    等你定 2 · 在做 1 · 已开 PR 0 · 没开始 3 · 最近 7 天关掉 1
//   beacon-docs    五组全 0
//   comet-sync     等你定 1 · 已开 PR 2（「加载失败」那条里先一直回 502 GitHub 超时，重试前才放行）
//   delta-longlist 在做 12 · 没开始 15 · 最近 7 天关掉 10（长列表）
// 每条都在手机 390×844（hasTouch，用 tap，不拿鼠标冒充手指）和电脑 1280×800（鼠标 click）各跑一遍。
// 整个文件只起一次后台、共用一个浏览器和一份预打包产物；每条测试开自己的浏览器窗口（本地存储互不影响）。

const GROUP_LABELS = ["等你定", "在做", "已开 PR", "没开始", "最近 7 天关掉"] as const;
const WAITING = GROUP_LABELS[0];
type Counts = readonly [number, number, number, number, number];
interface CaseProject extends ProjectSpec { readonly counts: Counts }

const TITLE_POOL = [
  "工单页：每个项目默认折起，标题行带各组单数",
  "Safari 私密模式下 localStorage 写入抛 QuotaExceededError，要静默退回默认值",
  "手机上长标题 internationalization-and-localization-pipeline-rollout 要能折行，不撑出横向滚动条！",
  "配对设备列表加「撤掉」二次确认；误点时能反悔",
  "终端重连后恢复底部快捷键栏焦点（iPhone 上尤其明显）",
  "CI 页失败任务的日志链接在新标签页打开？还是原地展开？",
  "把 herdr-core 断线重连的提示收拢到一处，别同时出黄条和红条",
] as const;

function caseProject(name: string, counts: Counts, firstNumber: number): CaseProject {
  const groups = counts.map((count, gi) => [...Array(count).keys()].map((i): IssueRow => ({
    number: firstNumber + gi * 100 + i,
    title: `${TITLE_POOL[(gi * 3 + i) % TITLE_POOL.length] ?? ""}（${name} 第 ${String(i + 1)} 条）`,
  })));
  return { name, counts, groups };
}

const ATLAS = caseProject("atlas-board", [2, 1, 0, 3, 1], 1_000);
const BEACON = caseProject("beacon-docs", [0, 0, 0, 0, 0], 2_000);
const COMET = caseProject("comet-sync", [1, 0, 2, 0, 0], 3_000);
const DELTA = caseProject("delta-longlist", [0, 12, 0, 15, 10], 4_000);
const ALL: readonly CaseProject[] = [ATLAS, BEACON, COMET, DELTA];
const PHONE: ViewportSpec = { label: "手机 390×844（手指点）", width: 390, height: 844, touch: true };
const DESKTOP: ViewportSpec = { label: "电脑 1280×800（鼠标点）", width: 1280, height: 800, touch: false };

const firstTitle = (spec: CaseProject): string => spec.groups.flat()[0]?.title ?? "";
const nonZero = (spec: CaseProject): Record<string, number> =>
  Object.fromEntries(GROUP_LABELS.flatMap((label, gi) => ((spec.counts[gi] ?? 0) > 0 ? [[label, spec.counts[gi] ?? 0]] : [])));
const expectedGroups = (spec: CaseProject): readonly GroupReading[] =>
  GROUP_LABELS.map((label, gi) => ({ label, count: spec.counts[gi] ?? 0, rows: spec.counts[gi] ?? 0, visible: true }));

/** 读屏名要含项目名和每个非零组的「组名 数目」。 */
function accessibleNamePattern(spec: CaseProject): RegExp {
  const parts = [escapeRe(spec.name), ...Object.entries(nonZero(spec)).map(([label, count]) => `${escapeRe(label)}\\s*[:：·]?\\s*${String(count)}(?!\\d)`)];
  return new RegExp(parts.map((part) => `(?=.*${part})`).join(""), "su");
}

let board: CollapseBoard | null = null;

beforeAll(async () => {
  board = await startCollapseBoard(ALL);
});

afterAll(async () => {
  await board?.close();
});

function liveBoard(): CollapseBoard {
  if (board === null) throw new Error("issues collapse board was not started");
  return board;
}

async function withWindow(vp: ViewportSpec, options: OpenOptions, body: (win: IssuesWindow) => Promise<void>): Promise<void> {
  const win = await liveBoard().open(vp, options);
  try {
    await body(win);
  } finally {
    await win.close();
  }
}

const cardOf = (win: IssuesWindow, spec: ProjectSpec): Locator => win.issues.getByTestId(`issues-project-${liveBoard().idOf(spec)}`);

async function expectExpanded(card: Locator, expected: "true" | "false", message: string): Promise<void> {
  await expect.poll(() => readExpanded(card), { message, timeout: 5_000 }).toBe(expected);
}

async function waitForSummaries(win: IssuesWindow, specs: readonly CaseProject[]): Promise<void> {
  for (const spec of specs) {
    await expect.poll(async () => parseGroupCounts(await readHeaderText(cardOf(win, spec)), GROUP_LABELS), {
      message: `「${spec.name}」标题行按数据显示各非零组的单数`, timeout: 6_000,
    }).toEqual(nonZero(spec));
  }
}

async function expand(win: IssuesWindow, spec: CaseProject): Promise<void> {
  await win.press(toggleOf(cardOf(win, spec)));
  await expectExpanded(cardOf(win, spec), "true", `点「${spec.name}」标题行后展开`);
}

function expectLayout(layout: IssuesLayout, vp: ViewportSpec, when: string): void {
  const [minHeight, minShare] = vp.touch ? [44, 0.8] : [1, 0];
  expect.soft(layout.docScroll, `${when}整页没有横向滚动`).toBeLessThanOrEqual(layout.docClient);
  expect.soft(layout.pageScroll, `${when}工单页没有横向溢出`).toBeLessThanOrEqual(layout.pageClient);
  for (const card of layout.cards) {
    expect.soft(card.scrollWidth, `${when}卡片 ${card.id} 没有横向溢出`).toBeLessThanOrEqual(card.clientWidth + 1);
    expect.soft(card.clientHeight + 1, `${when}卡片 ${card.id} 没被压扁裁掉内容（高 ${String(card.clientHeight)}，内容 ${String(card.scrollHeight)}）`)
      .toBeGreaterThanOrEqual(card.scrollHeight);
    expect.soft(card.toggleHeight, `${when}卡片 ${card.id} 有折叠按钮，手机上触控高度 ≥ 44px`).toBeGreaterThanOrEqual(minHeight);
    expect.soft(card.toggleWidth, `${when}卡片 ${card.id} 手机上整行可点（按钮占卡片宽 ≥ 80%）`).toBeGreaterThanOrEqual(card.width * minShare);
  }
}

const STORAGE_FAULTS = [
  {
    label: "一取 window.localStorage 就抛 SecurityError",
    script: `Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new DOMException("localStorage blocked by #930 e2e", "SecurityError"); } });`,
  },
  {
    label: "localStorage 的 getItem / setItem 都抛 QuotaExceededError",
    script: `(() => {
      const boom = () => { throw new DOMException("storage quota by #930 e2e", "QuotaExceededError"); };
      const broken = { getItem: boom, setItem: boom, removeItem: boom, clear: boom, key: boom, get length() { return 0; } };
      Object.defineProperty(window, "localStorage", { configurable: true, get: () => broken });
    })();`,
  },
] as const;

for (const vp of [PHONE, DESKTOP]) {
  it(`#930 ${vp.label}：默认全部折起（aria-expanded="false"，aria-controls 指向的内容看不见，单不露出来）`, async () => {
    await withWindow(vp, {}, async (win) => {
      await waitForSummaries(win, [ATLAS]);
      for (const spec of ALL) {
        const card = cardOf(win, spec);
        await expectExpanded(card, "false", `「${spec.name}」默认折起`);
        expect.soft(await toggleOf(card).getAttribute("aria-controls"), `「${spec.name}」折叠按钮带 aria-controls`).toMatch(/\S/u);
        expect.soft(await panelVisible(card), `「${spec.name}」折起时内容看不见`).toBe(false);
      }
      expect(await win.issues.getByText(firstTitle(ATLAS)).filter({ visible: true }).count(), "折起时看不见项目里的单").toBe(0);
    });
  });

  it(`#930 ${vp.label}：标题行按固定顺序只列非零组、「等你定」用等你色、读屏名含项目名和各组数目；全 0 时给简短说明；展开后五组数目与条数跟标题行一致`, async () => {
    await withWindow(vp, {}, async (win) => {
      await waitForSummaries(win, [ATLAS, COMET, DELTA]);
      for (const spec of [ATLAS, COMET, DELTA]) {
        const text = await readHeaderText(cardOf(win, spec));
        expect.soft(labelOrder(text, GROUP_LABELS), `「${spec.name}」标题行组名按固定顺序、0 组不出现（实际：${text}）`).toEqual(Object.keys(nonZero(spec)));
      }
      const beacon = await readHeaderText(cardOf(win, BEACON));
      expect.soft(labelOrder(beacon, GROUP_LABELS), "五组全 0 的项目标题行不列组名").toEqual([]);
      expect.soft(beacon.replace(BEACON.name, "").trim(), "五组全 0 时标题行给一句简短说明").not.toBe("");
      expect.soft((beacon.match(/0/gu) ?? []).length, `五组全 0 时不显示一堆 0（实际：${beacon}）`).toBeLessThanOrEqual(1);
      const waiting = await readCountColor(cardOf(win, ATLAS), WAITING);
      expect.soft(waiting.token, "前提：页面上的等你色令牌是 tokens.css 的 #f3bd63").toBe(WAITING_HEX);
      expect.soft(waiting.color, "标题行「等你定」的数用等你色").toBe(WAITING_RGB);
      const named = cardOf(win, ATLAS).getByRole("button", { name: accessibleNamePattern(ATLAS), expanded: false });
      expect.soft(await named.count(), "折叠按钮的读屏名含项目名和各非零组的「组名 数目」").toBe(1);
      for (const spec of [ATLAS, DELTA]) {
        await expand(win, spec);
        expect(await readPanelGroups(cardOf(win, spec), GROUP_LABELS), `「${spec.name}」展开后五组列全（0 组留组名和 0），数目、条数都跟数据一致`)
          .toEqual(expectedGroups(spec));
      }
    });
  });

  it(`#930 ${vp.label}：点标题行展开、再点折起，aria-expanded 跟着变，内容随之显示、收起，别的项目不受影响`, async () => {
    await withWindow(vp, {}, async (win) => {
      await waitForSummaries(win, [ATLAS]);
      const card = cardOf(win, ATLAS);
      await expand(win, ATLAS);
      expect.soft(await panelVisible(card), "展开后 aria-controls 指向的内容看得见").toBe(true);
      await expect.poll(() => card.getByText(firstTitle(ATLAS)).isVisible(), { message: "展开后看得见项目里的单" }).toBe(true);
      for (const other of [BEACON, COMET, DELTA]) await expectExpanded(cardOf(win, other), "false", `「${other.name}」不跟着展开`);
      await win.press(toggleOf(card));
      await expectExpanded(card, "false", "再点一下折起");
      expect(await panelVisible(card), "折起后内容看不见").toBe(false);
    });
  });

  it(`#930 ${vp.label}：无横向溢出；手机上折叠按钮整行可点、高 ≥ 44px；全部展开成长列表后卡片不被压扁裁掉`, async () => {
    await withWindow(vp, {}, async (win) => {
      await waitForSummaries(win, ALL);
      const ids = ALL.map((spec) => liveBoard().idOf(spec));
      const collapsed = await measureLayout(win, ids);
      expect(collapsed.cards.map((card) => card.id), "四张项目卡片都在").toEqual(ids);
      expectLayout(collapsed, vp, "折起时");
      for (const spec of ALL) await expand(win, spec);
      expectLayout(await measureLayout(win, ids), vp, "全部展开后");
    });
  });

  it(`#930 ${vp.label}：刷新页面后保持上次展开的项目，没展开的继续折起；折回去的刷新后也记得`, async () => {
    await withWindow(vp, {}, async (win) => {
      await waitForSummaries(win, [ATLAS, DELTA]);
      await expand(win, ATLAS);
      await expand(win, DELTA);
      await win.reload();
      await waitForSummaries(win, [ATLAS, DELTA]);
      await expectExpanded(cardOf(win, ATLAS), "true", "刷新后 atlas-board 仍展开");
      await expectExpanded(cardOf(win, DELTA), "true", "刷新后 delta-longlist 仍展开");
      for (const spec of [BEACON, COMET]) await expectExpanded(cardOf(win, spec), "false", `刷新后「${spec.name}」仍折起`);
      expect.soft(await panelVisible(cardOf(win, ATLAS)), "刷新后展开的项目内容看得见").toBe(true);
      await win.press(toggleOf(cardOf(win, DELTA)));
      await expectExpanded(cardOf(win, DELTA), "false", "把 delta-longlist 折回去");
      await win.reload();
      await waitForSummaries(win, [ATLAS]);
      await expectExpanded(cardOf(win, DELTA), "false", "再刷新后 delta-longlist 保持折起");
      await expectExpanded(cardOf(win, ATLAS), "true", "再刷新后 atlas-board 仍展开");
    });
  });

  for (const fault of STORAGE_FAULTS) {
    it(`#930 ${vp.label}：本地存储不可用（${fault.label}）时照样默认折起、不报错，能正常点开折起`, async () => {
      await withWindow(vp, { initScript: fault.script }, async (win) => {
        await waitForSummaries(win, [ATLAS]);
        for (const spec of ALL) await expectExpanded(cardOf(win, spec), "false", `「${spec.name}」默认折起`);
        await expand(win, ATLAS);
        expect.soft(await panelVisible(cardOf(win, ATLAS)), "本地存储不可用时照样能点开看内容").toBe(true);
        await win.press(toggleOf(cardOf(win, ATLAS)));
        await expectExpanded(cardOf(win, ATLAS), "false", "本地存储不可用时照样能折起");
        expect(win.pageErrors, "没有未捕获的页面错误").toEqual([]);
      });
    });
  }

  it(`#930 ${vp.label}：筛选只选一个项目时直接展开，不显示项目标题和折叠按钮`, async () => {
    await withWindow(vp, {}, async (win) => {
      await win.issues.locator("select").first().selectOption({ label: ATLAS.name });
      await win.issues.getByText(firstTitle(ATLAS)).first().waitFor({ state: "visible" });
      expect.soft(await win.issues.locator("button[aria-expanded]").count(), "单项目时没有折叠按钮").toBe(0);
      expect.soft(await win.issues.getByRole("heading", { level: 3 }).count(), "单项目时不显示项目标题").toBe(0);
      expect(await readPageGroups(win, GROUP_LABELS), "五组直接列出（0 组留组名和 0），数目与条数一致").toEqual(expectedGroups(ATLAS));
    });
  });

  it(`#930 ${vp.label}：加载失败在折起时看得出、能重试；重试只重发这个项目，成功后显示摘要，不会误触展开`, async () => {
    await withWindow(vp, { failing: [COMET] }, async (win) => {
      const card = cardOf(win, COMET);
      const retry = card.getByRole("button", { name: /^\s*重试/u });
      await retry.waitFor({ state: "visible" });
      await expectExpanded(card, "false", "读取失败的项目仍折起");
      expect.soft(await card.innerText(), "折起时就看得出读取失败").toMatch(/失败|超时|出错|错误/u);
      expect.soft(await toggleOf(card).locator("button").count(), "重试按钮不嵌套在折叠按钮里").toBe(0);
      await waitForSummaries(win, [ATLAS]);
      const [atlasCalls, cometCalls] = [win.listCalls(ATLAS), win.listCalls(COMET)];
      win.heal(COMET);
      await win.press(retry);
      await waitForSummaries(win, [COMET]);
      await expectExpanded(card, "false", "点重试不会顺带展开");
      expect.soft(win.listCalls(COMET), "重试重新读了这个项目").toBe(cometCalls + 1);
      expect.soft(win.listCalls(ATLAS), "重试不重读好好的项目").toBe(atlasCalls);
      expect((await readCountColor(card, WAITING)).color, "重试成功后「等你定」的数用等你色").toBe(WAITING_RGB);
    });
  });

  it(`#930 ${vp.label}：直接打开某张单的详情时，它所在的项目自动展开并标出这张单`, async () => {
    await withWindow(vp, {}, async (win) => {
      const target = DELTA.groups[3]?.[5] ?? { number: 0, title: "（缺样例）" };
      const filter = win.issues.locator("select").first();
      await filter.selectOption({ label: DELTA.name });
      await win.press(win.issues.getByText(target.title).first());
      await win.page.getByTestId("issue-detail-view").waitFor({ state: "visible" });
      // 看板里进单详情的入口目前只有工单页里的单本身；详情开着时工单页藏起但仍挂着。这里在藏起的筛选框上切回
      // 「全部项目」，等于「带着一张打开的单进到全部项目视图」：它所在的项目应自动展开，别的照旧折起。
      await filter.selectOption({ value: "" }, { force: true });
      await expectExpanded(cardOf(win, DELTA), "true", "打开的单所在的项目自动展开");
      await expectExpanded(cardOf(win, ATLAS), "false", "别的项目不受影响，仍折起");
      const current = cardOf(win, DELTA).locator('[aria-current="true"]').filter({ hasText: target.title });
      await expect.poll(() => current.count(), { message: "展开后标出这张单（aria-current）" }).toBe(1);
    });
  });
}
