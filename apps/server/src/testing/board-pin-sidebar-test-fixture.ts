import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { z } from "zod";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer, type SessionLocatorPort } from "../index.ts";
import { FakeNameCore, type NameTerminalSpec } from "./board-rename-core-test-fixture.ts";
import { folderIn } from "./board-rename-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { makeRepo } from "./project-other-group-test-fixture.ts";

// Browser harness for #564 -> #647 (Decision 75, 81, 83: pin toggle UI, project-level & in-project
// pin ordering without a separate pinned-section, two pin icons, default-open, and cleanup).

export const PIN_LABEL_KEY = "orca.pinned";
const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
const MOBILE_VIEWPORT = { width: 360, height: 800 } as const;

export const IDS = {
  alphaAi: "m1:t1", alphaShell: "m1:t2", betaAi: "m1:t3", betaShell: "m1:t4", alphaExtraAi: "m1:t5",
} as const;

export const NAMES = {
  alphaAi: "alpha-ai", alphaShell: "alpha-shell", betaAi: "beta-ai", betaShell: "beta-shell", alphaExtraAi: "alpha-extra-ai",
} as const;

const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const FAST_TOML = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";
const WAIT = { timeout: 6_000, interval: 40 } as const;

export interface PinControlPatterns {
  readonly pinOrUnpin: RegExp;
  readonly unpinOnly: RegExp;
  readonly pinnedSection: RegExp;
  readonly excludeOpenAction: RegExp;
}

export interface PinBoardEnv {
  readonly core: FakeNameCore;
  readonly server: RunningServer;
  readonly openDesktop: (locale?: string) => Promise<Page>;
  readonly openMobile: (locale?: string) => Promise<Page>;
}

function buildTerminals(
  root: string,
  initialLabels: Readonly<Record<string, Readonly<Record<string, string>>>>,
): readonly NameTerminalSpec[] {
  const alphaDir = makeRepo(join(root, "alpha-repo"), null);
  const betaDir = makeRepo(join(root, "beta-repo"), null);
  return [
    { address: "t1", name: NAMES.alphaAi, cwd: alphaDir, labels: initialLabels["t1"] ?? {} },
    { address: "t2", name: NAMES.alphaShell, cwd: alphaDir, labels: initialLabels["t2"] ?? {}, program: "shell" },
    { address: "t3", name: NAMES.betaAi, cwd: betaDir, labels: initialLabels["t3"] ?? {} },
    { address: "t4", name: NAMES.betaShell, cwd: betaDir, labels: initialLabels["t4"] ?? {}, program: "shell" },
    { address: "t5", name: NAMES.alphaExtraAi, cwd: alphaDir, labels: initialLabels["t5"] ?? {} },
  ];
}

function buildPinServerOptions(root: string, boardDistDir: string, hcBin: string) {
  const env = {
    HC_SESSION: "orca-pin-564-test", ORCA_HC_BIN: hcBin, ORCA_HOME: folderIn(root, "orca-home"), ORCA_PORT: "0",
    XDG_CONFIG_HOME: folderIn(root, "xdg-config"), XDG_DATA_HOME: folderIn(root, "xdg-data"), XDG_RUNTIME_DIR: folderIn(root, "xdg-run"),
  };
  return { boardDistDir, sessionLocator: NO_SESSION, configOptions: { homeDir: folderIn(root, "home"), readFileText: () => FAST_TOML, env } };
}

export async function withPinBoard(
  initialLabels: Readonly<Record<string, Readonly<Record<string, string>>>>,
  body: (env: PinBoardEnv) => Promise<void>,
): Promise<void> {
  await withBoardTools(async (tools) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-pin-564-")));
    const core = await FakeNameCore.start(buildTerminals(root, initialLabels), []);
    const baseOpts = buildPinServerOptions(root, tools.distDir, core.relayIn(root));
    const running = await bootWithBoardClock((now) => startServer({ ...baseOpts, now }));
    try {
      const openPage = (locale: string, mobile: boolean): Promise<Page> =>
        tools.openBoard(running, locale, { viewport: mobile ? MOBILE_VIEWPORT : DESKTOP_VIEWPORT, ...(mobile ? { hasTouch: true } : {}), waitForProjectList: false });
      await body({ core, server: running, openDesktop: (l = "zh-CN") => openPage(l, false), openMobile: (l = "zh-CN") => openPage(l, true) });
    } finally {
      await running.stop(); await core.close(); rmSync(root, { recursive: true, force: true });
    }
  });
}

