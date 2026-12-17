import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { z } from "zod";
import { createGithubCliAdapter } from "../adapters/github-cli.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import {
  DESKTOP_VIEWPORT,
  waitForBoardReady,
} from "./board-u10-project-cards-test-fixture.ts";
import type { FakeGhMode, FakeIssue, FakePr } from "./issues-api-gh-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import type { CoreTerminalSpec } from "./project-other-group-core-test-fixture.ts";
import { makeRepo, readAgents, withOtherGroupEnv } from "./project-other-group-test-fixture.ts";

// Browser e2e fixture for #650 (U13 Issues page & Issue detail):
// multi-repo fake `gh` CLI (routing by `--repo`) + real backend + built board + Playwright.

const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
const ALPHA_SLUG = "acme/alpha";
const BETA_SLUG = "acme/beta";
const ALPHA_ORIGIN = `https://github.com/${ALPHA_SLUG}.git`;
const BETA_ORIGIN = `https://github.com/${BETA_SLUG}.git`;

interface RepoGhFixture {
  readonly mode: FakeGhMode;
  readonly issues: readonly FakeIssue[];
  readonly prs: readonly FakePr[];
}

export interface MultiRepoGhData {
  readonly alpha: RepoGhFixture;
  readonly beta: RepoGhFixture;
}

const MULTI_REPO_FAKE_GH_SOURCE = String.raw`
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const argv = process.argv.slice(2);
const store = JSON.parse(readFileSync(join(__dirname, "repos.json"), "utf8"));
const flagOf = (name) => {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name) return argv[i + 1];
    if (argv[i].startsWith(name + "=")) return argv[i].slice(name.length + 1);
  }
  return undefined;
};
const slug = flagOf("--repo") || flagOf("-R") || "";
const repoData = store[slug];
const replyJson = (val) => { process.stdout.write(JSON.stringify(val)); process.exitCode = 0; };
const replyErr = (code, msg) => { process.stderr.write(msg); process.exitCode = code; };
if (!repoData || repoData.mode === "no_access") {
  replyErr(1, "GraphQL: Could not resolve to a Repository with the name '" + slug + "'. (repository)\n");
  return;
}
if (repoData.mode === "not_logged_in") {
  replyErr(4, "To get started with GitHub CLI, please run:  gh auth login\n");
  return;
}
const [owner, repo] = slug.split("/");
const baseUrl = "https://github.com/" + slug;
const toGhIssue = (item) => ({
  number: item.number, title: item.title, url: baseUrl + "/issues/" + item.number,
  state: item.state, labels: item.labels.map((name) => ({ name })),
  updatedAt: item.updatedAt, closedAt: item.closedAt, body: item.body,
  comments: item.comments.map((c) => ({ author: { login: c.author }, createdAt: c.createdAt, body: c.body })),
});
const toGhPr = (pr) => ({
  number: pr.number, url: baseUrl + "/pull/" + pr.number, state: pr.state, isDraft: pr.isDraft,
  closingIssuesReferences: pr.closes.map((num) => ({
    number: num, repository: { name: repo, owner: { login: owner } },
  })),
});
const selectFields = (obj) => {
  const raw = flagOf("--json");
  if (!raw) return obj;
  const picked = {};
  for (const key of raw.split(",")) if (key in obj) picked[key] = obj[key];
  return picked;
};
const cmd = argv[0] + " " + argv[1];
if (cmd === "issue list") {
  const st = (flagOf("--state") || "open").toUpperCase();
  const q = flagOf("--search") || "";
  const match = /closed:(>=?)(\d{4}-\d{2}-\d{2}\S*)/u.exec(q);
  let rows = repoData.issues.filter((item) => st === "ALL" || item.state === st);
  if (match) {
    const cutoff = Date.parse(match[2]);
    rows = rows.filter((item) => item.closedAt !== null && Date.parse(item.closedAt) >= cutoff);
  }
  replyJson(rows.map(toGhIssue).map(selectFields));
  return;
}
if (cmd === "pr list") {
  const st = (flagOf("--state") || "open").toUpperCase();
  const rows = repoData.prs.filter((pr) => st === "ALL" || pr.state === st);
  replyJson(rows.map(toGhPr).map(selectFields));
  return;
}
if (cmd === "issue view") {
  const num = Number(argv[2]);
  const found = repoData.issues.find((item) => item.number === num);
  if (!found) {
    replyErr(1, "GraphQL: Could not resolve to an issue with the number of " + num + ". (repository.issue)\n");
    return;
  }
  replyJson(selectFields(toGhIssue(found)));
  return;
}
replyErr(1, "unsupported fake gh command: " + argv.join(" ") + "\n");
`;

interface MultiRepoGhHandle {
  readonly ghPath: string;
  setData(data: MultiRepoGhData): void;
}

