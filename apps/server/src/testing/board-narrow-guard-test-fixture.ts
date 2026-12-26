import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { z } from "zod";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import {
  bootWithBoardClock,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
} from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { startFakeHerdrServer, type FakeHerdrServerHandle } from "./fake-herdr-server.ts";
import { readIdentified } from "./identified-projects-test-fixture.ts";

export interface NarrowViewportSpec {
  readonly width: number;
  readonly height: number;
}

export const DEFAULT_NARROW_VIEWPORT: NarrowViewportSpec = { width: 390, height: 844 };

export const NARROW_GUARD_VIEWPORTS: readonly NarrowViewportSpec[] = [
  DEFAULT_NARROW_VIEWPORT,
  { width: 320, height: 568 },
];

export const NARROW_GUARD_LOCALES = ["zh-CN", "en"] as const;

export const NARROW_GUARD_LONG_CONTENT = {
  projectDir: "long-project-name-for-narrow-overflow-guard-alpha-beta-gamma",
  projectOrigin: "https://github.com/example-org/alpha-remote.git",
  aiName: "very-long-session-name-for-narrow-320px-overflow-guard-alpha-12345",
  workflow: "wf-a-rather-long-workflow-name-that-should-wrap-or-truncate-on-phones",
  branch: "feature/an-unusually-long-branch-name-for-narrow-layout-checks",
  runnerName: "fake-self-hosted-runner-with-a-long-name-for-narrow-guard",
} as const;

export interface NarrowGuardExemption {
  readonly page: string;
  readonly missingFixture: string;
  readonly reason: string;
}

export const MAX_NARROW_GUARD_EXEMPTIONS = 4;

export const NARROW_GUARD_EXEMPTIONS: readonly NarrowGuardExemption[] = [
  {
    page: "plain_terminal",
    missingFixture: "Narrow-screen e2e fixture with attachable terminal screen output",
    reason: "Plain terminal view needs a dedicated PTY screen fixture for narrow-width checks.",
  },
  {
    page: "issue_detail",
    missingFixture: "Issue detail API response and long-body e2e fixture",
    reason: "Issue detail currently only has a component test fixture and lacks a full-page narrow e2e fixture.",
  },
  {
    page: "recent_errors",
    missingFixture: "Recent errors page fixture injecting multiple long error records",
    reason: "Recent errors view lacks a shared long-error injection fixture for narrow-width checks.",
  },
  {
    page: "askpass_and_recovery",
    missingFixture: "Askpass approval dialog trigger and offline/recovery banner fixture",
    reason: "Askpass dialog and offline/shell recovery pages need dedicated trigger fixtures.",
  },
];

export interface TinyHitTargetExemption {
  readonly page: "project_list" | "ci" | "issues";
  readonly labelPattern: RegExp;
  readonly reasonKind: "pending_fix";
  readonly issue: `#${number}`;
  readonly reason: string;
}

export const MAX_TINY_HIT_TARGET_EXCEPTIONS = 6;

export const TINY_HIT_TARGET_EXCEPTIONS: readonly TinyHitTargetExemption[] = [
  {
    page: "project_list",
    labelPattern: /(?:\u51fa\u9519\u8bb0\u5f55|Recent errors)/u,
    reasonKind: "pending_fix",
    issue: "#2082",
    reason: "Recent errors header button is smaller than 44px on narrow viewports.",
  },
  {
    page: "project_list",
    labelPattern: /(?:\u5c55\u5f00\u6216\u6536\u8d77\u9879\u76ee|Toggle project)/u,
    reasonKind: "pending_fix",
    issue: "#2082",
    reason: "Project disclosure toggle is smaller than 44px on narrow viewports.",
  },
  {
    page: "ci",
    labelPattern: /(?:\u6309\u9879\u76ee\u7b5b\u9009|Filter by project)/u,
    reasonKind: "pending_fix",
    issue: "#2024",
    reason: "CI project filter select height is 34px on narrow viewports.",
  },
  {
    page: "ci",
    labelPattern: /(?:\u5237\u65b0|Refresh)/u,
    reasonKind: "pending_fix",
    issue: "#2024",
    reason: "CI refresh button height is 30px on narrow viewports.",
  },
  {
    page: "issues",
    labelPattern: /(?:\u6309\u9879\u76ee\u7b5b\u9009|Filter by project)/u,
    reasonKind: "pending_fix",
    issue: "#2024",
    reason: "Issues page shares the project filter bar with CI; pending #2024 to grow to >=44px.",
  },
  {
    page: "issues",
    labelPattern: /(?:\u5237\u65b0|Refresh)/u,
    reasonKind: "pending_fix",
    issue: "#2024",
    reason: "Issues page shares the refresh button with CI; pending #2024 to grow to >=44px.",
  },
];

