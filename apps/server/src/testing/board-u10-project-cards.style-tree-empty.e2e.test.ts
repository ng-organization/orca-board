import { expect, it } from "vitest";
import { waitOpenDetail } from "./board-pin-sidebar-test-fixture.ts";
import {
  clickProjectToggle,
  readCardAndRowStyles,
  readNameLeftPositions,
  type RowStyleQuery,
  type RowVisual,
} from "./board-u10-project-cards-dom-test-fixture.ts";
import {
  DESKTOP_VIEWPORT,
  PIN_LABEL_KEY,
  parkMouse,
  readViewportMetrics,
  setSafeAreaInsets,
  waitForBoardReady,
  withU10Board,
  type U10TerminalSpec,
} from "./board-u10-project-cards-test-fixture.ts";

// #647（界面重做 U10）验收测试（下）：项目卡样式与字号、第二行不带状态词、读屏完整细分状态、
// 工作组缩进与普通终端默认收起、补画 7-1 空列表，以及 #613 390×844 安全区与 1280×800 视口不回归。

const SIDEBAR_SCOPE = "aside.board-sidebar";
const MOBILE_HOME_SCOPE = ".board-narrow-home";
const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;
const STATUS_WORD_RE = /(?:等你|处理中|待查看|完成|出错|未知|\bwaiting\b|\bprocessing\b|\bnew reply\b|\bdone\b|\berror\b|\bunknown\b)/iu;

const STYLE_SPECS: readonly U10TerminalSpec[] = [
  {
    address: "t1",
    name: "card-working",
    project: "style-repo",
    status: "working",
    activity: "正在扫描样式文件",
    labels: { [PIN_LABEL_KEY]: "1700000001000" },
  },
  {
    address: "t2",
    name: "card-waiting",
    project: "style-repo",
    status: "blocked",
    blockedKind: "permission",
    activity: "运行 pnpm test",
  },
  {
    address: "t3",
    name: "card-done",
    project: "style-repo",
    status: "done",
    activity: "已更新项目卡布局",
  },
  {
    address: "t4",
    name: "card-error",
    project: "style-repo",
    status: "error",
    activity: "构建脚本退出码 1",
  },
];

const STYLE_ROW_QUERIES: readonly RowStyleQuery[] = [
  { terminalId: "m1:t1", name: "card-working", activity: "正在扫描样式文件" },
  { terminalId: "m1:t2", name: "card-waiting", activity: "运行 pnpm test" },
  { terminalId: "m1:t3", name: "card-done", activity: "已更新项目卡布局" },
  { terminalId: "m1:t4", name: "card-error", activity: "构建脚本退出码 1" },
];

const TREE_AND_PLAIN_SPECS: readonly U10TerminalSpec[] = [
  {
    address: "t1",
    name: "lead-one",
    project: "tree-repo",
    status: "working",
    activity: "汇总工作组进度",
    parent: null,
    labels: { role: "lead", group: "g1", [PIN_LABEL_KEY]: "1700000001000" },
  },
  {
    address: "t2",
    name: "worker-one",
    project: "tree-repo",
    status: "working",
    activity: "执行单元测试",
    parent: "t1",
    labels: { role: "worker.simple", group: "g1" },
  },
  { address: "t3", name: "plain-shell-a", project: "tree-repo", program: "shell", parent: null },
  { address: "t4", name: "plain-shell-b", project: "tree-repo", program: "shell", parent: null },
];

const VIEWPORT_SPECS: readonly U10TerminalSpec[] = [
  {
    address: "t1",
    name: "very-long-agent-name-for-mobile-overflow-check",
    project: "overflow-check-project-alpha",
    status: "working",
    activity: "正在运行一个特别长的命令行检查用来确认手机视口下项目卡不会横向溢出",
  },
  {
    address: "t2",
    name: "wait-mobile-agent",
    project: "overflow-check-project-alpha",
    status: "blocked",
    blockedKind: "permission",
    activity: "pnpm run check --filter @orca-board/board",
  },
  { address: "t3", name: "plain-mobile-shell", project: "overflow-check-project-alpha", program: "shell" },
  { address: "t4", name: "second-project-agent", project: "overflow-check-project-beta", status: "idle" },
];

function requireRow(rows: readonly RowVisual[], terminalId: string): RowVisual {
  const hit = rows.find((r) => r.terminalId === terminalId);
  if (hit === undefined) throw new Error(`row ${terminalId} not measured`);
  return hit;
}

function isOpaqueColor(bg: string): boolean {
  return bg !== "" && bg !== "transparent" && !/^rgba\([^)]*,\s*0(?:\.0+)?\)$/u.test(bg);
}

