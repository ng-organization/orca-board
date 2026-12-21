import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  boxOf,
  inMainArea,
  readLeftColumnBox,
  withShellBoard,
  type Box,
  type ShellTerminal,
} from "./board-shell-test-fixture.ts";

// #641 验收标准第 4、5 条：五种情况下入口不断与全局顶栏退场，以及电脑 1280×800 左栏常开、空提示与内容宽度 ≤ 1280px 居中（#1122）。

const MOBILE = { width: 390, height: 844 } as const;
const DESKTOP = { width: 1280, height: 800 } as const;
const DESKTOP_CONTENT_MAX_PX = 1280;

const TERMINALS: readonly ShellTerminal[] = [
  { address: "t1", name: "alpha-working", project: "alpha-repo", status: "working" },
  { address: "t2", name: "alpha-waiting", project: "alpha-repo", status: "blocked" },
  { address: "t3", name: "beta-idle", project: "beta-repo", status: "idle" },
];

const ViewportOverflowSchema = z.object({
  innerHeight: z.number(),
  scrollHeight: z.number(),
  scrollWidth: z.number(),
  clientWidth: z.number(),
});

const StageCenteringSchema = z.object({
  width: z.number(),
  left: z.number(),
  right: z.number(),
  leftGap: z.number(),
  rightGap: z.number(),
  usedOwnStageHost: z.boolean(),
});

async function readOverflow(page: Page): Promise<z.infer<typeof ViewportOverflowSchema>> {
  await settleFrames(page);
  return ViewportOverflowSchema.parse(await page.evaluate(`(() => {
    const d = document.documentElement;
    return {
      innerHeight: window.innerHeight,
      scrollHeight: d.scrollHeight,
      scrollWidth: d.scrollWidth,
      clientWidth: d.clientWidth,
    };
  })()`));
}