export interface HitTargetPartition {
  readonly unexpected: readonly string[];
  readonly resolved: readonly string[];
}

export function partitionTinyHitTargets(
  pageKey: TinyHitTargetExemption["page"],
  observed: readonly string[],
): HitTargetPartition {
  const rules = TINY_HIT_TARGET_EXCEPTIONS.filter((entry) => entry.page === pageKey);
  const matchedIndices = new Set<number>();
  const unexpected: string[] = [];

  for (const item of observed) {
    const idx = rules.findIndex((rule) => rule.labelPattern.test(item));
    if (idx === -1) {
      unexpected.push(item);
    } else {
      matchedIndices.add(idx);
    }
  }

  const resolved: string[] = [];
  rules.forEach((rule, idx) => {
    if (!matchedIndices.has(idx)) {
      resolved.push(`${rule.page} ${rule.issue} ${rule.labelPattern.source}`);
    }
  });
  return { unexpected, resolved };
}

export interface HitBox {
  readonly width: number;
  readonly height: number;
}

export interface PseudoStyleSample {
  readonly content: string;
  readonly position: string;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

interface MutableBounds {
  minLeft: number;
  minTop: number;
  maxRight: number;
  maxBottom: number;
}

function isExpandingPseudo(p: PseudoStyleSample): boolean {
  return p.position === "absolute" && p.content !== "none" && p.content !== "normal" && p.content !== "";
}

function applyPseudoToBounds(rect: HitBox, bounds: MutableBounds, p: PseudoStyleSample): void {
  if (p.left < 0) bounds.minLeft = Math.min(bounds.minLeft, p.left);
  if (p.top < 0) bounds.minTop = Math.min(bounds.minTop, p.top);
  if (p.right < 0) bounds.maxRight = Math.max(bounds.maxRight, rect.width - p.right);
  if (p.bottom < 0) bounds.maxBottom = Math.max(bounds.maxBottom, rect.height - p.bottom);
  if (p.width > rect.width) {
    const half = (p.width - rect.width) / 2;
    bounds.minLeft = Math.min(bounds.minLeft, -half);
    bounds.maxRight = Math.max(bounds.maxRight, rect.width + half);
  }
  if (p.height > rect.height) {
    const half = (p.height - rect.height) / 2;
    bounds.minTop = Math.min(bounds.minTop, -half);
    bounds.maxBottom = Math.max(bounds.maxBottom, rect.height + half);
  }
}

export function computeExpandedHitBox(
  rect: HitBox,
  pseudos: readonly PseudoStyleSample[],
): HitBox {
  const bounds: MutableBounds = { minLeft: 0, minTop: 0, maxRight: rect.width, maxBottom: rect.height };
  for (const p of pseudos) {
    if (isExpandingPseudo(p)) applyPseudoToBounds(rect, bounds, p);
  }
  return { width: bounds.maxRight - bounds.minLeft, height: bounds.maxBottom - bounds.minTop };
}

export interface TextElementSample {
  readonly text: string;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly overflowX: string;
  readonly textOverflow: string;
  readonly fontSize: number;
  readonly paddingX: number;
  readonly ariaHidden: boolean;
  readonly inPreOrCode: boolean;
}

export interface InteractiveElementSample {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly display: string;
  readonly isAnchor: boolean;
  readonly inControlRow: boolean;
}

export interface NarrowDomReport {
  readonly clippedWithoutEllipsis: readonly string[];
  readonly ellipsisUnderThreeChars: readonly string[];
  readonly tinyHitTarget: readonly string[];
}

function classifyTextSample(
  el: TextElementSample,
  clippedWithoutEllipsis: string[],
  ellipsisUnderThreeChars: string[],
): void {
  if (el.inPreOrCode || el.text.trim() === "") return;
  if (el.scrollWidth <= el.clientWidth + 1) return;
  const hidesOverflow = el.overflowX === "hidden" || el.overflowX === "clip";
  if (hidesOverflow && el.textOverflow !== "ellipsis") {
    clippedWithoutEllipsis.push(`${el.text.slice(0, 24)} (${String(el.scrollWidth)}>${String(el.clientWidth)})`);
    return;
  }
  if (el.textOverflow === "ellipsis" && !el.ariaHidden) {
    const innerWidth = Math.max(0, el.clientWidth - el.paddingX);
    const visibleChars = Math.floor(innerWidth / Math.max(el.fontSize, 1));
    if (visibleChars < 3) {
      ellipsisUnderThreeChars.push(`${el.text.slice(0, 24)} (~${String(visibleChars)} chars)`);
    }
  }
}

function isTinyInteractive(item: InteractiveElementSample): boolean {
  const isInlineBodyLink = item.isAnchor && item.display === "inline" && !item.inControlRow;
  if (isInlineBodyLink) return false;
  return Math.min(item.width, item.height) < 43.5;
}

export function classifyNarrowDomSnapshot(
  textElements: readonly TextElementSample[],
  interactiveElements: readonly InteractiveElementSample[],
): NarrowDomReport {
  const clippedWithoutEllipsis: string[] = [];
  const ellipsisUnderThreeChars: string[] = [];
  const tinyHitTarget: string[] = [];

  for (const el of textElements) {
    classifyTextSample(el, clippedWithoutEllipsis, ellipsisUnderThreeChars);
  }
  for (const item of interactiveElements) {
    if (isTinyInteractive(item)) {
      tinyHitTarget.push(`${item.label.slice(0, 24)} (${String(Math.round(item.width))}x${String(Math.round(item.height))})`);
    }
  }

  return { clippedWithoutEllipsis, ellipsisUnderThreeChars, tinyHitTarget };
}

const PageMeasurementSchema = z.object({
  pageOverflow: z.number(),
  clippedWithoutEllipsis: z.array(z.string()),
  ellipsisUnderThreeChars: z.array(z.string()),
  tinyHitTarget: z.array(z.string()),
});

export type PageMeasurement = z.infer<typeof PageMeasurementSchema>;

export async function measureNarrowPageViolations(page: Page): Promise<PageMeasurement> {
  const raw: unknown = await page.evaluate(`(() => {
    const isVisible = (el) => {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    };
    const px = (value) => {
      const num = parseFloat(value);
      return Number.isFinite(num) ? num : 0;
    };
    const expandBox = (el, box) => {
      let minLeft = 0;
      let minTop = 0;
      let maxRight = box.width;
      let maxBottom = box.height;
      for (const pseudo of ["::before", "::after"]) {
        const ps = getComputedStyle(el, pseudo);
        if (ps.position !== "absolute") continue;
        if (ps.content === "none" || ps.content === "normal" || ps.content === "") continue;
        const left = px(ps.left);
        const top = px(ps.top);
        const right = px(ps.right);
        const bottom = px(ps.bottom);
        const w = px(ps.width);
        const h = px(ps.height);
        if (left < 0) minLeft = Math.min(minLeft, left);
        if (top < 0) minTop = Math.min(minTop, top);
        if (right < 0) maxRight = Math.max(maxRight, box.width - right);
        if (bottom < 0) maxBottom = Math.max(maxBottom, box.height - bottom);
        if (w > box.width) {
          const half = (w - box.width) / 2;
          minLeft = Math.min(minLeft, -half);
          maxRight = Math.max(maxRight, box.width + half);
        }
        if (h > box.height) {
          const half = (h - box.height) / 2;
          minTop = Math.min(minTop, -half);
          maxBottom = Math.max(maxBottom, box.height + half);
        }
      }
      return { width: maxRight - minLeft, height: maxBottom - minTop };
    };
    const clippedWithoutEllipsis = [];
    const ellipsisUnderThreeChars = [];
    for (const el of document.querySelectorAll("h1, h2, h3, p, span, div, button, a, label")) {
      if (!(el instanceof HTMLElement) || !isVisible(el)) continue;
      if (el.closest("pre, code")) continue;
      const text = (el.textContent || "").trim();
      if (!text) continue;
      const hasDirectText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent || "").trim().length > 0);
      if (!hasDirectText) continue;
      const style = getComputedStyle(el);
      const isOverflowing = el.scrollWidth > el.clientWidth + 1;
      if (!isOverflowing) continue;
      if ((style.overflowX === "hidden" || style.overflowX === "clip") && style.textOverflow !== "ellipsis") {
        clippedWithoutEllipsis.push(text.slice(0, 24) + " (" + el.scrollWidth + ">" + el.clientWidth + ")");
      } else if (style.textOverflow === "ellipsis" && el.getAttribute("aria-hidden") !== "true") {
        const padX = px(style.paddingLeft) + px(style.paddingRight);
        const fontSize = Math.max(px(style.fontSize) || 14, 1);
        const chars = Math.floor(Math.max(0, el.clientWidth - padX) / fontSize);
        if (chars < 3) ellipsisUnderThreeChars.push(text.slice(0, 24) + " (~" + chars + " chars)");
      }
    }
    const interactiveSelector = 'button, a[href], [role="button"], [role="tab"], [role="menuitem"], select, input';
    const tinyHitTarget = [];
    for (const el of document.querySelectorAll(interactiveSelector)) {
      if (!(el instanceof HTMLElement) || !isVisible(el)) continue;
      if (el.parentElement && el.parentElement.closest(interactiveSelector)) continue;
      const style = getComputedStyle(el);
      const isInlineLink = el.tagName === "A" && style.display === "inline" && el.closest("p, li") !== null;
      if (isInlineLink) continue;
      const expanded = expandBox(el, el.getBoundingClientRect());
      if (Math.min(expanded.width, expanded.height) < 43.5) {
        const label = (el.getAttribute("aria-label") || el.textContent || el.tagName).trim();
        tinyHitTarget.push(label.slice(0, 24) + " (" + Math.round(expanded.width) + "x" + Math.round(expanded.height) + ")");
      }
    }
    return {
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      clippedWithoutEllipsis,
      ellipsisUnderThreeChars,
      tinyHitTarget,
    };
  })()`);
  return PageMeasurementSchema.parse(raw);
}

const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const FIRST_CREATED_MS = Date.parse("2026-12-09T09:00:00.000Z");

export interface NarrowGuardEnv {
  readonly server: RunningServer;
  readonly fakeHerdr: FakeHerdrServerHandle;
  readonly code: string;
  readonly projectId: string;
  readonly projectName: string;
}

const ProjectsSchema = z.object({
  projects: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string() })),
});

