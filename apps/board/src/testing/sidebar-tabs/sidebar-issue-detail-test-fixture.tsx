// #555 shared test fixture: fake `issues.get` + `issues.list`, board snapshot with work-group AIs,
// and external DOM queries for the issue detail view.
import {
  API_PREFIX, GetIssueOutputSchema, OTHER_PROJECT_ID, Segment3BoardEventSchema,
  type GetIssueOutput, type GithubUnavailableReason, type IssueComment, type IssuePullRequest,
  type IssueWorkGroup, type Segment3BoardEvent,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { waitFor } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { expect } from "vitest";
import { buttonsNamed, wordsOf } from "./sidebar-ci-test-fixture.tsx";
import { ALPHA_GROUPS, BETA_GROUPS, DATA_TEXTS, FakeIssuesApi, clickableOf, titleElement } from "./sidebar-issues-list-test-fixture.tsx";
import {
  ALPHA, ALPHA_ID, BETA, BETA_ID, GAMMA, GAMMA_ID, OPEN_AGENT, OTHER_NAME,
  agent, openBoardWithConversation, openIssuesPage, textOf,
} from "./sidebar-issues-test-fixture.tsx";

const HTTPS = ["https", "://"].join("");
const REPO_WEB_BASE = `${HTTPS}${["github", "com"].join(".")}/example-org/example-repo`;
const DOCS_WEB_BASE = `${HTTPS}${["example", "com"].join(".")}`;

const DETAIL_NOW_ISO = "2026-12-07T10:10:00.000Z";
export const DETAIL_NOW_MS = Date.parse(DETAIL_NOW_ISO);

export const WORK_GROUP_NAME = "alpha-grp-111";
export const LEAD_AGENT_ID = "m1:t1";
export const LEAD_AGENT_NAME = "alpha-lead";
const WORKER_AGENT_ID = "m1:t3";
export const WORKER_AGENT_NAME = "alpha-worker";

export const TARGET_ISSUE = { number: 111, title: "alpha doing first", url: `${REPO_WEB_BASE}/issues/111`, body: "Plain detail body paragraph" } as const;
export const OTHER_ALPHA_ISSUE = { number: 101, title: "alpha wait first", url: `${REPO_WEB_BASE}/issues/101`, body: "Waiting owner detail body" } as const;
export const BETA_OPEN_ISSUE = { number: 221, title: "beta review first", url: `${REPO_WEB_BASE}/issues/221`, body: "Beta pull request open body" } as const;

export const ISSUE_PRS = {
  ready: { number: 301, url: `${REPO_WEB_BASE}/pull/301`, isDraft: false },
  draft: { number: 302, url: `${REPO_WEB_BASE}/pull/302`, isDraft: true },
} as const satisfies Readonly<Record<string, IssuePullRequest>>;

export const ISSUE_COMMENTS: readonly IssueComment[] = [
  { author: "octo-reviewer", createdAt: "2026-12-05T18:55:00.000Z", body: "First comment note" },
  { author: "octo-lead", createdAt: "2026-12-07T09:47:00.000Z", body: "Second comment reply" },
];

const ISSUE_WORK_GROUPS: readonly IssueWorkGroup[] = [
  { name: WORK_GROUP_NAME, agents: [{ id: LEAD_AGENT_ID, status: "working" }, { id: WORKER_AGENT_ID, status: "idle" }] },
];

export const MARKDOWN_LINKS = { bodyRef: `${DOCS_WEB_BASE}/docs-ref`, commentRef: `${DOCS_WEB_BASE}/comment-guide` } as const;

const LT = String.fromCharCode(60);
const GT = String.fromCharCode(62);
const SCRIPT_TAG = ["scr", "ipt"].join("");
const ERR_ATTR = ["on", "error"].join("");

function xssProbes(flagName: string): readonly string[] {
  return [
    `${LT}${SCRIPT_TAG}${GT}globalThis.${flagName} = 1;${LT}/${SCRIPT_TAG}${GT}`,
    `${LT}img src="invalid-probe" ${ERR_ATTR}="globalThis.${flagName} = 2" /${GT}`,
  ];
}

export const MARKDOWN_BODY = [
  "## Detail Heading Sample", "",
  `Some **bold phrase** and \`inlineToken\` with [External Reference](${MARKDOWN_LINKS.bodyRef}).`, "",
  "- First bullet entry", "- Second bullet entry", "",
  "```ts", "const sampleBlock = 42;", "```", "",
  "| Stage | Outcome |", "| --- | --- |", "| Build | Green |", "",
  ...xssProbes("bodyProbeRan"),
].join("\n");

export const MARKDOWN_COMMENT_BODY = [
  "### Comment Subheading", "",
  `Comment has **strong remark**, \`commentCode\`, and [Comment Guide](${MARKDOWN_LINKS.commentRef}).`, "",
  "- Comment item one", "",
  ...xssProbes("commentProbeRan"),
].join("\n");

const DETAIL_TIMESTAMPS: readonly string[] = ["2026-12-07T09:00:00.000Z", ...ISSUE_COMMENTS.map((c) => c.createdAt)];

export const DETAIL_DATA_TEXTS: readonly string[] = [
  ...DATA_TEXTS, TARGET_ISSUE.body, OTHER_ALPHA_ISSUE.body, BETA_OPEN_ISSUE.body,
  WORK_GROUP_NAME, LEAD_AGENT_NAME, WORKER_AGENT_NAME,
  ...ISSUE_COMMENTS.flatMap((c) => [c.author, c.body]),
].sort((a, b) => b.length - a.length);

interface BuildIssueDetailOptions {
  readonly number?: number;
  readonly title?: string;
  readonly url?: string;
  readonly body?: string;
  readonly comments?: readonly IssueComment[];
  readonly pullRequests?: readonly IssuePullRequest[];
  readonly workGroups?: readonly IssueWorkGroup[];
}

export function buildIssueDetail(options: BuildIssueDetailOptions = {}): GetIssueOutput {
  const num = options.number ?? TARGET_ISSUE.number;
  return GetIssueOutputSchema.parse({
    number: num, title: options.title ?? TARGET_ISSUE.title,
    url: options.url ?? `${REPO_WEB_BASE}/issues/${String(num)}`,
    labels: [], updatedAt: "2026-12-07T09:00:00.000Z", closedAt: null,
    pullRequests: options.pullRequests ?? [ISSUE_PRS.ready, ISSUE_PRS.draft],
    workGroups: options.workGroups ?? ISSUE_WORK_GROUPS,
    body: options.body ?? TARGET_ISSUE.body, comments: options.comments ?? ISSUE_COMMENTS,
  });
}

export type FakeIssueDetailReply =
  | GetIssueOutput
  | { readonly error: "ISSUE_NOT_FOUND" }
  | { readonly githubError: GithubUnavailableReason };

interface DetailCallRecord { readonly projectId: string; readonly number: number }

function defaultDetailReply(projectId: string, issueNumber: number): FakeIssueDetailReply {
  if (projectId === ALPHA_ID && issueNumber === TARGET_ISSUE.number) return buildIssueDetail();
  if (projectId === ALPHA_ID && issueNumber === OTHER_ALPHA_ISSUE.number) {
    return buildIssueDetail({ ...OTHER_ALPHA_ISSUE, comments: [], pullRequests: [], workGroups: [] });
  }
  if (projectId === BETA_ID && issueNumber === BETA_OPEN_ISSUE.number) {
    return buildIssueDetail({ ...BETA_OPEN_ISSUE, comments: [], pullRequests: [], workGroups: [] });
  }
  const known = [...Object.values(ALPHA_GROUPS).flat(), ...Object.values(BETA_GROUPS).flat()].find((i) => i.number === issueNumber);
  if (known !== undefined) return buildIssueDetail({ number: known.number, title: known.title, comments: [], pullRequests: [], workGroups: [] });
  return { error: "ISSUE_NOT_FOUND" };
}

function jsonReply(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

export class FakeIssueDetailApi {
  readonly listApi = new FakeIssuesApi();
  readonly detailCalls: DetailCallRecord[] = [];
  replyDetail: (projectId: string, issueNumber: number, callCount: number) => FakeIssueDetailReply | Promise<FakeIssueDetailReply> =
    (projectId, issueNumber) => defaultDetailReply(projectId, issueNumber);

  detailCallsFor(projectId: string, issueNumber: number): number {
    return this.detailCalls.filter((c) => c.projectId === projectId && c.number === issueNumber).length;
  }

  async handleDetail(projectId: string, issueNumber: number): Promise<Response> {
    this.detailCalls.push({ projectId, number: issueNumber });
    const outcome = await this.replyDetail(projectId, issueNumber, this.detailCallsFor(projectId, issueNumber));
    if ("error" in outcome) {
      return jsonReply({
        defined: true, status: 404, code: "ISSUE_NOT_FOUND", message: "ISSUE_NOT_FOUND",
        data: { params: { projectId, number: issueNumber }, retryable: false, aiHint: "fix_input" },
      }, 404);
    }
    if ("githubError" in outcome) {
      const isTimeout = outcome.githubError === "timeout";
      return jsonReply({
        defined: true, status: 502, code: "GITHUB_UNAVAILABLE", message: "GITHUB_UNAVAILABLE",
        data: { params: { reason: outcome.githubError }, retryable: isTimeout, aiHint: isTimeout ? "retry_with_backoff" : "request_owner_action" },
      }, 502);
    }
    return jsonReply(outcome, 200);
  }
}

const LIST_ISSUES_RE = new RegExp(`^${API_PREFIX}/projects/([^/]+)/issues/?$`, "u");
const GET_ISSUE_RE = new RegExp(`^${API_PREFIX}/projects/([^/]+)/issues/(\\d+)/?$`, "u");

export function wrapWithIssueApis(detailApi: FakeIssueDetailApi): (base: typeof globalThis.fetch) => typeof globalThis.fetch {
  return (base) => (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = decodeURIComponent(new URL(req.url).pathname);
    if (req.method === "GET") {
      const detailMatch = GET_ISSUE_RE.exec(pathname);
      if (detailMatch?.[1] !== undefined && detailMatch[2] !== undefined) return detailApi.handleDetail(detailMatch[1], Number(detailMatch[2]));
      const listMatch = LIST_ISSUES_RE.exec(pathname);
      if (listMatch?.[1] !== undefined) return detailApi.listApi.handle(listMatch[1]);
    }
    return base(req);
  };
}

export function makeDetailBoardSnapshot(): Segment3BoardEvent {
  const lead = { ...agent(LEAD_AGENT_ID, ALPHA_ID, LEAD_AGENT_NAME), roleLabel: "lead", groupLabel: WORK_GROUP_NAME, status: "working" };
  const worker = { ...agent(WORKER_AGENT_ID, ALPHA_ID, WORKER_AGENT_NAME), provider: "agy", roleLabel: "worker", groupLabel: WORK_GROUP_NAME, status: "idle" };
  return Segment3BoardEventSchema.parse({
    kind: "snapshot", seq: 1, serverTime: DETAIL_NOW_ISO, reason: "initial",
    projects: [
      { kind: "remote_repo", id: ALPHA_ID, machineCode: null, name: ALPHA, agents: [lead, agent(OPEN_AGENT, ALPHA_ID, "alpha-two"), worker], terminals: [] },
      { kind: "remote_repo", id: BETA_ID, machineCode: null, name: BETA, agents: [agent("m1:t4", BETA_ID, "beta-one")], terminals: [] },
      { kind: "local", id: GAMMA_ID, machineCode: "m1", name: GAMMA, agents: [agent("m1:t5", GAMMA_ID, "gamma-one")], terminals: [] },
      { kind: "other", id: OTHER_PROJECT_ID, machineCode: null, name: OTHER_NAME, agents: [agent("m1:t6", OTHER_PROJECT_ID, "other-one")], terminals: [] },
    ],
  });
}

interface OpenWideIssuesDetail {
  readonly user: UserEvent;
  readonly sidebar: HTMLElement;
  readonly page: HTMLElement;
  readonly detailApi: FakeIssueDetailApi;
}

async function expandCollapsedIssueProjects(user: UserEvent, scope: HTMLElement): Promise<void> {
  for (const toggle of scope.querySelectorAll<HTMLElement>('[data-testid^="issues-project-"] h3 button[aria-expanded="false"]')) {
    await user.click(toggle);
  }
}

export async function openIssuesWithDetailApi(locale: Locale, detailApi: FakeIssueDetailApi = new FakeIssueDetailApi()): Promise<OpenWideIssuesDetail> {
  globalThis.localStorage.removeItem("orca-board.issues.expanded-projects");
  const board = await openBoardWithConversation(locale, { snapshot: makeDetailBoardSnapshot(), wrapFetch: wrapWithIssueApis(detailApi) });
  const page = await openIssuesPage(board.user, board.sidebar);
  await expandCollapsedIssueProjects(board.user, page);
  return { ...board, page, detailApi };
}

export function isVisibleOnPage(el: Element | null): boolean {
  return el !== null && document.body.contains(el) && el.closest("[hidden]") === null;
}

export async function clickIssueRow(user: UserEvent, scope: HTMLElement, title: string): Promise<void> {
  const found = await waitFor(() => {
    const el = titleElement(scope, title);
    if (el === null) throw new Error(`issue row "${title}" not found; text: ${textOf(scope).slice(0, 300)}`);
    return el;
  });
  if (!isVisibleOnPage(found)) {
    const toggle = found.closest<HTMLElement>('[data-testid^="issues-project-"]')?.querySelector<HTMLElement>('h3 button[aria-expanded="false"]') ?? null;
    if (toggle !== null) await user.click(toggle);
  }
  const clickable = await waitFor(() => {
    const current = titleElement(scope, title);
    if (current === null || !isVisibleOnPage(current)) throw new Error(`issue row "${title}" is not visible; text: ${textOf(scope).slice(0, 300)}`);
    const btn = clickableOf(current);
    if (btn === null) throw new Error(`issue row "${title}" is not inside a clickable control`);
    return btn;
  });
  await user.click(clickable);
}

function hasListOrTabChrome(el: HTMLElement): boolean {
  if (el.querySelector('[data-testid="conversation-view"], [data-testid="sidebar-bottom-entries"], [data-testid="sidebar-project-filter"]') !== null) return true;
  return isVisibleOnPage(titleElement(el, TARGET_ISSUE.title)) && isVisibleOnPage(titleElement(el, OTHER_ALPHA_ISSUE.title));
}

export function findDetailByIssueUrl(issueUrl: string): HTMLElement | null {
  const anchor = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).find(
    (a) => a.getAttribute("href") === issueUrl && isVisibleOnPage(a) && a.closest('[data-testid="conversation-view"]') === null,
  );
  if (anchor === undefined) return null;
  let current: HTMLElement = anchor;
  for (let parent = current.parentElement; parent !== null && parent !== document.body && parent.tagName !== "MAIN"; parent = parent.parentElement) {
    if (hasListOrTabChrome(parent)) break;
    current = parent;
  }
  return current;
}

export async function waitForDetail(issueUrl: string = TARGET_ISSUE.url): Promise<HTMLElement> {
  return waitFor(() => {
    const detail = findDetailByIssueUrl(issueUrl);
    expect(detail, `issue detail with GitHub link ${issueUrl} should be open`).not.toBeNull();
    if (detail === null) throw new Error(`issue detail for ${issueUrl} not open`);
    return detail;
  });
}

export function findCloseDetailButton(detail: HTMLElement): HTMLElement {
  const byEnglish = buttonsNamed(detail, /close|back|dismiss|return/iu)[0];
  if (byEnglish !== undefined) return byEnglish;
  const first = Array.from(detail.querySelectorAll<HTMLElement>('button, [role="button"]')).find((btn) => {
    const label = wordsOf(btn);
    return label !== "" && !label.includes(LEAD_AGENT_NAME) && !label.includes(WORKER_AGENT_NAME);
  });
  if (first === undefined) throw new Error(`no close/back button inside issue detail; detail text: ${textOf(detail).slice(0, 300)}`);
  return first;
}

export function disjointSubtree(scope: HTMLElement, target: HTMLElement, others: readonly HTMLElement[]): HTMLElement {
  let current = target;
  for (let parent = current.parentElement; parent !== null && scope.contains(parent); parent = parent.parentElement) {
    if (others.some((other) => parent.contains(other))) break;
    current = parent;
  }
  return current;
}

export function visibleWorkspaceRoot(): HTMLElement {
  return document.querySelector<HTMLElement>("main.board-main") ?? document.body;
}

export function visibleWorkspaceText(): string {
  const walker = document.createTreeWalker(visibleWorkspaceRoot(), NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (parent === null || !isVisibleOnPage(parent) || parent.closest('[data-testid="conversation-view"]') !== null) continue;
    const trimmed = (node.textContent ?? "").trim();
    if (trimmed !== "") parts.push(trimmed);
  }
  return parts.join(" ");
}

function collectDateFormats(locale: Locale, ms: number): Set<string> {
  const out = new Set<string>([new Intl.DateTimeFormat(locale).format(ms)]);
  const formatStyles = ["full", "long", "medium", "short"] as const;
  for (const dateStyle of formatStyles) {
    out.add(new Intl.DateTimeFormat(locale, { dateStyle }).format(ms));
    for (const timeStyle of formatStyles) out.add(new Intl.DateTimeFormat(locale, { dateStyle, timeStyle }).format(ms));
  }
  const units = [["minute", 60_000], ["hour", 3_600_000], ["day", 86_400_000]] as const;
  for (const numeric of ["always", "auto"] as const) {
    for (const style of ["long", "short", "narrow"] as const) {
      const rtf = new Intl.RelativeTimeFormat(locale, { numeric, style });
      for (const [unit, divisor] of units) out.add(rtf.format(-Math.round((DETAIL_NOW_MS - ms) / divisor), unit));
    }
  }
  return out;
}

export function isBuiltInDetailTimestamp(locale: Locale, text: string, isoTimestamps: readonly string[] = DETAIL_TIMESTAMPS): boolean {
  const trimmed = text.trim();
  return isoTimestamps.some((iso) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && collectDateFormats(locale, ms).has(trimmed);
  });
}
