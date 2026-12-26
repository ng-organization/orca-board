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
  issueTitleEn: "A very long issue title for narrow 320px and 390px overflow regression checks without clipping",
  issueLabelEn: "very-long-issue-label-for-narrow-check",
  deviceNameEn: "Very long paired mobile device name for narrow viewport overflow guard checks",
  quotaAccountEn: "very-long-quota-account-name-for-narrow-checks",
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

interface PagePatternRule {
  readonly page: string;
  readonly issue: `#${number}`;
  readonly pattern: RegExp;
}

function partitionByPageRules(
  pageKey: string,
  allRules: readonly PagePatternRule[],
  observed: readonly string[],
): { readonly unexpected: readonly string[]; readonly resolved: readonly string[] } {
  const rules = allRules.filter((entry) => entry.page === pageKey);
  const consumedIndices = new Set<number>();
  const unexpected: string[] = [];

  for (const item of observed) {
    const idx = rules.findIndex((rule, ruleIdx) => !consumedIndices.has(ruleIdx) && rule.pattern.test(item));
    if (idx === -1) {
      unexpected.push(item);
    } else {
      consumedIndices.add(idx);
    }
  }

  const resolved: string[] = [];
  rules.forEach((rule, idx) => {
    if (!consumedIndices.has(idx)) {
      resolved.push(`${rule.page} ${rule.issue} ${rule.pattern.source}`);
    }
  });
  return { unexpected, resolved };
}

export function partitionTinyHitTargets(
  pageKey: TinyHitTargetExemption["page"],
  observed: readonly string[],
): HitTargetPartition {
  return partitionByPageRules(
    pageKey,
    TINY_HIT_TARGET_EXCEPTIONS.map((entry) => ({
      page: entry.page,
      issue: entry.issue,
      pattern: entry.labelPattern,
    })),
    observed,
  );
}

export interface ClippedTextExemption {
  readonly page: "work_overview";
  readonly textPattern: RegExp;
  readonly reasonKind: "pending_fix";
  readonly issue: `#${number}`;
  readonly reason: string;
}

export const MAX_CLIPPED_TEXT_EXCEPTIONS = 1;

export const CLIPPED_TEXT_EXCEPTIONS: readonly ClippedTextExemption[] = [
  {
    page: "work_overview",
    textPattern: /^In progress\b/u,
    reasonKind: "pending_fix",
    issue: "#2097",
    reason:
      "WorkOverviewPage.tsx:51 JumpBar line-clamp-1 clips 'In progress' horizontally (61>58) without ellipsis under 320px English Linux fonts.",
  },
];

export interface ClippedTextPartition {
  readonly unexpected: readonly string[];
  readonly resolved: readonly string[];
}

export function partitionClippedTexts(
  pageKey: ClippedTextExemption["page"],
  clipped: readonly string[],
): ClippedTextPartition {
  return partitionByPageRules(
    pageKey,
    CLIPPED_TEXT_EXCEPTIONS.map((entry) => ({
      page: entry.page,
      issue: entry.issue,
      pattern: entry.textPattern,
    })),
    clipped,
  );
}

export interface HitBox {
  readonly width: number;
  readonly height: number;
}

const PseudoStyleSampleSchema = z.object({
  content: z.string(),
  position: z.string(),
  pointerEvents: z.string().optional(),
  top: z.number(),
  right: z.number(),
  bottom: z.number(),
  left: z.number(),
  width: z.number(),
  height: z.number(),
});

export type PseudoStyleSample = z.infer<typeof PseudoStyleSampleSchema>;

interface MutableBounds {
  minLeft: number;
  minTop: number;
  maxRight: number;
  maxBottom: number;
}

function isExpandingPseudo(p: PseudoStyleSample): boolean {
  if (p.pointerEvents === "none") return false;
  return p.position === "absolute" && p.content !== "none" && p.content !== "normal" && p.content !== "";
}

