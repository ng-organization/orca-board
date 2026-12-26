import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { readOpenDetail, waitOpenDetail } from "./board-pin-sidebar-test-fixture.ts";
import {
  clickProjectToggle,
  isAmberColor,
  readPinAndProjectLayout,
  type LayoutMatchPatterns,
  type ProjectLayoutItem,
} from "./board-u10-project-cards-dom-test-fixture.ts";
import {
  DESKTOP_VIEWPORT,
  PIN_LABEL_KEY,
  parkMouse,
  waitForBoardReady,
  withU10Board,
  type U10TerminalSpec,
} from "./board-u10-project-cards-test-fixture.ts";

// #647（界面重做 U10）验收测试（上）：置顶排序与两处图钉、项目默认收起（第 83 条，桌面与手机统一）。
//
// 外部定位约定（不绑死私有 CSS 类名，沿用仓库已有语义/testid）：
// - 项目块：`[data-testid="project-section-<id>"][data-project-name="<名>"]`
// - 项目头折叠开关：`[data-testid="project-row-<id>"]`（或项目头）内的 `[aria-expanded]`
// - 对话行：`[data-terminal-id="m1:<address>"]`
// - 两处图钉图标判定：项目头和被置顶对话行内各自存在可见图钉元素，支持以下任意一种规范实现：
//   1) `aria-label` / `title` 含「置顶 / 已置顶 / pin / pinned」；
//   2) `data-testid` 含 `pin` 或带 `data-pin-icon`（且非未置顶态 `aria-pressed="false"`）；
//   3) 位于项目名 / 对话名右侧同一行的 `<svg>` 图标（非收起箭头、非等你标记）。
// - 独立置顶分组 `[data-testid="pinned-section"]` 不应再存在。

const SIDEBAR_SCOPE = "aside.board-sidebar";
const MOBILE_HOME_SCOPE = ".board-narrow-home";
const MOBILE_DRAWER_SCOPE = '[data-testid="mobile-drawer-content"]';

const LAYOUT_PATTERNS: LayoutMatchPatterns = {
  pinWord: /置顶|pin/iu,
  pinnedRow: /已置顶|取消置顶|pinned|unpin/iu,
  waitingBadge: /\d+\s*个等你|\d+\s*waiting/iu,
};

const THREE_PROJECT_PIN_SPECS: readonly U10TerminalSpec[] = [
  { address: "t1", name: "alpha-one", project: "p1-alpha", status: "idle" },
  { address: "t2", name: "beta-alpha", project: "p2-beta", status: "idle" },
  { address: "t3", name: "beta-zebra", project: "p2-beta", status: "working", labels: { [PIN_LABEL_KEY]: "1700000001000" } },
  { address: "t4", name: "gamma-alpha", project: "p3-gamma", status: "idle" },
  { address: "t5", name: "gamma-zebra", project: "p3-gamma", status: "idle", labels: { [PIN_LABEL_KEY]: "1700000002000" } },
];

function buildFourProjectSpecs(withPin: boolean): readonly U10TerminalSpec[] {
  return [
    { address: "t1", name: "pinned-lead", project: "p1-pinned", status: "working", labels: withPin ? { [PIN_LABEL_KEY]: "1700000001000" } : {} },
    { address: "t2", name: "pinned-peer", project: "p1-pinned", status: "idle" },
    { address: "t3", name: "wait-ask", project: "p2-waiting", status: "blocked", blockedKind: "permission" },
    { address: "t4", name: "wait-peer", project: "p2-waiting", status: "idle" },
    { address: "t5", name: "idle-one", project: "p3-idle", status: "idle" },
    { address: "t6", name: "idle-two", project: "p3-idle", status: "idle" },
    { address: "t7", name: "work-one", project: "p4-working", status: "working" },
  ];
}

function findProject(projects: readonly ProjectLayoutItem[], name: string): ProjectLayoutItem {
  const hit = projects.find((p) => p.projectName === name);
  if (hit === undefined) throw new Error(`project ${name} not found in ${projects.map((p) => p.projectName).join(", ")}`);
  return hit;
}

async function readExpandSummary(
  page: Page,
  scope: string,
): Promise<Record<string, { readonly expanded: string | null; readonly rows: number }>> {
  const layout = await readPinAndProjectLayout(page, scope, LAYOUT_PATTERNS);
  return Object.fromEntries(layout.projects.map((p) => [p.projectName, { expanded: p.expanded, rows: p.visibleTerminalIds.length }]));
}

