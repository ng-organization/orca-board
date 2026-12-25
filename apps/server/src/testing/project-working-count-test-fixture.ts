// 浏览器测试夹具：项目标题处理中数量与「等你回应」颜色一致。
// 复用真后台 + 假 herdr-core + 预打包看板，只用编造的项目名、机器名和假数据。
import type { Page } from "playwright-core";
import { z } from "zod";
import { openDesktopSidebar, openPhoneDrawer } from "./board-activity-waiting-1125-test-fixture.ts";
import { bootStalledScene } from "./board-stalled-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { claudeAt, type WatchdogRig } from "./watchdog-1168-test-fixture.ts";
import { silentClaude } from "./watchdog-parked-wait-test-fixture.ts";

const VIEW_CONFIG = {
  desktop: { viewport: { width: 1280, height: 800 }, hasTouch: false, scope: "aside.board-sidebar", open: openDesktopSidebar },
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, scope: '[role="dialog"]', open: openPhoneDrawer },
} as const;

export type ViewMode = keyof typeof VIEW_CONFIG;

const HeaderFactsSchema = z.object({
  visibleCountText: z.string(),
  accessibleCountText: z.string(),
  hasSpinner: z.boolean(),
  spinnerAriaHidden: z.string().nullable(),
  waitingBadgeText: z.string().nullable(),
  countWraps: z.boolean(),
  countClipped: z.boolean(),
  headerFits: z.boolean(),
  pageOverflow: z.boolean(),
  spinningRowCount: z.number(),
});

type ProjectHeaderFacts = z.infer<typeof HeaderFactsSchema>;

const ColorFactsSchema = z.object({
  waitingOwnerColor: z.string().nullable(),
  stalledColor: z.string().nullable(),
});

type RowColorFacts = z.infer<typeof ColorFactsSchema>;

const READ_HEADER_SCRIPT = `((scopeSelector, projectName) => {
  const scope = [...document.querySelectorAll(scopeSelector)].find((el) => el.checkVisibility());
  if (!scope) return null;
  const section = [...scope.querySelectorAll('section[data-project-name]')].find(
    (el) => el.getAttribute('data-project-name') === projectName && el.checkVisibility(),
  );
  if (!section) return null;
  const header = section.querySelector('[data-testid^="project-row-"]');
  if (!header) return null;
  const rightGroup = header.querySelector('span.ml-auto');
  if (!rightGroup) return null;
  const waitingBadge = rightGroup.querySelector('[data-testid^="project-waiting-mark-"]');
  const countNode = [...rightGroup.children].find((child) => child !== waitingBadge);
  if (!countNode) return null;

  const visibleClone = countNode.cloneNode(true);
  for (const hidden of visibleClone.querySelectorAll('.sr-only, [aria-hidden="true"], [hidden]')) {
    hidden.remove();
  }
  const visibleCountText = (visibleClone.textContent ?? '').replace(/\\s+/g, ' ').trim();
  const ariaLabel = countNode.getAttribute('aria-label') ?? countNode.querySelector('[aria-label]')?.getAttribute('aria-label') ?? '';
  const accessibleCountText = [ariaLabel, (countNode.textContent ?? '').replace(/\\s+/g, ' ').trim()].filter(Boolean).join(' ');
  const spinner = [...countNode.querySelectorAll('svg')].find((svg) => svg.classList.contains('animate-spin')) ?? null;

  const range = document.createRange();
  range.selectNodeContents(countNode);
  const textRects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
  const lineTops = new Set(textRects.map((r) => Math.round(r.top / 6)));
  const countRect = countNode.getBoundingClientRect();
  const headerRect = header.getBoundingClientRect();
  const spinningRowCount = [...section.querySelectorAll('[role="treeitem"][data-terminal-id] [data-status-dot="working"] svg.animate-spin')].filter(
    (svg) => svg.checkVisibility(),
  ).length;

  return {
    visibleCountText,
    accessibleCountText,
    hasSpinner: spinner !== null,
    spinnerAriaHidden: spinner ? spinner.getAttribute('aria-hidden') : null,
    waitingBadgeText: waitingBadge ? (waitingBadge.textContent ?? '').trim() : null,
    countWraps: lineTops.size > 1,
    countClipped: countRect.right > headerRect.right + 1,
    headerFits: header.scrollWidth <= header.clientWidth + 1,
    pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    spinningRowCount,
  };
})`;