function resolveAxisSpan(
  hostSize: number,
  start: number,
  end: number,
  size: number,
): readonly [number, number] {
  if (start < 0 && end < 0) return [start, hostSize - end];
  if (start < 0) return [start, Math.max(hostSize - end, start + size)];
  if (end < 0) return [Math.min(start, hostSize - end - size), hostSize - end];
  if (size > hostSize) {
    return [start, Math.max(hostSize - end, start + size)];
  }
  return [0, hostSize];
}

function applyPseudoToBounds(rect: HitBox, bounds: MutableBounds, p: PseudoStyleSample): void {
  const [x0, x1] = resolveAxisSpan(rect.width, p.left, p.right, p.width);
  const [y0, y1] = resolveAxisSpan(rect.height, p.top, p.bottom, p.height);
  bounds.minLeft = Math.min(bounds.minLeft, x0);
  bounds.maxRight = Math.max(bounds.maxRight, x1);
  bounds.minTop = Math.min(bounds.minTop, y0);
  bounds.maxBottom = Math.max(bounds.maxBottom, y1);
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

const TextElementSampleSchema = z.object({
  text: z.string(),
  scrollWidth: z.number(),
  clientWidth: z.number(),
  overflowX: z.string(),
  textOverflow: z.string(),
  fontSize: z.number(),
  paddingX: z.number(),
  ariaHidden: z.boolean(),
  inPreOrCode: z.boolean(),
});

export type TextElementSample = z.infer<typeof TextElementSampleSchema>;

const InteractiveElementSampleSchema = z.object({
  label: z.string(),
  width: z.number(),
  height: z.number(),
  display: z.string(),
  isAnchor: z.boolean(),
  inControlRow: z.boolean(),
  pseudos: z.array(PseudoStyleSampleSchema).optional(),
});

export type InteractiveElementSample = z.infer<typeof InteractiveElementSampleSchema>;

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
  if (hidesOverflow && el.textOverflow === "ellipsis" && !el.ariaHidden) {
    const innerWidth = Math.max(0, el.clientWidth - el.paddingX - Math.max(el.fontSize, 1));
    const visibleChars = Math.floor(innerWidth / Math.max(el.fontSize, 1));
    if (visibleChars < 3) {
      ellipsisUnderThreeChars.push(`${el.text.slice(0, 24)} (~${String(visibleChars)} chars)`);
    }
  }
}

function isTinyInteractive(item: InteractiveElementSample): boolean {
  const isInlineBodyLink = item.isAnchor && item.display === "inline" && !item.inControlRow;
  if (isInlineBodyLink) return false;
  const expanded =
    item.pseudos !== undefined && item.pseudos.length > 0
      ? computeExpandedHitBox({ width: item.width, height: item.height }, item.pseudos)
      : { width: item.width, height: item.height };
  return Math.min(expanded.width, expanded.height) < 43.5;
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
      const expanded =
        item.pseudos !== undefined && item.pseudos.length > 0
          ? computeExpandedHitBox({ width: item.width, height: item.height }, item.pseudos)
          : { width: item.width, height: item.height };
      tinyHitTarget.push(
        `${item.label.slice(0, 24)} (${String(Math.round(expanded.width))}x${String(Math.round(expanded.height))})`,
      );
    }
  }

  return { clippedWithoutEllipsis, ellipsisUnderThreeChars, tinyHitTarget };
}

const RawDomSnapshotSchema = z.object({
  pageOverflow: z.number(),
  textElements: z.array(TextElementSampleSchema),
  interactiveElements: z.array(InteractiveElementSampleSchema),
});

