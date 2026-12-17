// #546 / #648 验收测试共用（组件测试，宽屏 1280px）：造看板快照、通过底部入口打开主区 CI 页、从外面读 CI 页。
// `ci.list` 的假数据和假接口见 sidebar-ci-test-data.ts。
import { API_PREFIX, OTHER_PROJECT_ID, Segment3BoardEventSchema, type Segment3BoardEvent } from "@orca-board/contract";
import { enMessages, zhCnMessages, type Locale } from "@orca-board/i18n";
import { waitFor } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { expect } from "vitest";
import { NOW_ISO, STARTED_MINUTES, type FakeCiApi } from "./sidebar-ci-test-data.ts";
import {
  ALPHA,
  ALPHA_ID,
  BETA,
  BETA_ID,
  GAMMA,
  GAMMA_ID,
  OPEN_AGENT,
  OTHER_NAME,
  agent,
  bottomEntryByTestId,
  ciPage,
  detailStage,
  openBoardWithConversation,
  textOf,
  type OpenBoard,
} from "./sidebar-issues-test-fixture.tsx";

export const CI_TAB_LABEL = "CI";

// ---- 打开看板、CI 页 ----

function makeSnapshot(withGithubProjects: boolean): Segment3BoardEvent {
  const remote = [
    { kind: "remote_repo", id: ALPHA_ID, machineCode: null, name: ALPHA, agents: [agent(OPEN_AGENT, ALPHA_ID, "alpha-two")], terminals: [] },
    { kind: "remote_repo", id: BETA_ID, machineCode: null, name: BETA, agents: [agent("m1:t4", BETA_ID, "beta-one")], terminals: [] },
  ];
  const gammaAgents = withGithubProjects ? [agent("m1:t5", GAMMA_ID, "gamma-one")] : [agent(OPEN_AGENT, GAMMA_ID, "gamma-two")];
  return Segment3BoardEventSchema.parse({
    kind: "snapshot", seq: 1, serverTime: NOW_ISO, reason: "initial",
    projects: [
      ...(withGithubProjects ? remote : []),
      { kind: "local", id: GAMMA_ID, machineCode: "m1", name: GAMMA, agents: gammaAgents, terminals: [] },
      { kind: "other", id: OTHER_PROJECT_ID, machineCode: null, name: OTHER_NAME, agents: [agent("m1:t6", OTHER_PROJECT_ID, "other-one")], terminals: [] },
    ],
  });
}

/** 宽屏打开看板（`ci.list` 由 ci 回），从整页列表点开一个 AI 的对话，等左栏出来。 */
export async function openBoardWithCi(locale: Locale, ci: FakeCiApi, options: { readonly withGithubProjects?: boolean } = {}): Promise<OpenBoard> {
  const wrapFetch = (base: typeof globalThis.fetch): typeof globalThis.fetch => (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (req.method === "GET" && decodeURIComponent(url.pathname) === `${API_PREFIX}/ci`) return ci.handle(url);
    return base(req);
  };
  return openBoardWithConversation(locale, { snapshot: makeSnapshot(options.withGithubProjects ?? true), wrapFetch });
}

/** 点左栏底部「CI」入口，等它 aria-pressed=true 且主区 CI 页显示出来。 */
export async function openCiPage(user: UserEvent, sidebar: HTMLElement): Promise<HTMLElement> {
  const button = bottomEntryByTestId(sidebar, "ci-open-button");
  await user.click(button);
  return waitFor(() => {
    expect(button.getAttribute("aria-pressed"), "clicked CI entry is pressed").toBe("true");
    const stage = detailStage();
    const page = stage === null ? null : ciPage(stage);
    if (page === null) throw new Error("no visible CI page in main stage (.board-detail-stage [data-testid=sidebar-ci-page])");
    return page;
  });
}

export function runLink(page: HTMLElement, url: string): HTMLAnchorElement | null {
  return Array.from(page.querySelectorAll<HTMLAnchorElement>("a[href]")).find((a) => a.getAttribute("href") === url) ?? null;
}

export async function waitForRun(page: HTMLElement, url: string): Promise<HTMLAnchorElement> {
  return waitFor(() => {
    const link = runLink(page, url);
    if (link === null) throw new Error(`no link to ${url} on the CI page; page text: ${textOf(page).slice(0, 400)}`);
    return link;
  });
}

/** 一行：包着链接的 li / listitem / tr / row；没有就是链接本身。 */
function rowOf(page: HTMLElement, link: HTMLElement): HTMLElement {
  const row = link.closest<HTMLElement>('li, [role="listitem"], tr, [role="row"]');
  return row !== null && page.contains(row) ? row : link;
}

function labelOf(el: HTMLElement): string | null {
  const aria = el.getAttribute("aria-label");
  if (aria !== null && aria.trim() !== "") return aria.trim();
  const ids = el.getAttribute("aria-labelledby");
  if (ids === null || ids.trim() === "") return null;
  const text = ids.split(/\s+/u).map((id) => document.getElementById(id)?.textContent.trim() ?? "").join(" ").trim();
  return text === "" ? null : text;
}

const GROUPING = new Set(["group", "list", "region"]);
const GROUPING_TAGS = new Set(["SECTION", "UL", "OL"]);