export async function readProjectHeaderFacts(
  page: Page,
  mode: ViewMode,
  projectName: string,
): Promise<ProjectHeaderFacts | null> {
  const { scope } = VIEW_CONFIG[mode];
  const raw: unknown = await page.evaluate(
    `${READ_HEADER_SCRIPT}(${JSON.stringify(scope)}, ${JSON.stringify(projectName)})`,
  );
  if (raw === null) return null;
  return HeaderFactsSchema.parse(raw);
}

const READ_COLORS_SCRIPT = `((scopeSelector, waitingText, stalledPrefix) => {
  const scope = [...document.querySelectorAll(scopeSelector)].find((el) => el.checkVisibility());
  if (!scope) return { waitingOwnerColor: null, stalledColor: null };
  const findLeafColor = (predicate) => {
    for (const el of scope.querySelectorAll('[role="treeitem"][data-terminal-id] *')) {
      if (!el.checkVisibility()) continue;
      if (el.children.length > 0) continue;
      const text = (el.textContent ?? '').trim();
      if (predicate(text)) return getComputedStyle(el).color;
    }
    return null;
  };
  return {
    waitingOwnerColor: findLeafColor((text) => text === waitingText),
    stalledColor: findLeafColor((text) => text.startsWith(stalledPrefix)),
  };
})`;

export async function readWaitingAndStalledColors(
  page: Page,
  mode: ViewMode,
  waitingText: string,
  stalledPrefix: string,
): Promise<RowColorFacts> {
  const { scope } = VIEW_CONFIG[mode];
  const raw: unknown = await page.evaluate(
    `${READ_COLORS_SCRIPT}(${JSON.stringify(scope)}, ${JSON.stringify(waitingText)}, ${JSON.stringify(stalledPrefix)})`,
  );
  return ColorFactsSchema.parse(raw);
}

export async function toggleProjectCard(
  page: Page,
  mode: ViewMode,
  projectName: string,
): Promise<void> {
  const { scope, hasTouch } = VIEW_CONFIG[mode];
  const trigger = page
    .locator(`${scope} section[data-project-name="${projectName}"] [data-testid^="project-row-"] button`)
    .first();
  await trigger.waitFor({ state: "visible", timeout: 5_000 });
  if (hasTouch) {
    await trigger.tap();
  } else {
    await trigger.click();
  }
}

interface WorkingCountSceneOptions {
  readonly stalledMinutes: number;
  readonly clockNowMs: number;
}

export async function withWorkingCountScene(
  options: WorkingCountSceneOptions,
  body: (ctx: {
    readonly rig: WatchdogRig;
    readonly openPage: (mode: ViewMode, locale: "zh-CN" | "en") => Promise<Page>;
  }) => Promise<void>,
): Promise<void> {
  await withBoardTools(async (tools) => {
    const rig = await bootStalledScene({
      boardDistDir: tools.distDir,
      terminals: [
        claudeAt("t1", { name: "worker-alpha" }),
        claudeAt("t2", { name: "worker-beta" }),
        silentClaude("t3", null, options.stalledMinutes, { name: "worker-gamma" }),
        claudeAt("t4", {
          name: "worker-delta",
          status: { state: "blocked", app: "claude-code", kind: "permission", msg: "Waiting for approval" },
        }),
        claudeAt("t5", {
          name: "worker-epsilon",
          status: { state: "idle", app: "claude-code", msg: "Ready" },
        }),
      ],
    });
    rig.scene.core.clock.nowMs = options.clockNowMs;
    try {
      await body({
        rig,
        openPage: async (mode, locale) => {
          const view = VIEW_CONFIG[mode];
          const page = await tools.openBoard(rig.server, locale, {
            viewport: view.viewport,
            hasTouch: view.hasTouch,
          });
          await view.open(page);
          return page;
        },
      });
    } finally {
      await rig.stop();
    }
  });
}