export interface PageMeasurement extends NarrowDomReport {
  readonly pageOverflow: number;
}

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
    const measureTextRect = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect();
    };
    const findClippingHost = (el, textRect, elRect) => {
      const selfStyle = getComputedStyle(el);
      if (
        (selfStyle.overflowX === "hidden" || selfStyle.overflowX === "clip") &&
        el.scrollWidth > el.clientWidth + 1
      ) {
        return { el, style: selfStyle, scrollWidth: el.scrollWidth };
      }
      let cur = el.parentElement;
      while (cur && cur instanceof HTMLElement) {
        const s = getComputedStyle(cur);
        if (s.overflowX === "hidden" || s.overflowX === "clip") {
          const curRect = cur.getBoundingClientRect();
          const clippedRight = textRect.right > curRect.right + 1 || elRect.right > curRect.right + 1;
          const clippedLeft = textRect.left < curRect.left - 1 || elRect.left < curRect.left - 1;
          if (clippedRight || clippedLeft) {
            return {
              el: cur,
              style: s,
              scrollWidth: Math.max(el.scrollWidth, Math.ceil(textRect.width), Math.ceil(elRect.width)),
            };
          }
          return null;
        }
        cur = cur.parentElement;
      }
      return null;
    };
    const textElements = [];
    const seenClipEntries = new Set();
    for (const el of document.querySelectorAll("h1, h2, h3, p, span, div, button, a, label")) {
      if (!(el instanceof HTMLElement) || !isVisible(el)) continue;
      if (el.closest("pre, code")) continue;
      const hasDirectText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent || "").trim().length > 0);
      if (!hasDirectText) continue;
      const text = (el.textContent || "").trim();
      if (!text) continue;
      const textRect = measureTextRect(el);
      const elRect = el.getBoundingClientRect();
      const hostInfo = findClippingHost(el, textRect, elRect);
      if (hostInfo === null) continue;
      const target = hostInfo.el;
      const style = hostInfo.style;
      const dedupeKey = text + ":" + String(target.clientWidth);
      if (seenClipEntries.has(dedupeKey)) continue;
      const scrollWidth = hostInfo.scrollWidth;
      if (scrollWidth > target.clientWidth + 1) {
        seenClipEntries.add(dedupeKey);
        textElements.push({
          text,
          scrollWidth,
          clientWidth: target.clientWidth,
          overflowX: style.overflowX,
          textOverflow: style.textOverflow,
          fontSize: Math.max(px(style.fontSize) || 14, 1),
          paddingX: px(style.paddingLeft) + px(style.paddingRight),
          ariaHidden: target.getAttribute("aria-hidden") === "true" || el.getAttribute("aria-hidden") === "true",
          inPreOrCode: false,
        });
      }
    }
    const interactiveSelector = 'button, a[href], [role="button"], [role="tab"], [role="menuitem"], select, input';
    const interactiveElements = [];
    for (const el of document.querySelectorAll(interactiveSelector)) {
      if (!(el instanceof HTMLElement) || !isVisible(el)) continue;
      if (el.parentElement && el.parentElement.closest(interactiveSelector)) continue;
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      const pseudos = [];
      for (const pseudo of ["::before", "::after"]) {
        const ps = getComputedStyle(el, pseudo);
        pseudos.push({
          content: ps.content,
          position: ps.position,
          pointerEvents: ps.pointerEvents,
          top: px(ps.top),
          right: px(ps.right),
          bottom: px(ps.bottom),
          left: px(ps.left),
          width: px(ps.width),
          height: px(ps.height),
        });
      }
      const inParagraphOnly = el.closest("p") !== null && el.closest("nav, li, [role='tablist'], [role='menu']") === null;
      interactiveElements.push({
        label: (el.getAttribute("aria-label") || el.textContent || el.tagName).trim(),
        width: box.width,
        height: box.height,
        display: style.display,
        isAnchor: el.tagName === "A",
        inControlRow: !inParagraphOnly,
        pseudos,
      });
    }
    return {
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      textElements,
      interactiveElements,
    };
  })()`);
  const snapshot = RawDomSnapshotSchema.parse(raw);
  const report = classifyNarrowDomSnapshot(snapshot.textElements, snapshot.interactiveElements);
  return {
    pageOverflow: snapshot.pageOverflow,
    ...report,
  };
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