const PinnedAreaSchema = z.object({
  hasProjectSections: z.boolean(), pinnedSectionCount: z.number(), rowsBeforeFirstProject: z.number(),
  projectOrder: z.array(z.string()), pinnedProjects: z.array(z.string()), ids: z.array(z.string()), blankRowCount: z.number(),
});
export type PinnedAreaState = z.infer<typeof PinnedAreaSchema>;

async function readPinnedArea(page: Page, scopeSelector: string): Promise<PinnedAreaState> {
  const raw: unknown = await page.evaluate(`(() => {
    const empty = { hasProjectSections: false, pinnedSectionCount: 0, rowsBeforeFirstProject: 0, projectOrder: [], pinnedProjects: [], ids: [], blankRowCount: 0 };
    const scope = document.querySelector(${JSON.stringify(scopeSelector)});
    if (scope === null) return empty;
    const visible = (el) => {
      if (el.closest("[hidden]") !== null) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility === "visible";
    };
    const pinnedSectionCount = [...scope.querySelectorAll('[data-testid="pinned-section"]')].filter(visible).length;
    const sections = [...scope.querySelectorAll('[data-testid^="project-section-"]')].filter(visible);
    const firstProject = sections[0] ?? null;
    if (firstProject === null) return empty;
    const rowsBeforeFirstProject = [...scope.querySelectorAll("[data-terminal-id]")].filter(
      (el) => visible(el) && Boolean(el.compareDocumentPosition(firstProject) & Node.DOCUMENT_POSITION_FOLLOWING) && !el.contains(firstProject),
    ).length;
    const projectOrder = sections.map((s) => s.getAttribute("data-project-name") ?? "");
    const pinnedProjects = sections
      .filter((s) => {
        const head = s.querySelector('[data-testid^="project-row-"]');
        return head !== null && [...head.querySelectorAll("[data-pin-icon]")].some(visible);
      })
      .map((s) => s.getAttribute("data-project-name") ?? "");
    const ids = [];
    for (const s of sections) {
      for (const row of s.querySelectorAll("[data-terminal-id]")) {
        if (!visible(row)) continue;
        if ([...row.querySelectorAll("[data-pin-icon]")].some(visible)) {
          ids.push(row.getAttribute("data-terminal-id") ?? "");
        }
      }
    }
    const blankRowCount = [...scope.querySelectorAll('li, [role="treeitem"], [role="listitem"]')].filter((el) => {
      if (!visible(el) || el.closest('[role="tablist"]') !== null) return false;
      const text = (el.textContent ?? "").replace(/\\s+/g, " ").trim();
      const label = (el.getAttribute("aria-label") ?? "").trim();
      return text === "" && label === "";
    }).length;
    return { hasProjectSections: true, pinnedSectionCount, rowsBeforeFirstProject, projectOrder, pinnedProjects, ids, blankRowCount };
  })()`);
  return PinnedAreaSchema.parse(raw);
}

export async function waitPinnedIds(
  page: Page,
  scopeSelector: string,
  expectedIds: readonly string[],
): Promise<PinnedAreaState> {
  let latest: PinnedAreaState = {
    hasProjectSections: false, pinnedSectionCount: 0, rowsBeforeFirstProject: 0,
    projectOrder: [], pinnedProjects: [], ids: [], blankRowCount: 0,
  };
  await vi.waitFor(async () => {
    latest = await readPinnedArea(page, scopeSelector);
    expect(latest.hasProjectSections, `project sections exist in ${scopeSelector}`).toBe(true);
    expect(latest.pinnedSectionCount, "no standalone pinned-section under Decision 81").toBe(0);
    expect(latest.rowsBeforeFirstProject, "no rows before first project card").toBe(0);
    expect(latest.ids, `pinned ids in ${scopeSelector}`).toEqual([...expectedIds]);
    expect(latest.blankRowCount, "no blank rows in project cards").toBe(0);
    expect(latest.pinnedProjects.length > 0, "project pin icon visibility matches pinned count").toBe(expectedIds.length > 0);
  }, WAIT);
  return latest;
}

