import { contractParts, type ContractOutputs } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { render, screen, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import { createElement, type ReactElement } from "react";
import { vi, type Mock } from "vitest";
import { WorkOverviewPage } from "./WorkOverviewPage.tsx";

// 进度总览页面（#1348）组件测试共用的造数、渲染和读页面的函数。只认看得见的文字和无障碍角色，不认类名和内部拆法。
// 界面上的中文和单名都由测试文件给，这里只放机制。

const { WorkOverviewSchema } = contractParts["work-groups/overview"].values;
export const STAGES = contractParts["work-groups/journal"].values.JOURNAL_STAGES;

export type WorkOverview = ContractOutputs["workGroups"]["overview"];
type BlockKey = "waiting" | "inProgress" | "queued" | "justMerged";
type ItemOf<Key extends BlockKey> = Extract<WorkOverview[Key], { status: "ok" }>["items"][number];
export type WaitingItem = ItemOf<"waiting">;
export type InProgressItem = ItemOf<"inProgress">;
type InProgressChild = InProgressItem["children"][number];
export type QueuedItem = ItemOf<"queued">;
export type JustMergedItem = ItemOf<"justMerged">;
type IssueRef = QueuedItem["issue"];
type Progress = NonNullable<InProgressItem["progress"]>;
type Gap = WorkOverview["waiting"]["gaps"][number];
export type GithubReason = NonNullable<Gap["githubReason"]>;

export type PageState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: WorkOverview; readonly isRefreshing: boolean }
  | { readonly status: "error"; readonly isRefreshing: boolean };

// ---- 造数：每份数据都过一遍接口的结构 ----

const MINUTE_MS = 60_000;
/** 页面拿到的「现在」。跟真的时钟、跟数据的 `generatedAt` 都不一样，用错了时长就对不上。 */
export const NOW_MS = Date.parse("2026-12-20T09:00:00.000Z");
export const minutesAgo = (minutes: number): string => new Date(NOW_MS - minutes * MINUTE_MS).toISOString();

export const ORCA = "repo:0123456789abcdef";
export const PRACTICE = "repo:fedcba9876543210";
const PROJECT_NAMES: Readonly<Record<string, string>> = { [ORCA]: "orca-board", [PRACTICE]: "practice-app" };
export const LONG_FILE_NAME = "outbound-github.owner-quote-lock.acceptance.e2e.test.ts";

export const issue = (number: number, title: string | null, projectId = ORCA): IssueRef =>
  ({ projectId, projectName: PROJECT_NAMES[projectId] ?? null, number, title });
export const progress = (stage: Progress["stage"], minutes: number | null, precision: Progress["precision"] = "exact"): Progress =>
  ({ stage, since: minutes === null ? null : minutesAgo(minutes), precision });
export const doing = (ref: IssueRef, step: Progress): InProgressItem => ({ issue: ref, progress: step, children: [], childrenTotal: 0 });
export const split = (ref: IssueRef, childrenTotal: number, children: InProgressChild[]): InProgressItem =>
  ({ issue: ref, progress: null, children, childrenTotal });
export const startedChild = (ref: IssueRef, step: Progress): InProgressChild => ({ issue: ref, progress: step, waitingFor: null });
export const idleChild = (ref: IssueRef, predecessor: number | null): InProgressChild =>
  ({ issue: ref, progress: null, waitingFor: queued(ref, predecessor).waitingFor });
export const queued = (ref: IssueRef, predecessor: number | null): QueuedItem =>
  ({ issue: ref, waitingFor: predecessor === null ? { type: "unknown" } : { type: "group_predecessor", number: predecessor } });
export const review = (ref: IssueRef, minutes: number): WaitingItem => waiting(`review/${ref.projectId}#${String(ref.number)}`, {
  kind: "review", question: ref.title, issue: ref, since: minutesAgo(minutes), target: { type: "issue", projectId: ref.projectId, number: ref.number },
});
export const merged = (ref: IssueRef, minutes: number | null): JustMergedItem =>
  ({ issue: ref, prNumber: ref.number + 1, mergedAt: minutes === null ? null : minutesAgo(minutes) });
/** `id` 照接口的格式：`agent/m1:t_1`、`report/7`、`review/<项目>#704`。 */
export const waiting = (id: WaitingItem["id"], fields: Partial<WaitingItem>): WaitingItem => ({
  id, kind: "answer", unrecorded: false, question: null, issue: null, agentName: null, since: minutesAgo(5),
  target: { type: "agent", agentId: "m1:t_liaison" }, ...fields,
});

export const gap = (source: "journal" | "inbox" | "terminals", projectId: string | null = null): Gap => ({ source, projectId, githubReason: null });
export const githubGap = (githubReason: GithubReason, projectId = ORCA): Gap => ({ source: "github", projectId, githubReason });
export const found = <Item>(items: Item[], gaps: Gap[] = [], unrecordedCount = 0): { status: "ok"; items: Item[]; gaps: Gap[]; unrecordedCount: number } =>
  ({ status: "ok", items, gaps, unrecordedCount });
export const lost = (...gaps: Gap[]): { status: "unavailable"; gaps: Gap[] } => ({ status: "unavailable", gaps });

