import { ISSUE_GROUP_KEYS, type ProjectId } from "@orca-board/contract";
import { zhCnMessages } from "@orca-board/i18n";
import { screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { expect, vi } from "vitest";
import { createBoardApiClient, type BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { SidebarIssuesPage } from "./SidebarIssuesPage.tsx";
import type { SelectedIssueTarget } from "./use-issue-detail.ts";

// #930 验收测试夹具（组件层，happy-dom）：假的 issues.list、渲染工单页、按约定的结构读页面。
// 约定：项目卡片 data-testid="issues-project-<项目号>"；标题行是 <h3> 里的原生 <button type="button">，
// 带 aria-expanded / aria-controls；展开后各组组名是 <h4>。不认类名、不认 localStorage 的键名和格式。
// 项目名、单的标题由测试文件给（这里只放机制）。

/** 五组组名（中文词典），按固定顺序。 */
const LABELS: readonly string[] = ISSUE_GROUP_KEYS.map((key) => zhCnMessages[`board.issues_group_${key}`]);

export type Counts = readonly [number, number, number, number, number];

export interface CollapseSpec {
  readonly id: ProjectId;
  readonly name: string;
  readonly counts: Counts;
  readonly base: number;
  readonly titleOf: (groupIndex: number, index: number) => string;
}

export const numberOf = (spec: CollapseSpec, gi: number, i: number): number => spec.base + gi * 100 + i + 1;
const NOW = "2026-12-18T09:00:00.000Z";

function payloadOf(spec: CollapseSpec): unknown {
  const groups = ISSUE_GROUP_KEYS.map((key, gi) => ({
    key,
    issues: [...Array(spec.counts[gi] ?? 0).keys()].map((i) => ({
      number: numberOf(spec, gi, i), title: spec.titleOf(gi, i), url: "https://github.com/example-org/example-repo/issues/1",
      labels: [], updatedAt: NOW, closedAt: key === "recently_closed" ? NOW : null, pullRequests: [], workGroups: [],
    })),
  }));
  return { projectId: spec.id, truncated: false, groups };
}

function jsonResponse(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

export type Answer = () => Promise<Response>;
export const ok = (spec: CollapseSpec): Answer => () => jsonResponse(payloadOf(spec));
export const githubTimeout: Answer = () => jsonResponse({
  defined: true, status: 502, code: "GITHUB_UNAVAILABLE", message: "GITHUB_UNAVAILABLE",
  data: { params: { reason: "timeout" }, retryable: true, aiHint: "retry_with_backoff" },
}, 502);
export const neverAnswers: Answer = () => Promise.withResolvers<Response>().promise;

/** 按路径里的项目号回答 issues.list；calls 记下每次请求的路径。 */
export function apiFor(answers: ReadonlyMap<ProjectId, Answer>, calls: string[] = []): BoardApiClientBundle {
  return createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      calls.push(path);
      const hit = [...answers].find(([id]) => path.includes(id));
      return hit === undefined ? jsonResponse({ defined: false, status: 404, code: "NOT_FOUND", message: "NOT_FOUND" }, 404) : hit[1]();
    },
  });
}

export const allReady = (specs: readonly CollapseSpec[]): BoardApiClientBundle => apiFor(new Map(specs.map((spec) => [spec.id, ok(spec)])));

export interface PageOptions {
  readonly api: BoardApiClientBundle;
  readonly specs: readonly CollapseSpec[];
  readonly selectedProjectId?: ProjectId | null;
  readonly selectedIssue?: SelectedIssueTarget | null;
}

export function issuesPage(options: PageOptions): ReactElement {
  return (
    <SidebarIssuesPage
      locale="zh-CN"
      projects={options.specs.map(({ id, name }) => ({ id, name }))}
      selectedProjectId={options.selectedProjectId ?? null}
      projectFilter={<div />}
      apiBundle={options.api}
      selectedIssue={options.selectedIssue ?? null}
      onSelectIssue={vi.fn()}
      onUnauthorized={vi.fn()}
      onVersionMismatch={vi.fn()}
    />
  );
}

export const cardOf = (spec: CollapseSpec): HTMLElement => screen.getByTestId(`issues-project-${spec.id}`);

/** 标题行：<h3> 里的那个按钮（找不到或不止一个就直接报错）。 */
export function toggleOf(spec: CollapseSpec): HTMLElement {
  return within(within(cardOf(spec)).getByRole("heading", { level: 3 })).getByRole("button");
}

export const expandedOf = (spec: CollapseSpec): string | null => toggleOf(spec).getAttribute("aria-expanded");

export function panelOf(spec: CollapseSpec): HTMLElement | null {
  const panelId = toggleOf(spec).getAttribute("aria-controls") ?? "";
  return panelId === "" ? null : document.getElementById(panelId);
}