export async function expandAllInScope(page: Page, scopeSelector: string): Promise<void> {
  const scope = page.locator(scopeSelector);
  await vi.waitFor(async () => {
    expect(await scope.locator('[data-testid^="project-section-"]').count()).toBeGreaterThan(0);
  }, WAIT);
  for (let round = 0; round < 10; round += 1) {
    const collapsedProject = scope.locator('[data-testid^="project-row-"] [aria-expanded="false"]').first();
    if ((await collapsedProject.count()) > 0) {
      await collapsedProject.click();
      continue;
    }
    const collapsedPlain = scope.locator('[data-testid^="plain-terminals-toggle-"][aria-expanded="false"]').first();
    if ((await collapsedPlain.count()) > 0) {
      await collapsedPlain.click();
      continue;
    }
    break;
  }
}

const ButtonVisibilitySchema = z.object({
  found: z.boolean(), accessibleName: z.string(), width: z.number(), height: z.number(),
  opacity: z.number(), visibility: z.string(), display: z.string(), pointerEvents: z.string(), withinViewport: z.boolean(),
});

async function assertDirectClickableNoHover(page: Page, rowSelector: string, buttonPattern: RegExp): Promise<string> {
  const raw: unknown = await page.evaluate(`(() => {
    const empty = { found: false, accessibleName: "", width: 0, height: 0, opacity: 0, visibility: "hidden", display: "none", pointerEvents: "none", withinViewport: false };
    const row = document.querySelector(${JSON.stringify(rowSelector)});
    if (row === null) return empty;
    const re = new RegExp(${JSON.stringify(buttonPattern.source)}, ${JSON.stringify(buttonPattern.flags)});
    const btn = [...row.querySelectorAll("button")].find((b) => re.test((b.getAttribute("aria-label") ?? b.textContent ?? "").trim()));
    if (btn === undefined) return empty;
    const rect = btn.getBoundingClientRect();
    const style = getComputedStyle(btn);
    return {
      found: true, accessibleName: (btn.getAttribute("aria-label") ?? btn.textContent ?? "").trim(),
      width: rect.width, height: rect.height, opacity: Number.parseFloat(style.opacity),
      visibility: style.visibility, display: style.display, pointerEvents: style.pointerEvents,
      withinViewport: rect.left >= -1 && rect.right <= window.innerWidth + 1,
    };
  })()`);
  const info = ButtonVisibilitySchema.parse(raw);
  expect(info.found, `pin button exists inside ${rowSelector}`).toBe(true);
  expect(info.width, `pin button width > 0 without hover (${info.accessibleName})`).toBeGreaterThan(0);
  expect(info.height, `pin button height > 0 without hover (${info.accessibleName})`).toBeGreaterThan(0);
  expect(info.opacity, `pin button opacity > 0 without hover (${info.accessibleName})`).toBeGreaterThan(0);
  expect(info.visibility, "pin button visibility without hover").toBe("visible");
  expect(info.display, "pin button display without hover").not.toBe("none");
  expect(info.pointerEvents, "pin button pointer-events without hover").not.toBe("none");
  expect(info.withinViewport, "pin button fits inside viewport width").toBe(true);
  return info.accessibleName;
}

