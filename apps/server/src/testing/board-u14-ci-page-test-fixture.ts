import { join } from "node:path";
import { API_PREFIX, type CiProject } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { z } from "zod";
import { settleFrames } from "../board-composer-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import {
  DESKTOP_VIEWPORT,
  waitForBoardReady,
} from "./board-u10-project-cards-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import type { CoreTerminalSpec } from "./project-other-group-core-test-fixture.ts";
import { makeRepo, readAgents, withOtherGroupEnv } from "./project-other-group-test-fixture.ts";

// Browser e2e fixture for #651 (U14 CI page):
// real backend with two remote_repo projects + built board + Playwright + /api/ci route control.

const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
const ALPHA_REPO = "alpha-remote";
const BETA_REPO = "beta-remote";
const ALPHA_ORIGIN = `https://github.com/example-org/${ALPHA_REPO}.git`;
const BETA_ORIGIN = `https://github.com/example-org/${BETA_REPO}.git`;

export interface U14ProjectIds {
  readonly alpha: string;
  readonly beta: string;
}

export type CiRouteResponse =
  | { readonly kind: "ok"; readonly projects: readonly CiProject[] }
  | { readonly kind: "error"; readonly status: number; readonly body: Readonly<Record<string, unknown>> };

export interface U14CiBoardEnv {
  readonly projectIds: U14ProjectIds;
  readonly setCiResponse: (next: CiRouteResponse) => void;
  readonly openDesktop: (locale?: string) => Promise<Page>;
  readonly openMobile: (locale?: string) => Promise<Page>;
}

function buildU14Terminals(root: string): readonly CoreTerminalSpec[] {
  const alphaDir = makeRepo(join(root, "repos", ALPHA_REPO), ALPHA_ORIGIN);
  const betaDir = makeRepo(join(root, "repos", BETA_REPO), BETA_ORIGIN);
  return [
    { address: "t1", name: "alpha-ai", kind: "claude", cwd: alphaDir, parent: null, reportedState: "idle" },
    { address: "t2", name: "beta-ai", kind: "claude", cwd: betaDir, parent: null, reportedState: "idle" },
  ];
}

async function waitForCiRemoteProjectIds(server: RunningServer): Promise<U14ProjectIds> {
  let ids: U14ProjectIds = { alpha: "", beta: "" };
  await vi.waitFor(async () => {
    const seen = await readAgents(server);
    const alpha = seen.groups.find((g) => g.kind === "remote_repo" && g.name === ALPHA_REPO);
    const beta = seen.groups.find((g) => g.kind === "remote_repo" && g.name === BETA_REPO);
    expect(alpha?.id, "alpha-remote registered as remote_repo").toBeTruthy();
    expect(beta?.id, "beta-remote registered as remote_repo").toBeTruthy();
    ids = { alpha: alpha?.id ?? "", beta: beta?.id ?? "" };
  }, { timeout: 6_000, interval: 40 });
  return ids;
}

async function installCiRoute(page: Page, readResponse: () => CiRouteResponse): Promise<void> {
  await page.route((url) => url.pathname === `${API_PREFIX}/ci`, async (route) => {
    const current = readResponse();
    if (current.kind === "error") {
      await route.fulfill({ status: current.status, contentType: "application/json", body: JSON.stringify(current.body) });
      return;
    }
    const projectId = new URL(route.request().url()).searchParams.get("projectId");
    const filtered = projectId === null ? current.projects : current.projects.filter((item) => item.projectId === projectId);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ projects: filtered }) });
  });
  await page.route("https://github.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>ci-run</title>" }),
  );
}

export async function withU14CiBoard(
  buildInitial: (projectIds: U14ProjectIds) => CiRouteResponse,
  body: (env: U14CiBoardEnv) => Promise<void>,
): Promise<void> {
  await withBoardTools(async (tools) => {
    await withOtherGroupEnv(
      { boardDistDir: tools.distDir, layout: (root) => buildU14Terminals(root) },
      async (env) => {
        const server = await env.boot();
        const projectIds = await waitForCiRemoteProjectIds(server);
        let currentResponse = buildInitial(projectIds);
        const openRouted = async (
          locale: string,
          viewport: { readonly width: number; readonly height: number },
          hasTouch: boolean,
        ): Promise<Page> => {
          const page = await tools.openBoard(server, locale, { viewport, hasTouch, waitForProjectList: false });
          await installCiRoute(page, () => currentResponse);
          return page;
        };
        await body({
          projectIds,
          setCiResponse: (next) => { currentResponse = next; },
          openDesktop: (locale = "zh-CN") => openRouted(locale, DESKTOP_VIEWPORT, false),
          openMobile: (locale = "zh-CN") => openRouted(locale, MOBILE_VIEWPORT, true),
        });
      },
    );
  });
}