it("#647 验收 1（置顶不另分一组、按置顶先后排、两处图钉、项目第一行、默认点开）：3 个项目先钉第 2 个再钉第 3 个，顺序为 2、3、1，无 pinned-section，两处图钉可见且默认点开最早置顶对话", async () => {
  await withU10Board(THREE_PROJECT_PIN_SPECS, async ({ openDesktop }) => {
    const page = await openDesktop("zh-CN");
    await waitForBoardReady(page);
    await waitOpenDetail(page, "agent", "beta-zebra");
    await parkMouse(page, DESKTOP_VIEWPORT);

    await expect
      .poll(
        async () => {
          const l = await readPinAndProjectLayout(page, SIDEBAR_SCOPE, LAYOUT_PATTERNS);
          return { pinnedSectionCount: l.pinnedSectionCount, rowsBeforeFirstProject: l.rowsBeforeFirstProject, order: l.projects.map((p) => p.projectName) };
        },
        { message: "不应有独立 pinned-section，3 个项目顺序必须为 p2-beta、p3-gamma、p1-alpha", timeout: 6_000 },
      )
      .toEqual({ pinnedSectionCount: 0, rowsBeforeFirstProject: 0, order: ["p2-beta", "p3-gamma", "p1-alpha"] });

    const layout = await readPinAndProjectLayout(page, SIDEBAR_SCOPE, LAYOUT_PATTERNS);
    const p2 = findProject(layout.projects, "p2-beta");
    const p3 = findProject(layout.projects, "p3-gamma");
    const p1 = findProject(layout.projects, "p1-alpha");

    expect(p2.visibleTerminalIds[0], "p2-beta 中置顶的 beta-zebra 应排项目第一行").toBe("m1:t3");
    expect(p3.visibleTerminalIds[0], "p3-gamma 中置顶的 gamma-zebra 应排项目第一行").toBe("m1:t5");
    expect(p2.hasProjectPinIcon, "p2-beta 项目名旁应有小图钉图标").toBe(true);
    expect(p3.hasProjectPinIcon, "p3-gamma 项目名旁应有小图钉图标").toBe(true);
    expect(p1.hasProjectPinIcon, "未置顶的 p1-alpha 项目名旁不应有图钉图标").toBe(false);
    expect(p2.terminalPinIcons["m1:t3"], "beta-zebra 对话名字旁应有小图钉图标").toBe(true);
    expect(p2.terminalPinIcons["m1:t2"], "未置顶的 beta-alpha 行不应显示图钉图标").toBe(false);
    expect(p3.terminalPinIcons["m1:t5"], "gamma-zebra 对话名字旁应有小图钉图标").toBe(true);

    const detail = await readOpenDetail(page);
    expect(detail.kind, "打开看板默认点开最早置顶的 AI 对话").toBe("agent");
    expect(detail.title ?? "", "默认点开的应是最早置顶的 beta-zebra").toContain("beta-zebra");
  });
});