export async function withNarrowGuardBoard(
  tag: string,
  run: (env: NarrowGuardEnv) => Promise<void>,
): Promise<void> {
  const rootDir = await mkdtemp(join(tmpdir(), `orca-narrow-guard-${tag}-`));
  const cleanups: (() => Promise<void>)[] = [() => rm(rootDir, { recursive: true, force: true })];
  try {
    const repoDir = join(rootDir, NARROW_GUARD_LONG_CONTENT.projectDir);
    await mkdir(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "remote", "add", "origin", NARROW_GUARD_LONG_CONTENT.projectOrigin], { stdio: "ignore" });

    const dist = await resolvePrebuiltBoardDist();
    cleanups.unshift(() => dist.cleanup());

    const fakeHerdr = await startFakeHerdrServer({
      coreInfo: { id: "local-core", name: "local-host" },
      terminals: [
        {
          address: "t1",
          name: NARROW_GUARD_LONG_CONTENT.aiName,
          labels: {},
          parent: null,
          cwd: repoDir,
          state: "live",
          createdMs: FIRST_CREATED_MS,
          pid: 5_400,
          argv: ["claude"],
          screen: "NARROW_GUARD_SCREEN",
          foreground: { pid: 6_400, name: "claude", argv: ["claude"], cwd: repoDir },
          turn: 1,
          reported: true,
          status: { state: "idle", app: "claude-code" },
          statusMs: FIRST_CREATED_MS + 60_000,
        },
      ],
    });
    cleanups.unshift(() => fakeHerdr.close());

    const env = {
      ORCA_HC_BIN: fakeHerdr.hcBin,
      ORCA_HOME: join(rootDir, "orca-home"),
      ORCA_PORT: "0",
      HC_SESSION: `isolated-narrow-guard-${tag}`,
      XDG_DATA_HOME: join(rootDir, "xdg-data"),
      XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
    };
    const server = await bootWithBoardClock((now) =>
      startServer({ sessionLocator: NO_SESSION, boardDistDir: dist.distDir, configOptions: { env }, now }),
    );
    cleanups.unshift(() => server.stop());

    const rawAgents = await readIdentified(async () => {
      const response = await fetch(new URL("/api/agents", server.baseUrl), {
        headers: { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
      });
      if (response.status !== 200) throw new Error(`GET /api/agents answered ${String(response.status)}`);
      return response.text();
    });
    const projects = parseJson(rawAgents, ProjectsSchema).projects;
    const targetProject = projects[0] ?? { id: "unknown", name: NARROW_GUARD_LONG_CONTENT.projectDir, kind: "remote_repo" };
    const code = await mintBoardPairingCode(server);

    await run({
      server,
      fakeHerdr,
      code,
      projectId: targetProject.id,
      projectName: targetProject.name,
    });
  } finally {
    for (const cleanup of cleanups) await cleanup();
  }
}