function assertStyleRowActivity(row: RowVisual, query: RowStyleQuery): void {
  expect(row.found, `AI 行 ${query.name} 可见`).toBe(true);
  expect(row.nameFontSize, `AI 名 ${query.name} 计算字号为 15px`).toBeCloseTo(15, 1);
  if (query.terminalId === "m1:t2") {
    expect(row.activityText, `停在批准上且无待批内容时，${query.name} 第二行不出现终端原话「${query.activity}」`).toBeNull();
    return;
  }
  expect(row.activityText, `AI 行 ${query.name} 第二行显示在干什么（activity）`).toContain(query.activity);
  expect(row.activityText ?? "", `AI 行 ${query.name} 第二行不包含状态词`).not.toMatch(STATUS_WORD_RE);
  expect(row.activityFontSize, `AI 行 ${query.name} 说明字号为 13px`).toBeCloseTo(13, 1);
  expect(
    row.activityTop ?? -1,
    `AI 行 ${query.name} 说明应在名字下方第二行（descTop=${String(row.activityTop)} vs nameBottom=${String(row.nameBottom)}）`,
  ).toBeGreaterThanOrEqual((row.nameBottom ?? 0) - 4);
}

it("#647 验收 3（项目卡样式与字号、第二行不带状态词、读屏完整状态）：无描边浅底色卡与行、17px粗/15px/13px、第二行仅显示 activity、等你行读屏写全「等你 · 要批准」", async () => {
  await withU10Board(STYLE_SPECS, async ({ openDesktop }) => {
    const page = await openDesktop("zh-CN");
    await waitForBoardReady(page);
    await waitOpenDetail(page, "agent", "card-working");
    await parkMouse(page, DESKTOP_VIEWPORT);

    const styles = await readCardAndRowStyles(page, SIDEBAR_SCOPE, "style-repo", STYLE_ROW_QUERIES);
    expect(styles.found, "style-repo 项目卡可见").toBe(true);
    expect(styles.cardMaxBorderPx, "项目卡四边无描边（边框宽度 0px）").toBe(0);
    expect(isOpaqueColor(styles.cardBg), `项目卡有浅底色（非透明，实测 ${styles.cardBg}）`).toBe(true);
    expect(styles.cardBg, `项目卡底色应区别于外层底色（卡 ${styles.cardBg} vs 外层 ${styles.outerBg}）`).not.toBe(
      styles.outerBg,
    );
    expect(styles.projectNameFontSize, "项目名计算字号为 17px").toBeCloseTo(17, 1);
    expect(styles.projectNameFontWeight ?? 0, "项目名加粗（>= 600）").toBeGreaterThanOrEqual(600);

    const selectedRow = requireRow(styles.rows, "m1:t1");
    const waitingRow = requireRow(styles.rows, "m1:t2");
    const doneRow = requireRow(styles.rows, "m1:t3");

    expect(isOpaqueColor(selectedRow.rowBg), `选中行有浅底色（实测 ${selectedRow.rowBg}）`).toBe(true);
    expect(selectedRow.rowBg, "选中行底色应区别于普通行底色").not.toBe(doneRow.rowBg);
    expect(selectedRow.rowBg, "选中行底色应区别于项目卡底色").not.toBe(styles.cardBg);
    expect(selectedRow.rowMaxBorderPx, "选中行无描边（边框宽度 0px）").toBe(0);

    expect(isOpaqueColor(waitingRow.rowBg), `等你行有浅底色（实测 ${waitingRow.rowBg}）`).toBe(true);
    expect(waitingRow.rowBg, "等你行底色应区别于普通行底色").not.toBe(doneRow.rowBg);
    expect(waitingRow.rowBg, "等你行底色应区别于项目卡底色").not.toBe(styles.cardBg);
    expect(waitingRow.rowMaxBorderPx, "等你行无描边（边框宽度 0px）").toBe(0);

    for (const query of STYLE_ROW_QUERIES) {
      assertStyleRowActivity(requireRow(styles.rows, query.terminalId), query);
    }
    const waitingRowText = await page.locator(`${SIDEBAR_SCOPE} [data-terminal-id="m1:t2"]`).innerText();
    expect(waitingRowText, "card-waiting 行内可见文字不出现终端原话「运行 pnpm test」").not.toContain("运行 pnpm test");

    expect(
      waitingRow.accessibleStatusTexts.some((text) => text.includes("等你 · 要批准")),
      `等你的 AI 行 aria-label 或 title 应写全「等你 · 要批准」（实测：${JSON.stringify(waitingRow.accessibleStatusTexts)}）`,
    ).toBe(true);
  });
});