it("#647 验收 2（第 83 条 · 桌面端默认收起、收起态琥珀色等你、手动展开刷新持久化、AI 变等你不自动展开）：4 个项目置顶 1 个，打开只展开它", async () => {
  await withU10Board(buildFourProjectSpecs(true), async ({ core, openDesktop }) => {
    const page = await openDesktop("zh-CN");
    await waitForBoardReady(page);
    await waitOpenDetail(page, "agent", "pinned-lead");

    await expect
      .poll(() => readExpandSummary(page, SIDEBAR_SCOPE), { message: "4 个项目里只有含置顶对话的 p1-pinned 展开，其余 3 个默认收起", timeout: 6_000 })
      .toEqual({
        "p1-pinned": { expanded: "true", rows: 2 },
        "p2-waiting": { expanded: "false", rows: 0 },
        "p3-idle": { expanded: "false", rows: 0 },
        "p4-working": { expanded: "false", rows: 0 },
      });

    const initial = await readPinAndProjectLayout(page, SIDEBAR_SCOPE, LAYOUT_PATTERNS);
    const p2 = findProject(initial.projects, "p2-waiting");
    const p3 = findProject(initial.projects, "p3-idle");
    expect(p2.waitingText ?? "", "收起项目有 AI 等你时显示「1 个等你」").toMatch(/1\s*个等你/u);
    expect(isAmberColor(p2.waitingColor), `「1 个等你」应为琥珀色（实测 ${String(p2.waitingColor)}）`).toBe(true);
    expect(p3.headerText, "收起的项目行应显示 AI 数量").toMatch(/p3-idle\s*2$/iu);

    await clickProjectToggle(page, SIDEBAR_SCOPE, "p3-idle");
    await expect
      .poll(async () => (await readExpandSummary(page, SIDEBAR_SCOPE))["p3-idle"]?.expanded, { message: "手动点击 p3-idle 后应展开", timeout: 5_000 })
      .toBe("true");

    await page.reload();
    await waitForBoardReady(page);
    await expect
      .poll(() => readExpandSummary(page, SIDEBAR_SCOPE), { message: "刷新后手动展开的 p3-idle 仍保持展开，其余收起项目仍收起", timeout: 6_000 })
      .toEqual({
        "p1-pinned": { expanded: "true", rows: 2 },
        "p2-waiting": { expanded: "false", rows: 0 },
        "p3-idle": { expanded: "true", rows: 2 },
        "p4-working": { expanded: "false", rows: 0 },
      });

    core.setStatus("t7", "blocked", { blockedKind: "permission", activity: "运行 pnpm check" });
    await expect
      .poll(
        async () => {
          const p4 = findProject((await readPinAndProjectLayout(page, SIDEBAR_SCOPE, LAYOUT_PATTERNS)).projects, "p4-working");
          return { hasWaiting: /1\s*个等你/u.test(p4.waitingText ?? ""), expanded: p4.expanded, rows: p4.visibleTerminalIds.length };
        },
        { message: "收起项目里的 AI 变成等你后只更新「1 个等你」，项目不自动展开", timeout: 6_000 },
      )
      .toEqual({ hasWaiting: true, expanded: "false", rows: 0 });
  });
});

it("#647 验收 2（第 83 条 · 手机 390×844 统一默认收起）：无置顶满屏列表不再全展开、手动展开刷新仍展开；有置顶抽屉内同样仅展开置顶项目", async () => {
  await withU10Board(buildFourProjectSpecs(false), async ({ openMobile }) => {
    const page = await openMobile("zh-CN");
    await waitForBoardReady(page);

    await expect
      .poll(() => readExpandSummary(page, MOBILE_HOME_SCOPE), { message: "手机 390×844 无置顶满屏列表下 4 个项目默认全部收起，不再全展开", timeout: 6_000 })
      .toEqual({
        "p1-pinned": { expanded: "false", rows: 0 },
        "p2-waiting": { expanded: "false", rows: 0 },
        "p3-idle": { expanded: "false", rows: 0 },
        "p4-working": { expanded: "false", rows: 0 },
      });

    const mobileInitial = await readPinAndProjectLayout(page, MOBILE_HOME_SCOPE, LAYOUT_PATTERNS);
    expect(findProject(mobileInitial.projects, "p2-waiting").waitingText ?? "", "手机收起项目显示「1 个等你」").toMatch(/1\s*个等你/u);

    await clickProjectToggle(page, MOBILE_HOME_SCOPE, "p3-idle");
    await expect
      .poll(async () => (await readExpandSummary(page, MOBILE_HOME_SCOPE))["p3-idle"]?.expanded, { message: "手机手动点开 p3-idle 后应展开", timeout: 5_000 })
      .toBe("true");

    await page.reload();
    await waitForBoardReady(page);
    await expect
      .poll(async () => (await readExpandSummary(page, MOBILE_HOME_SCOPE))["p3-idle"]?.expanded, { message: "手机刷新后 p3-idle 仍保持展开", timeout: 6_000 })
      .toBe("true");
  });

  await withU10Board(buildFourProjectSpecs(true), async ({ openMobile }) => {
    const page = await openMobile("zh-CN");
    await waitOpenDetail(page, "agent", "pinned-lead");
    await page.getByTestId("mobile-drawer-trigger").click();
    await page.getByTestId("mobile-drawer-content").waitFor({ state: "visible", timeout: 6_000 });

    await expect
      .poll(() => readExpandSummary(page, MOBILE_DRAWER_SCOPE), { message: "手机抽屉内同样只有含置顶/正在看对话的 p1-pinned 展开，其余收起", timeout: 6_000 })
      .toEqual({
        "p1-pinned": { expanded: "true", rows: 2 },
        "p2-waiting": { expanded: "false", rows: 0 },
        "p3-idle": { expanded: "false", rows: 0 },
        "p4-working": { expanded: "false", rows: 0 },
      });
  });
});