type OverviewInput = Partial<Omit<WorkOverview, "generatedAt" | "waiting">> & {
  readonly waiting?: WorkOverview["waiting"] | Omit<Extract<WorkOverview["waiting"], { status: "ok" }>, "beforeUpdate">;
};

/** 没写的块都是「查到了、零条」。 */
export function overview(blocks: OverviewInput): WorkOverview {
  const waitingBlock = blocks.waiting ?? found([]);
  const normalizedWaiting = waitingBlock.status === "ok" && !("beforeUpdate" in waitingBlock)
    ? { ...waitingBlock, beforeUpdate: [] }
    : waitingBlock;
  return WorkOverviewSchema.parse({
    generatedAt: minutesAgo(3), waiting: normalizedWaiting,
    inProgress: blocks.inProgress ?? found([]), queued: blocks.queued ?? found([]), justMerged: blocks.justMerged ?? found([]),
  });
}

/** `count` 张单，单号从 `first` 起连着，单名都用 `title`。 */
export const numberedIssues = (count: number, first: number, title: string): IssueRef[] =>
  [...Array(count).keys()].map((index) => issue(first + index, title));

// ---- 渲染 ----

interface PageHandlers {
  readonly onOpenAgent: Mock<(agentId: string) => void>;
  readonly onOpenIssue: Mock<(target: { readonly projectId: string; readonly number: number }) => void>;
  readonly onRetry: Mock<() => void>;
}

interface PageOptions {
  readonly locale?: Locale;
  readonly nowMs?: number;
  readonly isRefreshing?: boolean;
}

export interface RenderedPage extends PageHandlers {
  readonly container: HTMLElement;
  readonly user: UserEvent;
  /** 同一个页面换一份数据或换一个「现在」，等于外面推来了新的。 */
  readonly update: (data: WorkOverview, options?: PageOptions) => void;
}

export function renderState(state: PageState, { locale = "zh-CN", nowMs = NOW_MS }: PageOptions = {}): RenderedPage {
  const handlers: PageHandlers = { onOpenAgent: vi.fn(), onOpenIssue: vi.fn(), onRetry: vi.fn() };
  const page = (next: PageState, at: number): ReactElement => createElement(WorkOverviewPage, { locale, state: next, nowMs: at, ...handlers });
  const view = render(page(state, nowMs));
  return {
    ...handlers,
    container: view.container,
    user: userEvent.setup(),
    update: (data, options = {}) => {
      view.rerender(page({ status: "ready", data, isRefreshing: options.isRefreshing ?? false }, options.nowMs ?? nowMs));
    },
  };
}

export const renderPage = (data: WorkOverview, options: PageOptions = {}): RenderedPage =>
  renderState({ status: "ready", data, isRefreshing: options.isRefreshing ?? false }, options);

// ---- 读页面 ----

export const block = (name: string): HTMLElement => screen.getByRole("region", { name });
export const textOf = (name: string): string => block(name).textContent;
export const jumpBar = (): HTMLElement => screen.getByRole("navigation");

export function jumpButton(name: string): HTMLElement {
  const button = within(jumpBar()).getAllByRole("button").find((candidate) => candidate.textContent.includes(name));
  if (button === undefined) throw new Error(`No jump button for ${name}`);
  return button;
}

/**
 * 每个数写在两处：手机上贴顶的那排，和块自己的标题后面。两处一样才返回这个数，不一样就把两处都返回，断言会红。
 * 标题后面的数要单独写出来：只有「查不到 · 原因」那句不算。
 */
export function countOf(name: string): string {
  const inJumpBar = jumpButton(name).textContent.replace(name, "").trim();
  const afterHeading = textOf(name).trim().slice(name.length).trim();
  const agrees = inJumpBar !== "" && afterHeading.startsWith(inJumpBar) && !/^(?:\d| ·)/u.test(afterHeading.slice(inJumpBar.length));
  return agrees ? inJumpBar : `${inJumpBar} ≠ ${afterHeading.slice(0, 20)}`;
}

/** `sentences` 里哪几句写在这一块里；写了两遍的就出现两次。 */
export const sentencesIn = (name: string, sentences: readonly string[]): string[] =>
  sentences.flatMap((sentence) => Array<string>(textOf(name).split(sentence).length - 1).fill(sentence));

/** 一行就是一个按钮，名字里有单号和单名；箭头的名字里没有单名，不会认错。 */
export const row = (name: string, ref: IssueRef): HTMLElement =>
  within(block(name)).getByRole("button", {
    name: (accessibleName) => accessibleName.includes(`#${String(ref.number)}`) && accessibleName.includes(ref.title ?? ""),
  });

/** 块里现在列着的单号，从上到下；大单的箭头（带 `aria-expanded`）不算。 */
export const listedNumbers = (name: string): number[] =>
  within(block(name)).queryAllByRole("button")
    .filter((button) => !button.hasAttribute("aria-expanded"))
    .flatMap((button) => /#(\d+)/u.exec(button.textContent)?.slice(1, 2).map(Number) ?? []);

export const buttonIn = (name: string, label: string | RegExp): HTMLElement | null => within(block(name)).queryByRole("button", { name: label });