function writeMultiRepoFakeGh(root: string, initial: MultiRepoGhData): MultiRepoGhHandle {
  const binDir = join(root, "u13-fake-gh");
  mkdirSync(binDir, { recursive: true });
  const ghPath = join(binDir, "gh");
  writeFileSync(ghPath, `#!${process.execPath}\n${MULTI_REPO_FAKE_GH_SOURCE}`, { encoding: "utf8", mode: 0o755 });
  chmodSync(ghPath, 0o755);
  const writeStore = (data: MultiRepoGhData): void => {
    writeFileSync(join(binDir, "repos.json"), JSON.stringify({ [ALPHA_SLUG]: data.alpha, [BETA_SLUG]: data.beta }), "utf8");
  };
  writeStore(initial);
  return { ghPath, setData: writeStore };
}

async function waitForRemoteProjectIds(server: RunningServer): Promise<{ readonly alpha: string; readonly beta: string }> {
  let ids = { alpha: "", beta: "" };
  await vi.waitFor(async () => {
    const seen = await readAgents(server);
    const alpha = seen.groups.find((g) => g.kind === "remote_repo" && g.name === "alpha");
    const beta = seen.groups.find((g) => g.kind === "remote_repo" && g.name === "beta");
    expect(alpha?.id, "alpha remote_repo registered").toBeTruthy();
    expect(beta?.id, "beta remote_repo registered").toBeTruthy();
    ids = { alpha: alpha?.id ?? "", beta: beta?.id ?? "" };
  }, { timeout: 6_000, interval: 40 });
  return ids;
}

function buildU13Terminals(root: string): readonly CoreTerminalSpec[] {
  const alphaDir = makeRepo(join(root, "work", "alpha"), ALPHA_ORIGIN);
  const betaDir = makeRepo(join(root, "work", "beta"), BETA_ORIGIN);
  return [
    { address: "t1", name: "alpha-lead", kind: "claude", cwd: alphaDir, parent: null, labels: { group: "alpha-101" }, reportedState: "blocked" },
    { address: "t2", name: "alpha-worker", kind: "claude", cwd: alphaDir, parent: null, labels: { group: "alpha-103" }, reportedState: "working" },
    { address: "t3", name: "beta-worker", kind: "claude", cwd: betaDir, parent: null, labels: { group: "beta-202" }, reportedState: "working" },
  ];
}

interface U13IssuesBoardEnv {
  readonly projectIds: { readonly alpha: string; readonly beta: string };
  readonly setGhData: (data: MultiRepoGhData) => void;
  readonly openDesktop: (locale?: string) => Promise<Page>;
  readonly openMobile: (locale?: string) => Promise<Page>;
}

export async function withU13IssuesBoard(
  initialData: MultiRepoGhData,
  body: (env: U13IssuesBoardEnv) => Promise<void>,
): Promise<void> {
  await withBoardTools(async (tools) => {
    let ghHandle: MultiRepoGhHandle | null = null;
    await withOtherGroupEnv(
      {
        boardDistDir: tools.distDir,
        layout: (root) => {
          ghHandle = writeMultiRepoFakeGh(root, initialData);
          return buildU13Terminals(root);
        },
        startOptions: {
          createGithubCliAdapter: (opts) => {
            if (ghHandle === null) throw new Error("fake gh handle was not initialized");
            return createGithubCliAdapter({ ...opts, ghCommand: ghHandle.ghPath, cacheTtlMs: 0 });
          },
        },
      },
      async (env) => {
        if (ghHandle === null) throw new Error("fake gh handle missing after env setup");
        const activeGh = ghHandle;
        const server = await env.boot();
        const projectIds = await waitForRemoteProjectIds(server);
        await body({
          projectIds,
          setGhData: (next) => { activeGh.setData(next); },
          openDesktop: (locale = "zh-CN") => tools.openBoard(server, locale, { viewport: DESKTOP_VIEWPORT, waitForProjectList: false }),
          openMobile: (locale = "zh-CN") => tools.openBoard(server, locale, { viewport: MOBILE_VIEWPORT, hasTouch: true, waitForProjectList: false }),
        });
      },
    );
  });
}

export async function openIssuesPage(page: Page): Promise<void> {
  await waitForBoardReady(page);
  const entry = page.getByTestId("issues-open-button").filter({ visible: true }).first();
  if ((await entry.count()) === 0) {
    await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first().click();
  }
  await page.getByTestId("issues-open-button").filter({ visible: true }).first().click();
  await page.getByTestId("sidebar-issues-page").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
}

const GroupSummarySchema = z.object({ label: z.string(), count: z.number().nullable() });
type ObservedGroup = z.infer<typeof GroupSummarySchema>;