function isHiddenSelf(el: Element): boolean {
  return el.hasAttribute("hidden") || el.classList.contains("hidden") || (el instanceof HTMLElement && el.style.display === "none");
}

/** 不在文档里、或自己 / 某个外层带 hidden，都算看不见。 */
export function isHidden(el: Element | null): boolean {
  if (el === null || !el.isConnected) return true;
  for (let node: Element | null = el; node !== null; node = node.parentElement) {
    if (isHiddenSelf(node)) return true;
  }
  return false;
}

/** root 里看得见的字（跳过 hidden 的部分）。 */
export function visibleText(root: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node instanceof Element && isHiddenSelf(node)) return;
    if (node.nodeType === Node.TEXT_NODE) parts.push(node.textContent ?? "");
    node.childNodes.forEach(walk);
  };
  walk(root);
  return parts.join(" ");
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const countRe = (label: string): RegExp => new RegExp(`${escapeRe(label)}\\s*[:：·]?\\s*(\\d+)(?!\\d)`, "u");

/** 文字里每个出现的「组名 数目」。 */
export function headerCounts(text: string): Record<string, number> {
  return Object.fromEntries(LABELS.flatMap((label) => {
    const match = countRe(label).exec(text);
    return match === null ? [] : [[label, Number(match[1])]];
  }));
}

export const nonZero = (spec: CollapseSpec): Record<string, number> =>
  Object.fromEntries(LABELS.flatMap((label, gi) => ((spec.counts[gi] ?? 0) > 0 ? [[label, spec.counts[gi] ?? 0]] : [])));

/** 文字里出现的组名，按出现先后排。 */
export const labelOrder = (text: string): readonly string[] =>
  LABELS.filter((label) => text.includes(label)).sort((a, b) => text.indexOf(a) - text.indexOf(b));

/** el 的读屏名（Testing Library 按 ARIA 规则算的 accessible name）。 */
export function accessibleNameOf(el: HTMLElement): string {
  let found = "";
  within(el.parentElement ?? document.body).getByRole("button", {
    name: (name, node) => { if (node === el) found = name; return node === el; },
  });
  return found;
}

export interface GroupReading { readonly label: string; readonly count: number; readonly rows: number }

/** 每个 <h4> 往上找「只含这一个 <h4> 的最大外层」当这一组，数组里带「#号」的按钮或链接。 */
export function groupsIn(root: HTMLElement | null): readonly GroupReading[] {
  if (root === null) return [];
  return within(root).getAllByRole("heading", { level: 4 }).map((h4) => {
    let box: HTMLElement = h4;
    while (box.parentElement !== null && box.parentElement !== root && box.parentElement.querySelectorAll("h4").length === 1) box = box.parentElement;
    const text = h4.textContent;
    const label = LABELS.find((item) => text.includes(item)) ?? text;
    const rows = [...box.querySelectorAll("button, a")].filter((el) => /#\d+/u.test(el.textContent)).length;
    return { label, count: Number(countRe(label).exec(text)?.[1] ?? Number.NaN), rows };
  });
}

/** 照数据该看到的五组：五组列全，0 组也留组名和 0，组名旁的数目等于条数。 */
export const expectedGroups = (spec: CollapseSpec): readonly GroupReading[] =>
  LABELS.map((label, gi) => ({ label, count: spec.counts[gi] ?? 0, rows: spec.counts[gi] ?? 0 }));

/** 等标题行按数据显示出各非零组的单数。 */
export async function waitForSummary(spec: CollapseSpec): Promise<void> {
  await waitFor(() => { expect(headerCounts(toggleOf(spec).textContent)).toEqual(nonZero(spec)); });
}

export function storageSnapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < globalThis.localStorage.length; i += 1) {
    const key = globalThis.localStorage.key(i);
    if (key !== null) out[key] = globalThis.localStorage.getItem(key) ?? "";
  }
  return out;
}

const ORIGINAL_STORAGE = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const blocked = (): never => { throw new DOMException("localStorage blocked by #930 test", "SecurityError"); };
const THROWING_STORAGE: Storage = {
  get length(): number { return blocked(); },
  clear: blocked, getItem: blocked, key: blocked, removeItem: blocked, setItem: blocked,
};

/** "getter"：一取 localStorage 就抛 SecurityError；"methods"：取得到，但读写都抛。 */
export function breakLocalStorage(kind: "getter" | "methods"): void {
  const get = kind === "getter" ? blocked : (): Storage => THROWING_STORAGE;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get });
}

export function restoreLocalStorage(): void {
  if (ORIGINAL_STORAGE === undefined) Reflect.deleteProperty(globalThis, "localStorage");
  else Object.defineProperty(globalThis, "localStorage", ORIGINAL_STORAGE);
  globalThis.localStorage.clear();
}