export async function openCiPage(page: Page): Promise<void> {
  await waitForBoardReady(page);
  const direct = page.getByTestId("ci-open-button").filter({ visible: true }).first();
  if ((await direct.count()) === 0) {
    await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first().click();
  }
  await page.getByTestId("ci-open-button").filter({ visible: true }).first().click();
  await page.getByTestId("sidebar-ci-page").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
}

const CiHeaderInfoSchema = z.object({
  found: z.boolean(),
  text: z.string(),
  headerTop: z.number(),
  primaryTop: z.number(),
});
export type CiHeaderInfo = z.infer<typeof CiHeaderInfoSchema>;

export async function readCiHeaderInfo(page: Page): Promise<CiHeaderInfo> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const isVisible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible"; };
    const norm = (s) => (s ?? "").replace(/\\s+/gu, " ").trim();
    const ciRoot = document.querySelector('[data-testid="sidebar-ci-page"]');
    const stage = ciRoot?.closest('.main-subpage-view, .board-detail-stage, main') ?? ciRoot?.parentElement ?? document.body;
    const headers = Array.from(stage.querySelectorAll("header")).filter((h) => isVisible(h) && h.closest('[data-testid^="ci-project-"]') === null);
    const chosen = headers.find((h) => /\\bCI\\b/u.test(norm(h.textContent))) ?? headers[0] ?? null;
    if (chosen === null) return { found: false, text: "", headerTop: 0, primaryTop: 0 };
    const rect = chosen.getBoundingClientRect();
    const first = chosen.firstElementChild ?? chosen;
    return { found: true, text: norm(chosen.textContent), headerTop: rect.top, primaryTop: first.getBoundingClientRect().top };
  })()`);
  return CiHeaderInfoSchema.parse(raw);
}

const ProjectGroupOrderSchema = z.object({
  foundProject: z.boolean(),
  groupLabels: z.array(z.string()),
  orderedTokens: z.array(z.string()),
  rawText: z.string(),
});
export type ProjectGroupOrder = z.infer<typeof ProjectGroupOrderSchema>;

export async function readCiProjectGroupOrder(
  page: Page,
  projectId: string,
  expectedLabels: readonly string[],
  trackedHrefs: readonly string[],
): Promise<ProjectGroupOrder> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const root = document.querySelector(${JSON.stringify(`[data-testid="ci-project-${projectId}"]`)});
    if (root === null) return { foundProject: false, groupLabels: [], orderedTokens: [], rawText: "" };
    const isVisible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible"; };
    const norm = (s) => (s ?? "").replace(/\\s+/gu, " ").trim();
    const esc = (s) => s.replace(/[.*+?^\${}()|[\\]\\\\]/gu, "\\\\$&");
    const labels = ${JSON.stringify(expectedLabels)};
    const hrefSet = new Set(${JSON.stringify(trackedHrefs)});
    const matchedNodes = new Set();
    const groupLabels = [];
    const seenLabel = new Set();
    const orderedTokens = [];
    const isHeading = (el) => el.matches('h1, h2, h3, h4, h5, h6, [role="heading"]');
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (!isVisible(el)) continue;
      if (el.tagName === "A") {
        const href = el.getAttribute("href") ?? "";
        if (hrefSet.has(href)) orderedTokens.push("href:" + href);
        continue;
      }
      if (el.closest("a, button") !== null) continue;
      let ancestorMatched = false;
      for (const m of matchedNodes) { if (m.contains(el)) { ancestorMatched = true; break; } }
      if (ancestorMatched) continue;
      if (!isHeading(el) && el.closest("li") !== null) continue;
      const text = norm(el.textContent);
      const matched = labels.find((lbl) => new RegExp("^" + esc(lbl) + "(?:[\\\\s\\\\u00b7:]+\\\\d+)?$", "iu").test(text));
      if (matched === undefined) continue;
      if (!isHeading(el)) {
        const hasChildMatch = Array.from(el.children).some((c) => isVisible(c) && new RegExp("^" + esc(matched) + "(?:[\\\\s\\\\u00b7:]+\\\\d+)?$", "iu").test(norm(c.textContent)));
        if (hasChildMatch) continue;
      }
      matchedNodes.add(el);
      if (!seenLabel.has(matched)) {
        seenLabel.add(matched);
        groupLabels.push(matched);
        orderedTokens.push("group:" + matched);
      }
    }
    return { foundProject: true, groupLabels, orderedTokens, rawText: norm(root.textContent) };
  })()`);
  return ProjectGroupOrderSchema.parse(raw);
}

const RunnerPlacementSchema = z.object({
  headingCount: z.number(),
  insideAnyProjectCard: z.boolean(),
  afterLastProjectCard: z.boolean(),
  bodyTextMatchesOutsideHeader: z.number(),
  runners: z.array(z.object({
    name: z.string(),
    found: z.boolean(),
    afterHeading: z.boolean(),
    rowText: z.string(),
  })),
});
export type RunnerPlacement = z.infer<typeof RunnerPlacementSchema>;