/** 运行所在分组的名字；项目名不算。 */
export function groupLabelOf(page: HTMLElement, link: HTMLElement, projectNames: readonly string[]): string | null {
  for (let el = link.parentElement; el !== null && el !== page; el = el.parentElement) {
    if (!GROUPING.has(el.getAttribute("role") ?? "") && !GROUPING_TAGS.has(el.tagName)) continue;
    const label = labelOf(el);
    if (label !== null && !projectNames.some((name) => label.includes(name))) return label;
  }
  const headings = Array.from(page.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6, [role="heading"]'))
    .filter((h) => (h.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
    .filter((h) => !projectNames.some((name) => textOf(h).includes(name)));
  const last = headings.at(-1);
  return last === undefined ? null : textOf(last);
}

/** el 里所有含字母的文字节点（去掉首尾空白），不进 select。 */
export function textNodesOf(el: HTMLElement, options: { readonly skipLinks?: boolean } = {}): Text[] {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (!(node instanceof Text)) continue;
    const parent = node.parentElement;
    if (parent === null || parent.closest("select") !== null) continue;
    if (options.skipLinks === true && parent.closest("a") !== null) continue;
    if (/\p{L}/u.test(node.data)) nodes.push(node);
  }
  return nodes;
}

/** 从包着 label 的文字节点往上走，走到再往上就会包进 others 里任何一个为止。 */
export function containerOf(scope: HTMLElement, label: string, others: readonly string[], options: { readonly skipLinks?: boolean } = {}): HTMLElement {
  const node = textNodesOf(scope, options).find((n) => n.data.includes(label));
  const start = node?.parentElement ?? null;
  if (start === null) throw new Error(`"${label}" is not shown on the CI page`);
  let el: HTMLElement = start;
  for (let parent = el.parentElement; parent !== null && scope.contains(parent); parent = parent.parentElement) {
    if (others.some((other) => parent.textContent.includes(other))) break;
    el = parent;
  }
  return el;
}

/** a 在 b 之前（文档顺序）。 */
export function isBefore(a: Node, b: Node): boolean {
  return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

/** role=button 或 <button>，看得见的名字（aria-label 或文字）匹配 pattern。 */
export function buttonsNamed(scope: HTMLElement, pattern: RegExp): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>('button, [role="button"]'))
    .filter((b) => pattern.test(labelOf(b) ?? textOf(b)));
}

export interface OpenCi extends OpenBoard {
  readonly ci: FakeCiApi;
  readonly page: HTMLElement;
}

export async function openCi(locale: Locale, ci: FakeCiApi, options: { readonly withGithubProjects?: boolean } = {}): Promise<OpenCi> {
  const board = await openBoardWithCi(locale, ci, options);
  const page = await openCiPage(board.user, board.sidebar);
  return { ...board, ci, page };
}

/** 元素的文字，加上它和里面元素的 aria-label / title（图标配读屏名字也算文字标记）。 */
export function wordsOf(el: HTMLElement): string {
  const named = [el, ...Array.from(el.querySelectorAll<HTMLElement>("[aria-label], [title]"))];
  const extra = named.flatMap((n) => [n.getAttribute("aria-label") ?? "", n.getAttribute("title") ?? ""]);
  return [textOf(el), ...extra].join(" ").replace(/\s+/gu, " ").trim();
}

export function rowFor(page: HTMLElement, url: string): HTMLElement {
  const link = runLink(page, url);
  if (link === null) throw new Error(`no link to ${url} on the CI page`);
  return rowOf(page, link);
}

// ---- 词典 ----

interface Template {
  readonly key: string;
  readonly pattern: RegExp;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function variantsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).filter((v): v is string => typeof v === "string");
}

const PLACEHOLDER = /\{[A-Za-z][A-Za-z0-9_]*\}/gu;

function templatesOf(locale: Locale): Template[] {
  const dict: Record<string, unknown> = locale === "en" ? enMessages : zhCnMessages;
  return Object.entries(dict).flatMap(([key, value]) => variantsOf(value)
    // 只有占位符和标点的模板（如 "{name}"）能配上任何字，不算。
    .filter((variant) => /\p{L}/u.test(variant.replace(PLACEHOLDER, "")))
    .map((variant) => {
      const source = escapeRegExp(variant.trim()).replace(/\\\{[A-Za-z][A-Za-z0-9_]*\\\}/gu, ".+?");
      return { key, pattern: new RegExp(`^${source}$`, "su") };
    }));
}

/** 这段文字是哪些词典键（含带占位符的模板）的值。 */
export function dictKeysFor(locale: Locale, text: string): string[] {
  const trimmed = text.trim();
  return [...new Set(templatesOf(locale).filter((t) => t.pattern.test(trimmed)).map((t) => t.key))];
}

/** 浏览器内置的「7 分钟前」一类说法（Intl.RelativeTimeFormat），不算写死的界面文字。 */
export function isBuiltInRelativeTime(locale: Locale, text: string): boolean {
  const said = new Set<string>();
  for (const numeric of ["always", "auto"] as const) {
    for (const style of ["long", "short", "narrow"] as const) {
      said.add(new Intl.RelativeTimeFormat(locale, { numeric, style }).format(-STARTED_MINUTES, "minute"));
    }
  }
  return said.has(text.trim());
}
