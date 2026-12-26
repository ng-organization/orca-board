import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveLocalProjectId, type ProjectSummary } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { z } from "zod";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { startServer } from "../index.ts";
import { MIN, NOW, REPO_PROJECT_ID, terminal } from "../service/board-activity-1124-test-fixture.ts";
import { FakeHerdrClient } from "../service/board-service-agent-writes-test-fixture.ts";
import { reportFakeTerminalStatus } from "./background-command-status-test-fixture.ts";
import { openDesktopSidebar, openPhoneDrawer } from "./board-activity-waiting-1125-test-fixture.ts";
import { bootStalledScene } from "./board-stalled-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { claudeAt, WatchdogScene, type WatchdogRig } from "./watchdog-1168-test-fixture.ts";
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
  titleTruncated: z.boolean(),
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

  const textRects = [];
  const walker = document.createTreeWalker(countNode, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (parent && parent.closest('.sr-only, [aria-hidden="true"], [hidden]') !== null) continue;
    if ((node.textContent ?? '').trim().length === 0) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      if (r.width > 1 && r.height > 1) textRects.push(r);
    }
  }
  const lineTops = new Set(textRects.map((r) => Math.round(r.top / 6)));
  const title = header.querySelector('h2');
  const titleTruncated = title !== null && title.scrollWidth > title.clientWidth + 1;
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
    titleTruncated,
    countWraps: lineTops.size > 1,
    countClipped: countRect.left < headerRect.left - 1 || countRect.right > headerRect.right + 1,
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

export async function setProjectExpanded(
  page: Page,
  mode: ViewMode,
  projectName: string,
  expanded: boolean,
): Promise<void> {
  const { scope, hasTouch } = VIEW_CONFIG[mode];
  const trigger = page
    .locator(`${scope} section[data-project-name="${projectName}"] [data-testid^="project-row-"] button`)
    .first();
  await trigger.waitFor({ state: "visible", timeout: 5_000 });
  const current = await trigger.getAttribute("aria-expanded");
  if (current === String(expanded)) return;
  if (hasTouch) {
    await trigger.tap();
  } else {
    await trigger.click();
  }
  await page
    .locator(
      `${scope} section[data-project-name="${projectName}"] [data-testid^="project-row-"] button[aria-expanded="${String(expanded)}"]`,
    )
    .first()
    .waitFor({ state: "visible", timeout: 5_000 });
}

interface WorkingCountSceneOptions {
  readonly stalledMinutes: number;
  readonly clockNowMs: number;
  readonly projectName?: string;
}

const FAST_POLL_TOML = "[herdr]\nmachine_poll_interval_ms = 200\n";