export async function readRunnersPlacement(
  page: Page,
  runnerNames: readonly string[],
): Promise<RunnerPlacement> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const ciRoot = document.querySelector('[data-testid="sidebar-ci-page"]');
    if (ciRoot === null) return { headingCount: 0, insideAnyProjectCard: false, afterLastProjectCard: false, bodyTextMatchesOutsideHeader: 0, runners: [] };
    const isVisible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible"; };
    const norm = (s) => (s ?? "").replace(/\\s+/gu, " ").trim();
    const headingRe = /^(?:\\u81ea\\u6258\\u7ba1\\u673a\\u5668|Self-hosted runners)(?:[\\s\\u00b7:]+\\d+)?$/iu;
    const anyRe = /\\u81ea\\u6258\\u7ba1\\u673a\\u5668|Self-hosted runners/iu;
    const isHeading = (el) => el.matches('h1, h2, h3, h4, h5, h6, [role="heading"]');
    const inPageHeader = (el) => {
      const h = el.closest("header");
      return h !== null && h.closest('[data-testid^="ci-project-"]') === null && /\\bCI\\b/u.test(norm(h.textContent));
    };
    const matchedHeadings = [];
    let bodyTextMatchesOutsideHeader = 0;
    for (const el of Array.from(ciRoot.querySelectorAll("*"))) {
      if (!isVisible(el) || inPageHeader(el)) continue;
      const text = norm(el.textContent);
      if (el.childElementCount === 0 && anyRe.test(text)) bodyTextMatchesOutsideHeader += 1;
      if (el.closest("a, button") !== null) continue;
      if (matchedHeadings.some((h) => h.contains(el))) continue;
      if (!headingRe.test(text)) continue;
      if (!isHeading(el) && Array.from(el.children).some((c) => isVisible(c) && headingRe.test(norm(c.textContent)))) continue;
      matchedHeadings.push(el);
    }
    const projectCards = Array.from(ciRoot.querySelectorAll('[data-testid^="ci-project-"]')).filter(isVisible);
    const lastCard = projectCards.length > 0 ? projectCards[projectCards.length - 1] : null;
    const primaryHeading = matchedHeadings[0] ?? null;
    const insideAnyProjectCard = matchedHeadings.some((h) => h.closest('[data-testid^="ci-project-"]') !== null);
    const afterLastProjectCard =
      primaryHeading !== null && lastCard !== null &&
      (lastCard.compareDocumentPosition(primaryHeading) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    const names = ${JSON.stringify(runnerNames)};
    const runners = names.map((name) => {
      const leaf = Array.from(ciRoot.querySelectorAll("*")).find((el) => isVisible(el) && !inPageHeader(el) && el.childElementCount === 0 && norm(el.textContent) === name) ?? null;
      if (leaf === null) return { name, found: false, afterHeading: false, rowText: "" };
      const afterHeading = primaryHeading !== null && (primaryHeading.compareDocumentPosition(leaf) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      const row = leaf.closest("li") ?? leaf.parentElement?.parentElement ?? leaf.parentElement ?? leaf;
      return { name, found: true, afterHeading, rowText: norm(row.textContent) };
    });
    return { headingCount: matchedHeadings.length, insideAnyProjectCard, afterLastProjectCard, bodyTextMatchesOutsideHeader, runners };
  })()`);
  return RunnerPlacementSchema.parse(raw);
}

const LinkCheckSchema = z.object({
  href: z.string(),
  found: z.boolean(),
  target: z.string().nullable(),
  rel: z.string().nullable(),
  left: z.number(),
  right: z.number(),
});

const LayoutAuditSchema = z.object({
  scrollWidth: z.number(),
  innerWidth: z.number(),
  scrollHeight: z.number(),
  innerHeight: z.number(),
  links: z.array(LinkCheckSchema),
});
export type CiLayoutAudit = z.infer<typeof LayoutAuditSchema>;

export async function auditCiLayoutAndLinks(
  page: Page,
  targetHrefs: readonly string[],
): Promise<CiLayoutAudit> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const ciRoot = document.querySelector('[data-testid="sidebar-ci-page"]') ?? document;
    const hrefs = ${JSON.stringify(targetHrefs)};
    const links = hrefs.map((href) => {
      const el = Array.from(ciRoot.querySelectorAll("a[href]")).find((a) => a.getAttribute("href") === href) ?? null;
      if (el === null) return { href, found: false, target: null, rel: null, left: 0, right: 0 };
      const r = el.getBoundingClientRect();
      return { href, found: true, target: el.getAttribute("target"), rel: el.getAttribute("rel"), left: r.left, right: r.right };
    });
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      scrollHeight: document.documentElement.scrollHeight,
      innerHeight: window.innerHeight,
      links,
    };
  })()`);
  return LayoutAuditSchema.parse(raw);
}