async function readCenteringRightOfColumn(
  page: Page,
  testId: string,
  columnRight: number,
): Promise<z.infer<typeof StageCenteringSchema>> {
  await settleFrames(page);
  return StageCenteringSchema.parse(await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="${testId}"]');
    if (el === null) throw new Error("missing testid ${testId}");
    const r = el.getBoundingClientRect();
    let host = el.parentElement;
    while (host !== null && host.getBoundingClientRect().width <= r.width + 4) host = host.parentElement;
    if (host !== null) {
      const h = host.getBoundingClientRect();
      const cs = getComputedStyle(host);
      const innerLeft = h.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
      const innerRight = h.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
      if (innerLeft >= ${String(columnRight)} - 2) {
        return {
          width: r.width,
          left: r.left,
          right: r.right,
          leftGap: r.left - innerLeft,
          rightGap: innerRight - r.right,
          usedOwnStageHost: true,
        };
      }
    }
    return {
      width: r.width,
      left: r.left,
      right: r.right,
      leftGap: r.left - ${String(columnRight)},
      rightGap: window.innerWidth - r.right,
      usedOwnStageHost: false,
    };
  })()`));
}

async function waitForReadyWorkspace(page: Page): Promise<void> {
  await page
    .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]')
    .filter({ visible: true })
    .first()
    .waitFor({ state: "visible", timeout: 8_000 });
}

async function assertNoGlobalHeader(page: Page, contextLabel: string): Promise<void> {
  expect.soft(await page.locator(".board-header").count(), `${contextLabel}：无全局 .board-header`).toBe(0);
  expect.soft(await page.getByTestId("connection-status").count(), `${contextLabel}：无连接状态小标`).toBe(0);
}

async function closeDevicesPage(page: Page): Promise<void> {
  const drawerTrigger = page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first();
  if (await drawerTrigger.isVisible()) {
    await drawerTrigger.click();
    await page.locator('[role="dialog"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 });
  }
  const devicesBtn = page.getByTestId("devices-open-button").filter({ visible: true }).first();
  await devicesBtn.waitFor({ state: "visible", timeout: 5_000 });
  await devicesBtn.click();
}

async function assertDevicesAndLocalePersist(page: Page, contextLabel: string, waitAfterReload: () => Promise<void>): Promise<void> {
  const devicesBtn = page.getByTestId("devices-open-button").filter({ visible: true }).first();
  await devicesBtn.waitFor({ state: "visible", timeout: 5_000 });
  await devicesBtn.click();
  await page.getByTestId("devices-view").waitFor({ state: "visible", timeout: 5_000 });
  await closeDevicesPage(page);
  await waitAfterReload();

  const localeBtn = page.getByTestId("locale-toggle").filter({ visible: true }).first();
  await localeBtn.waitFor({ state: "visible", timeout: 5_000 });
  await localeBtn.click();
  await expect.poll(() => page.evaluate("document.documentElement.lang"), {
    message: `${contextLabel}：点击中/EN 后立即切英文`,
    timeout: 3_000,
  }).toBe("en");

  await page.reload();
  await waitAfterReload();
  await expect.poll(() => page.evaluate("document.documentElement.lang"), {
    message: `${contextLabel}：刷新后记住英文语言`,
    timeout: 3_000,
  }).toBe("en");
}

function assertCenteredInStage(metrics: z.infer<typeof StageCenteringSchema>, label: string): void {
  const tolerance = metrics.usedOwnStageHost ? 4 : 24;
  expect.soft(
    Math.abs(metrics.leftGap - metrics.rightGap),
    `${label}水平居中（左 ${metrics.leftGap.toFixed(1)}px，右 ${metrics.rightGap.toFixed(1)}px）`,
  ).toBeLessThanOrEqual(tolerance);
}

async function requireLeftColumn(page: Page, label: string): Promise<Box> {
  const column = await readLeftColumnBox(page);
  expect(column, `${label}：左栏常开可见`).not.toBeNull();
  if (column === null) throw new Error("left column missing");
  return column;
}

it("#641 验收 4（入口不断：手机 390×844 与电脑 1280×800）：无全局顶栏与连接小标，设备与中/EN入口可用且刷新记住语言", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    const mobilePage = await openBoard({ viewport: MOBILE, locale: "zh-CN", waitForList: false });
    await waitForReadyWorkspace(mobilePage);
    await assertNoGlobalHeader(mobilePage, "手机 390×844");
    await assertDevicesAndLocalePersist(mobilePage, "手机 390×844", () => waitForReadyWorkspace(mobilePage));
    await mobilePage.context().close();

    const desktopPage = await openBoard({ viewport: DESKTOP, locale: "zh-CN", waitForList: false });
    await waitForReadyWorkspace(desktopPage);
    await assertNoGlobalHeader(desktopPage, "电脑 1280×800");
    await assertDevicesAndLocalePersist(desktopPage, "电脑 1280×800", () => waitForReadyWorkspace(desktopPage));
    expect(await desktopPage.evaluate("document.documentElement.lang"), "电脑端刷新后保持英文").toBe("en");
    await desktopPage.context().close();
  });
});

it("#641 验收 4（入口不断：没登录配对页）：无全局顶栏与设备入口，中/EN 可点击切换且刷新仍记住", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    const page = await openBoard({ viewport: MOBILE, locale: "zh-CN", signIn: false });
    await page.getByTestId("auth-required").waitFor({ state: "visible", timeout: 5_000 });
    await assertNoGlobalHeader(page, "未登录配对页");
    expect.soft(await page.getByTestId("devices-open-button").filter({ visible: true }).count(), "未登录时不显示设备入口").toBe(0);

    const localeBtn = page.getByTestId("locale-toggle").filter({ visible: true }).first();
    await localeBtn.waitFor({ state: "visible", timeout: 5_000 });
    await localeBtn.click();
    await expect.poll(() => page.evaluate("document.documentElement.lang"), { timeout: 3_000 }).toBe("en");
    await page.getByText("Pair this device", { exact: true }).waitFor({ state: "visible", timeout: 3_000 });

    await page.reload();
    await page.getByTestId("auth-required").waitFor({ state: "visible", timeout: 5_000 });
    expect(await page.evaluate("document.documentElement.lang"), "未登录页刷新后保持英文").toBe("en");
    expect(await page.getByText("Pair this device", { exact: true }).isVisible(), "未登录页刷新后仍为英文文案").toBe(true);
  });
});

it("#641 验收 4（入口不断：空看板 0 个 AI）：手机与电脑均无全局顶栏，设备与中/EN入口可用且刷新记住语言", async () => {
  await withShellBoard([], async ({ openBoard }) => {
    for (const [label, viewport] of [["空看板手机", MOBILE], ["空看板电脑", DESKTOP]] as const) {
      const page = await openBoard({ viewport, locale: "zh-CN", waitForList: false });
      const waitEmpty = async (): Promise<void> => {
        await page.getByTestId("board-empty").waitFor({ state: "visible", timeout: 5_000 });
      };
      await waitEmpty();
      await assertNoGlobalHeader(page, label);
      await assertDevicesAndLocalePersist(page, label, waitEmpty);
      expect(await page.evaluate("document.documentElement.lang"), `${label}刷新后记住语言`).toBe("en");
      await page.context().close();
    }
  });
});

it("#641 验收 4（入口不断：加载中）：快照未到达时无全局顶栏，设备与中/EN入口可用且刷新记住语言", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard, proxy }) => {
    const firstGate = proxy.dropActiveSseAndGateNextReconnect();
    let secondGate: ReturnType<typeof proxy.dropActiveSseAndGateNextReconnect> | null = null;
    try {
      const page = await openBoard({ viewport: MOBILE, locale: "zh-CN", waitForList: false });
      await firstGate.nextRequestReady;
      await page.getByTestId("board-loading").waitFor({ state: "visible", timeout: 5_000 });
      await assertNoGlobalHeader(page, "加载中");

      const devicesBtn = page.getByTestId("devices-open-button").filter({ visible: true }).first();
      await devicesBtn.waitFor({ state: "visible", timeout: 5_000 });
      await devicesBtn.click();
      await page.getByTestId("devices-view").waitFor({ state: "visible", timeout: 5_000 });
      await closeDevicesPage(page);
      await page.getByTestId("board-loading").waitFor({ state: "visible", timeout: 5_000 });

      const localeBtn = page.getByTestId("locale-toggle").filter({ visible: true }).first();
      await localeBtn.waitFor({ state: "visible", timeout: 5_000 });
      await localeBtn.click();
      await expect.poll(() => page.evaluate("document.documentElement.lang"), { timeout: 3_000 }).toBe("en");

      secondGate = proxy.dropActiveSseAndGateNextReconnect();
      await page.reload();
      await secondGate.nextRequestReady;
      await page.getByTestId("board-loading").waitFor({ state: "visible", timeout: 5_000 });
      expect(await page.evaluate("document.documentElement.lang"), "加载中刷新后记住语言").toBe("en");
    } finally {
      firstGate.release();
      if (secondGate !== null) secondGate.release();
    }
  });
});

it("#641 验收 5（电脑 1280×800）：左栏常开无三条杠，未选时右侧居中提示不重复列表，选中后内容不超 1280px 居中且无溢出", async () => {
  await withShellBoard(TERMINALS, async ({ openBoard }) => {
    const page = await openBoard({ viewport: DESKTOP, locale: "zh-CN", waitForList: false });
    await waitForReadyWorkspace(page);

    const columnBefore = await requireLeftColumn(page, "未选对话");
    expect.soft(await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).count(), "电脑端无三条杠按钮").toBe(0);
    expect.soft((await inMainArea(page, page.getByTestId("project-list"))).length, "未选对话时右侧不再放项目列表").toBe(0);

    const emptyHint = page.getByTestId("desktop-empty-selection").filter({ visible: true });
    await emptyHint.waitFor({ state: "visible", timeout: 5_000 });
    const hintBox = await boxOf(emptyHint);
    expect.soft(hintBox.left, "空提示位于左栏右侧").toBeGreaterThanOrEqual(columnBefore.right - 1);
    assertCenteredInStage(await readCenteringRightOfColumn(page, "desktop-empty-selection", columnBefore.right), "未选对话空提示");

    const beforeOverflow = await readOverflow(page);
    expect.soft(beforeOverflow.scrollWidth, "未选对话无横向溢出").toBeLessThanOrEqual(beforeOverflow.clientWidth + 1);
    expect.soft(beforeOverflow.scrollHeight, "未选对话无纵向溢出").toBeLessThanOrEqual(beforeOverflow.innerHeight + 1);

    const alphaToggle = page.getByTestId("sidebar-project-list").locator('[data-testid^="project-section-"][data-project-name="alpha-repo"] [data-testid^="project-row-"] [aria-expanded="false"]').first();
    if ((await alphaToggle.count()) > 0) await alphaToggle.click();
    await page.getByTestId("sidebar-project-list").getByText("alpha-working", { exact: true }).first().click();
    await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 5_000 });

    const columnAfter = await requireLeftColumn(page, "选中对话后");
    expect.soft(await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).count(), "选中对话后仍无三条杠").toBe(0);
    expect.soft(await page.getByTestId("desktop-empty-selection").filter({ visible: true }).count(), "选中对话后隐藏空提示").toBe(0);

    const convMetrics = await readCenteringRightOfColumn(page, "conversation-view", columnAfter.right);
    expect.soft(convMetrics.left, "对话内容在左栏右侧").toBeGreaterThanOrEqual(columnAfter.right - 1);
    expect.soft(convMetrics.width, `右侧内容宽度（${convMetrics.width.toFixed(1)}px）不超过 1280px`).toBeLessThanOrEqual(DESKTOP_CONTENT_MAX_PX + 1);
    assertCenteredInStage(convMetrics, "选中对话内容区");

    const afterOverflow = await readOverflow(page);
    expect.soft(afterOverflow.scrollWidth, "选中对话后无横向溢出").toBeLessThanOrEqual(afterOverflow.clientWidth + 1);
    expect(afterOverflow.scrollHeight, "选中对话后无纵向溢出").toBeLessThanOrEqual(afterOverflow.innerHeight + 1);
  });
});