export async function readGroupOrderAndCounts(
  page: Page,
  scopeSelector: string,
  expectedLabels: readonly string[],
): Promise<readonly ObservedGroup[]> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const root = document.querySelector(${JSON.stringify(scopeSelector)});
    if (root === null) return [];
    const labels = ${JSON.stringify(expectedLabels)};
    const isVisible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible"; };
    const norm = (s) => (s ?? "").replace(/\\s+/gu, " ").trim();
    const esc = (s) => s.replace(/[.*+?^\${}()|[\\]\\\\]/gu, "\\\\$&");
    const siblingCount = (heading) => {
      const next = heading.nextElementSibling;
      if (next !== null && isVisible(next) && !/^(UL|OL|SECTION|NAV)$/u.test(next.tagName)) {
        const m = /^(\\d+)$/u.exec(norm(next.textContent));
        if (m !== null) return Number(m[1]);
      }
      const parent = heading.parentElement;
      if (parent === null) return null;
      for (const child of Array.from(parent.children)) {
        if (child === heading || !isVisible(child) || /^(UL|OL|SECTION|NAV|BUTTON|A)$/u.test(child.tagName)) continue;
        const m = /^(\\d+)$/u.exec(norm(child.textContent));
        if (m !== null) return Number(m[1]);
      }
      return null;
    };
    const found = [];
    for (const heading of Array.from(root.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]'))) {
      if (!isVisible(heading)) continue;
      const text = norm(heading.textContent);
      for (const label of labels) {
        const re = new RegExp("^" + esc(label) + "(?:[\\\\s\\\\u00b7:]*(\\\\d+))?$", "u");
        const m = re.exec(text);
        if (m !== null) {
          found.push({ label, count: m[1] !== undefined ? Number(m[1]) : siblingCount(heading) });
          break;
        }
      }
    }
    return found;
  })()`);
  return z.array(GroupSummarySchema).parse(raw);
}

const LongTitleGeometrySchema = z.object({
  found: z.boolean(),
  right: z.number(),
  containerRight: z.number(),
  height: z.number(),
  lineHeight: z.number(),
  elScrollWidth: z.number(),
  elClientWidth: z.number(),
  docScrollWidth: z.number(),
  innerWidth: z.number(),
});
type LongTitleGeometry = z.infer<typeof LongTitleGeometrySchema>;

export async function measureLongTitleInScope(
  page: Page,
  scopeSelector: string,
  titleText: string,
): Promise<LongTitleGeometry> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const scope = document.querySelector(${JSON.stringify(scopeSelector)});
    const docScrollWidth = document.documentElement.scrollWidth;
    const innerWidth = window.innerWidth;
    if (scope === null) return { found: false, right: 0, containerRight: 0, height: 0, lineHeight: 0, elScrollWidth: 0, elClientWidth: 0, docScrollWidth, innerWidth };
    const needle = ${JSON.stringify(titleText)};
    const isVisible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible"; };
    let target = null;
    for (const el of Array.from(scope.querySelectorAll("*"))) {
      if (!isVisible(el) || !(el.textContent ?? "").includes(needle)) continue;
      const hasMatchingChild = Array.from(el.children).some((c) => isVisible(c) && (c.textContent ?? "").includes(needle));
      if (!hasMatchingChild) { target = el; break; }
    }
    if (target === null) return { found: false, right: 0, containerRight: 0, height: 0, lineHeight: 0, elScrollWidth: 0, elClientWidth: 0, docScrollWidth, innerWidth };
    const rect = target.getBoundingClientRect();
    const scopeRect = scope.getBoundingClientRect();
    const style = getComputedStyle(target);
    const fontSize = Number.parseFloat(style.fontSize) || 16;
    const parsedLineHeight = Number.parseFloat(style.lineHeight);
    const lineHeight = Number.isFinite(parsedLineHeight) ? parsedLineHeight : fontSize * 1.4;
    return {
      found: true, right: rect.right, containerRight: scopeRect.right, height: rect.height,
      lineHeight, elScrollWidth: target.scrollWidth, elClientWidth: target.clientWidth, docScrollWidth, innerWidth,
    };
  })()`);
  return LongTitleGeometrySchema.parse(raw);
}

export async function collectCiPrefixedClasses(page: Page, rootSelector: string): Promise<readonly string[]> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const root = document.querySelector(${JSON.stringify(rootSelector)});
    if (root === null) return ["__ROOT_MISSING__:" + ${JSON.stringify(rootSelector)}];
    const hits = new Set();
    for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
      for (const cls of Array.from(el.classList)) {
        if (cls.startsWith("ci-")) hits.add(cls);
      }
    }
    return Array.from(hits).sort();
  })()`);
  return z.array(z.string()).parse(raw);
}