it("#647 验收 4（工作组缩进与普通终端默认收起）：工作组子项比父项右缩进；「普通终端 2 个」默认收起，点击后展开显示普通终端行", async () => {
  await withU10Board(TREE_AND_PLAIN_SPECS, async ({ openDesktop }) => {
    const page = await openDesktop("zh-CN");
    await waitForBoardReady(page);
    await waitOpenDetail(page, "agent", "lead-one");

    const lefts = await readNameLeftPositions(page, SIDEBAR_SCOPE, ["lead-one", "worker-one"]);
    expect(lefts["lead-one"], "父项 lead-one 可见").not.toBeNull();
    expect(lefts["worker-one"], "子项 worker-one 可见").not.toBeNull();
    expect(
      (lefts["worker-one"] ?? 0) - (lefts["lead-one"] ?? 0),
      `工作组子项 worker-one 应比父项 lead-one 右缩进（子 ${String(lefts["worker-one"])} vs 父 ${String(lefts["lead-one"])}）`,
    ).toBeGreaterThan(4);

    const sidebar = page.locator(SIDEBAR_SCOPE);
    const plainToggle = sidebar.locator('[data-testid^="plain-terminals-toggle-"]').first();
    await plainToggle.waitFor({ state: "visible", timeout: 5_000 });
    expect(await plainToggle.getAttribute("aria-expanded"), "普通终端行默认收起").toBe("false");
    expect((await plainToggle.innerText()).replace(/\s+/gu, " ").trim(), "普通终端行显示「普通终端 2 个」").toMatch(
      /普通终端\s*2\s*个/u,
    );
    expect(await sidebar.locator('[data-terminal-id="m1:t3"]').filter({ visible: true }).count(), "收起时不显示 plain-shell-a").toBe(0);
    expect(await sidebar.locator('[data-terminal-id="m1:t4"]').filter({ visible: true }).count(), "收起时不显示 plain-shell-b").toBe(0);

    await plainToggle.click();
    await expect
      .poll(
        async () => ({
          expanded: await plainToggle.getAttribute("aria-expanded"),
          shellA: await sidebar.locator('[data-terminal-id="m1:t3"]').filter({ visible: true }).count(),
          shellB: await sidebar.locator('[data-terminal-id="m1:t4"]').filter({ visible: true }).count(),
        }),
        { message: "点击普通终端行后展开并显示两个普通终端", timeout: 5_000 },
      )
      .toEqual({ expanded: "true", shellA: 1, shellB: 1 });
  });
});

it("#647 验收 5（补画 7-1 空列表）：无任何在跑 AI 时，手机 390×844 与电脑 1280×800 均显示「现在没有在跑的 AI」且底部入口行可见", async () => {
  await withU10Board([], async ({ openMobile, openDesktop }) => {
    const mobilePage = await openMobile("zh-CN");
    await waitForBoardReady(mobilePage);
    const mobileEmpty = mobilePage.getByTestId("board-empty").filter({ visible: true }).first();
    await mobileEmpty.waitFor({ state: "visible", timeout: 6_000 });
    expect(await mobileEmpty.innerText(), "手机空列表显示「现在没有在跑的 AI」").toContain("现在没有在跑的 AI");
    await mobilePage.getByTestId("sidebar-bottom-entries").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 });

    const desktopPage = await openDesktop("zh-CN");
    await waitForBoardReady(desktopPage);
    const desktopEmpty = desktopPage.getByTestId("board-empty").filter({ visible: true }).first();
    await desktopEmpty.waitFor({ state: "visible", timeout: 6_000 });
    expect(await desktopEmpty.innerText(), "电脑空列表显示「现在没有在跑的 AI」").toContain("现在没有在跑的 AI");
    await desktopPage.getByTestId("sidebar-bottom-entries").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 });
  });
});

it("#647 验收 6（#613 共用验收）：390×844 注入安全区无横向溢出（收起与展开项目卡后均不溢出），1280×800 不回归", async () => {
  await withU10Board(VIEWPORT_SPECS, async ({ openMobile, openDesktop }) => {
    const mobilePage = await openMobile("zh-CN");
    await waitForBoardReady(mobilePage);
    await setSafeAreaInsets(mobilePage, SAFE_TOP_PX, SAFE_BOTTOM_PX);

    const collapsedMetrics = await readViewportMetrics(mobilePage);
    expect(collapsedMetrics.scrollWidth, "390×844 安全区下收起态无横向溢出").toBeLessThanOrEqual(
      collapsedMetrics.clientWidth + 1,
    );
    expect(collapsedMetrics.scrollHeight, "390×844 安全区下列表壳锁视口不产生外层纵滚").toBeLessThanOrEqual(
      collapsedMetrics.innerHeight + 1,
    );

    await clickProjectToggle(mobilePage, MOBILE_HOME_SCOPE, "overflow-check-project-alpha");
    await mobilePage.locator('[data-terminal-id="m1:t1"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 });
    const expandedMetrics = await readViewportMetrics(mobilePage);
    expect(expandedMetrics.scrollWidth, "390×844 安全区下展开长名项目卡后仍无横向溢出").toBeLessThanOrEqual(
      expandedMetrics.clientWidth + 1,
    );

    const desktopPage = await openDesktop("zh-CN");
    await waitForBoardReady(desktopPage);
    await desktopPage.locator(SIDEBAR_SCOPE).waitFor({ state: "visible", timeout: 5_000 });
    await clickProjectToggle(desktopPage, SIDEBAR_SCOPE, "overflow-check-project-alpha");
    const desktopMetrics = await readViewportMetrics(desktopPage);
    expect(desktopMetrics.scrollWidth, "1280×800 桌面不回归：无横向溢出").toBeLessThanOrEqual(
      desktopMetrics.clientWidth + 1,
    );
    expect(desktopMetrics.scrollHeight, "1280×800 桌面不回归：视口锁定").toBeLessThanOrEqual(
      desktopMetrics.innerHeight + 1,
    );
  });
});