async function bootWorkingCountRig(
  boardDistDir: string,
  terminals: readonly HerdrTerminal[],
  projectName: string,
): Promise<WatchdogRig> {
  if (projectName === "widgets") {
    return bootStalledScene({ boardDistDir, terminals });
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-working-count-")));
  const configDir = join(root, "orca-home", "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.toml"), FAST_POLL_TOML, "utf8");
  const scene = new WatchdogScene(terminals, {});
  const server = await bootWithBoardClock(
    (now) =>
      startServer({
        configOptions: {
          env: {
            ORCA_HOME: join(root, "orca-home"),
            ORCA_PORT: "0",
            XDG_RUNTIME_DIR: join(root, "xdg-run"),
            XDG_DATA_HOME: join(root, "xdg-data"),
          },
          homeDir: join(root, "home"),
        },
        herdrClient: scene.client,
        herdrDispatch: scene.dispatch,
        projectResolver: {
          resolveProject: () =>
            Promise.resolve({ kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: projectName }),
          lookupRemoteRepo: (id) => Promise.resolve(id === REPO_PROJECT_ID ? "github.com/acme/widgets" : null),
          clearCache: () => undefined,
        },
        sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
        boardDistDir,
        now,
      }),
    () => new Date(scene.core.clock.nowMs),
  );
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    try {
      await server.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  return { server, scene, root, stop };
}

export async function withWorkingCountScene(
  options: WorkingCountSceneOptions,
  body: (ctx: {
    readonly rig: WatchdogRig;
    readonly openPage: (mode: ViewMode, locale: "zh-CN" | "en") => Promise<Page>;
  }) => Promise<void>,
): Promise<void> {
  const projectName = options.projectName ?? "widgets";
  await withBoardTools(async (tools) => {
    const rig = await bootWorkingCountRig(
      tools.distDir,
      [
        claudeAt("t1", { name: "worker-alpha" }),
        claudeAt("t2", { name: "worker-beta" }),
        silentClaude("t3", null, options.stalledMinutes, { name: "worker-gamma" }),
        claudeAt("t4", {
          name: "worker-delta",
          status: { state: "blocked", app: "claude-code", kind: "question", msg: "Waiting for answer" },
        }),
        claudeAt("t5", {
          name: "worker-epsilon",
          status: { state: "idle", app: "claude-code", msg: "Ready" },
        }),
      ],
      projectName,
    );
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

export interface BackgroundCommandSeed {
  readonly address: string;
  readonly name: string;
  readonly status: HerdrStatus | null;
  readonly records?: Readonly<Record<string, HerdrStatus>>;
  readonly turn?: number;
}

interface BackgroundStatusUpdateInput {
  readonly status: HerdrStatus | null;
  readonly records?: Readonly<Record<string, HerdrStatus>>;
}

const BG_PROJECT_ID = deriveLocalProjectId("m1", "/work/demo-harbor");
const BG_PROJECT: ProjectSummary = {
  kind: "local",
  id: BG_PROJECT_ID,
  machineCode: "m1",
  name: "widgets",
};

const BG_FAST_TOML = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";

class BackgroundCountCore extends FakeHerdrClient {
  constructor(seeds: readonly BackgroundCommandSeed[], workDir: string) {
    super(
      [],
      seeds.map((seed, index) =>
        terminal(seed.address, {
          name: seed.name,
          cwd: workDir,
          created_ms: NOW - 60 * MIN,
          title: "Verify background task working count",
          turn: seed.turn ?? 1,
          reported: true,
          pid: 720_000 + index,
          cols: 120,
          rows: 40,
          status: seed.status,
          status_ms: seed.status !== null ? NOW - MIN : null,
          ...(seed.records !== undefined ? { records: { ...seed.records } } : {}),
          foreground: { pid: 720_000 + index, name: "claude", argv: ["claude"], cwd: workDir },
        }),
      ),
    );
  }

  async reportStatus(address: string, input: BackgroundStatusUpdateInput): Promise<void> {
    await reportFakeTerminalStatus({
      terminals: this.terminals,
      address,
      input: { ...input, reported: true, statusMs: NOW },
      onStatus: (addr, payload) => this.emit("status", addr, payload),
      onTurn: (addr, payload) => this.emit("turn", addr, payload),
    });
  }
}

export async function withBackgroundCommandScene(
  seeds: readonly BackgroundCommandSeed[],
  body: (ctx: {
    readonly core: BackgroundCountCore;
    readonly openPage: (mode: ViewMode, locale: "zh-CN" | "en") => Promise<Page>;
  }) => Promise<void>,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-bg-count-")));
  const workDir = join(root, "demo-harbor");
  const homeDir = join(root, "demo-home");
  const configDir = join(root, "orca-home", "config");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.toml"), BG_FAST_TOML, "utf8");

  const core = new BackgroundCountCore(seeds, workDir);
  try {
    await withBoardTools(async (tools) => {
      const server = await bootWithBoardClock(
        (now) =>
          startServer({
            configOptions: {
              env: {
                ORCA_HOME: join(root, "orca-home"),
                ORCA_PORT: "0",
                XDG_RUNTIME_DIR: join(root, "xdg-run"),
                XDG_DATA_HOME: join(root, "xdg-data"),
              },
              homeDir,
              readFileText: () => BG_FAST_TOML,
            },
            herdrClient: core,
            projectResolver: {
              resolveProject: () => Promise.resolve(BG_PROJECT),
              clearCache: () => undefined,
            },
            sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
            boardDistDir: tools.distDir,
            now,
          }),
        () => new Date(NOW),
      );
      try {
        await body({
          core,
          openPage: async (mode, locale) => {
            const view = VIEW_CONFIG[mode];
            const page = await tools.openBoard(server, locale, {
              viewport: view.viewport,
              hasTouch: view.hasTouch,
            });
            await view.open(page);
            return page;
          },
        });
      } finally {
        await server.stop();
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