export async function togglePinInProjectTree(params: {
  readonly page: Page;
  readonly scopeSelector: string;
  readonly terminalId: string;
  readonly expectAction: "pin" | "unpin";
  readonly hoverFirst: boolean;
  readonly patterns: PinControlPatterns;
}): Promise<string> {
  const rowSelector = `${params.scopeSelector} [data-testid^="project-section-"] [data-terminal-id="${params.terminalId}"]`;
  const row = params.page.locator(rowSelector).first();
  await row.waitFor({ state: "visible", timeout: 6_000 });
  if (params.hoverFirst) {
    await row.hover({ timeout: 4_000 });
  } else {
    await assertDirectClickableNoHover(params.page, rowSelector, params.patterns.pinOrUnpin);
  }
  const btn = row.getByRole("button", { name: params.patterns.pinOrUnpin }).first();
  await btn.waitFor({ state: "visible", timeout: 4_000 });
  const name = (await btn.getAttribute("aria-label")) ?? (await btn.innerText());
  const pressed = await btn.getAttribute("aria-pressed");
  const unpinOk =
    params.expectAction !== "unpin" || params.patterns.unpinOnly.test(name) || pressed === "true";
  expect(
    unpinOk,
    `unpin button should announce unpin or aria-pressed=true, got label=${JSON.stringify(name)} pressed=${String(pressed)}`,
  ).toBe(true);
  await btn.click({ timeout: 4_000 });
  return name;
}

export async function openPinnedRow(
  page: Page,
  scopeSelector: string,
  terminalId: string,
  patterns: PinControlPatterns,
): Promise<void> {
  const clicked = await page.evaluate(`(() => {
    const scope = document.querySelector(${JSON.stringify(scopeSelector)});
    if (scope === null) return false;
    const row = scope.querySelector(${JSON.stringify(`[data-testid^="project-section-"] [data-terminal-id="${terminalId.replace(/["\\]/gu, "\\$&")}"]`)});
    if (row === null) return false;
    const exclude = new RegExp(${JSON.stringify(patterns.excludeOpenAction.source)}, ${JSON.stringify(patterns.excludeOpenAction.flags)});
    const target =
      row.querySelector('[data-testid^="agent-open-"]') ??
      row.querySelector(".plain-terminal-row") ??
      [...row.querySelectorAll("button")].find((b) => !exclude.test((b.getAttribute("aria-label") ?? b.textContent ?? "").trim())) ??
      row;
    if (!(target instanceof HTMLElement)) return false;
    target.click();
    return true;
  })()`);
  expect(z.boolean().parse(clicked), `clicked pinned row ${terminalId} in ${scopeSelector}`).toBe(true);
}

const OpenDetailSchema = z.object({
  kind: z.enum(["none", "agent", "terminal"]),
  title: z.string().nullable(),
});
export type OpenDetailState = z.infer<typeof OpenDetailSchema>;

export async function readOpenDetail(page: Page): Promise<OpenDetailState> {
  const raw: unknown = await page.evaluate(`(() => {
    const visible = (el) => el !== null && el.checkVisibility({ visibilityProperty: true });
    const conv = document.querySelector('[data-testid="conversation-view"]');
    if (visible(conv)) {
      const title = conv.querySelector(".detail-title, h2, h1");
      return { kind: "agent", title: title === null ? (conv.textContent ?? "").trim() : (title.textContent ?? "").trim() };
    }
    const term = document.querySelector('[data-testid="terminal-screen-view"]');
    if (visible(term)) {
      const title = term.querySelector(".detail-title, h2, h1");
      return { kind: "terminal", title: title === null ? (term.textContent ?? "").trim() : (title.textContent ?? "").trim() };
    }
    return { kind: "none", title: null };
  })()`);
  return OpenDetailSchema.parse(raw);
}

export async function waitOpenDetail(
  page: Page,
  kind: "agent" | "terminal",
  expectedTitlePart: string,
): Promise<OpenDetailState> {
  let latest: OpenDetailState = { kind: "none", title: null };
  await vi.waitFor(async () => {
    latest = await readOpenDetail(page);
    expect(latest.kind, `detail view kind should be ${kind}`).toBe(kind);
    expect(latest.title ?? "", `detail title should include ${expectedTitlePart}`).toContain(expectedTitlePart);
  }, WAIT);
  return latest;
}
