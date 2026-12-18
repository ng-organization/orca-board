// @vitest-environment happy-dom
import type { CiActiveRun, CiCompletedRun, CiJob, CiProject } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { CiProjectCard } from "./CiProjectCard.tsx";

const HOUR_MS = 60 * 60 * 1000;
const REFERENCE_NOW_MS = Date.parse("2026-12-18T12:00:00.000Z");

afterEach(() => {
  cleanup();
});

function hoursAgoIso(hours: number): string {
  return new Date(REFERENCE_NOW_MS - hours * HOUR_MS).toISOString();
}

function makeJob(runId: number, status = "in_progress"): CiJob {
  const jobId = runId * 10 + 1;
  return {
    id: jobId,
    name: `job-${String(runId)}`,
    status,
    runnerKind: "self_hosted",
    runnerName: "runner-alpha",
    htmlUrl: `https://github.com/example-org/alpha/actions/runs/${String(runId)}/job/${String(jobId)}`,
  };
}

function makeActiveRun(options: {
  readonly id: number;
  readonly name: string;
  readonly hoursAgo: number;
  readonly jobs?: readonly CiJob[];
  readonly jobsError?: CiActiveRun["jobsError"];
}): CiActiveRun {
  return {
    id: options.id,
    workflowName: options.name,
    branch: `branch-${options.name}`,
    event: "push",
    startedAt: hoursAgoIso(options.hoursAgo),
    htmlUrl: `https://github.com/example-org/alpha/actions/runs/${String(options.id)}`,
    jobs: [...(options.jobs ?? [])],
    jobsError: options.jobsError ?? null,
  };
}

function makeCompletedRun(id: number, name: string, hoursAgo: number): CiCompletedRun {
  return {
    id,
    workflowName: name,
    branch: `branch-${name}`,
    event: "push",
    startedAt: hoursAgoIso(hoursAgo),
    htmlUrl: `https://github.com/example-org/alpha/actions/runs/${String(id)}`,
    conclusion: "success",
  };
}

function makeProject(overrides: {
  readonly queued?: readonly CiActiveRun[];
  readonly inProgress?: readonly CiActiveRun[];
  readonly completed?: readonly CiCompletedRun[];
}): CiProject {
  return {
    projectId: "proj-alpha",
    projectName: "alpha",
    owner: "example-org",
    repo: "alpha",
    queued: [...(overrides.queued ?? [])],
    inProgress: [...(overrides.inProgress ?? [])],
    completed: [...(overrides.completed ?? [])],
    runners: { status: "available", items: [] },
    error: null,
  };
}

function makeMixedQueuedProject(): {
  readonly project: CiProject;
  readonly runStuck25h: CiActiveRun;
  readonly runRecent23h: CiActiveRun;
  readonly runStarted25h: CiActiveRun;
  readonly runDone: CiCompletedRun;
} {
  const runStuck25h = makeActiveRun({
    id: 1001,
    name: "run-stuck-25h",
    hoursAgo: 25,
    jobs: [],
    jobsError: null,
  });
  const runRecent23h = makeActiveRun({
    id: 1002,
    name: "run-recent-23h",
    hoursAgo: 23,
    jobs: [],
    jobsError: null,
  });
  const runStarted25h = makeActiveRun({
    id: 1003,
    name: "run-started-25h",
    hoursAgo: 25,
    jobs: [makeJob(1003, "in_progress")],
    jobsError: null,
  });
  const runDone = makeCompletedRun(1004, "run-done", 1);

  return {
    project: makeProject({
      queued: [runStuck25h, runRecent23h, runStarted25h],
      completed: [runDone],
    }),
    runStuck25h,
    runRecent23h,
    runStarted25h,
    runDone,
  };
}

function renderCard(locale: Locale, project: CiProject): HTMLElement {
  const { container } = render(
    <CiProjectCard
      locale={locale}
      project={project}
      referenceNowMs={REFERENCE_NOW_MS}
      isRefreshing={false}
      onRetry={() => undefined}
    />,
  );
  const card = container.querySelector<HTMLElement>(`[data-testid="ci-project-${project.projectId}"]`);
  if (card === null) throw new Error("missing CiProjectCard root section");
  return card;
}

function normalizeText(el: Element | null): string {
  return (el?.textContent ?? "").replace(/\s+/gu, " ").trim();
}

function groupSections(card: HTMLElement): HTMLElement[] {
  return Array.from(card.querySelectorAll<HTMLElement>("section"));
}

function headingOfGroup(section: HTMLElement): HTMLElement | null {
  const labelledBy = section.getAttribute("aria-labelledby");
  if (labelledBy !== null && labelledBy.trim() !== "") {
    const byId = document.getElementById(labelledBy.trim());
    if (byId !== null) return byId;
  }
  return section.querySelector<HTMLElement>('h4, h5, h6, [role="heading"]');
}

function readGroupHeading(section: HTMLElement): string {
  return normalizeText(headingOfGroup(section));
}

function findGroupByTitle(card: HTMLElement, title: string): HTMLElement | undefined {
  return groupSections(card).find((section) => {
    const text = readGroupHeading(section);
    return (
      text === title ||
      text.startsWith(`${title}·`) ||
      text.startsWith(`${title} ·`) ||
      text.startsWith(`${title} `)
    );
  });
}

function requireGroupByTitle(card: HTMLElement, title: string): HTMLElement {
  const group = findGroupByTitle(card, title);
  expect(group, `expected CI group "${title}" to be rendered`).toBeDefined();
  if (group === undefined) throw new Error(`missing CI group "${title}"`);
  return group;
}

function hasRunInGroup(section: HTMLElement, run: Pick<CiActiveRun, "htmlUrl">): boolean {
  return section.querySelector(`ul a[href="${run.htmlUrl}"]`) !== null;
}

function isStrictlyBefore(first: Node, second: Node): boolean {
  return (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

it("验收标准 1：排队 25 小时且无任务移入「卡住」组、位于「最近完成」下方、不算进「排队中」计数", () => {
  const { project, runStuck25h, runRecent23h, runStarted25h, runDone } = makeMixedQueuedProject();
  const card = renderCard("zh-CN", project);

  const queuedGroup = requireGroupByTitle(card, "排队中");
  expect(readGroupHeading(queuedGroup)).toMatch(/^排队中\s*·\s*2$/u);
  expect(hasRunInGroup(queuedGroup, runRecent23h)).toBe(true);
  expect(hasRunInGroup(queuedGroup, runStarted25h)).toBe(true);
  expect(hasRunInGroup(queuedGroup, runStuck25h)).toBe(false);

  const completedGroup = requireGroupByTitle(card, "最近完成");
  expect(hasRunInGroup(completedGroup, runDone)).toBe(true);

  const stuckGroup = requireGroupByTitle(card, "卡住");
  expect(hasRunInGroup(stuckGroup, runStuck25h)).toBe(true);
  expect(hasRunInGroup(stuckGroup, runRecent23h)).toBe(false);
  expect(hasRunInGroup(stuckGroup, runStarted25h)).toBe(false);

  expect(isStrictlyBefore(completedGroup, stuckGroup)).toBe(true);
});

it("验收标准 2（边界）：排队刚好 24 小时且无任务的运行仍在「排队中」，不出现「卡住」分组", () => {
  const runExact24h = makeActiveRun({
    id: 2001,
    name: "run-exact-24h",
    hoursAgo: 24,
    jobs: [],
    jobsError: null,
  });
  const card = renderCard("zh-CN", makeProject({ queued: [runExact24h] }));

  const queuedGroup = requireGroupByTitle(card, "排队中");
  expect(readGroupHeading(queuedGroup)).toMatch(/^排队中\s*·\s*1$/u);
  expect(hasRunInGroup(queuedGroup, runExact24h)).toBe(true);
  expect(findGroupByTitle(card, "卡住")).toBeUndefined();
});

it("验收标准 2（容错）：排队 25 小时但 jobsError 为 timeout 的运行仍在「排队中」，不误判为「卡住」", () => {
  const runTimeout25h = makeActiveRun({
    id: 2002,
    name: "run-timeout-25h",
    hoursAgo: 25,
    jobs: [],
    jobsError: "timeout",
  });
  const card = renderCard("zh-CN", makeProject({ queued: [runTimeout25h] }));

  const queuedGroup = requireGroupByTitle(card, "排队中");
  expect(readGroupHeading(queuedGroup)).toMatch(/^排队中\s*·\s*1$/u);
  expect(hasRunInGroup(queuedGroup, runTimeout25h)).toBe(true);
  expect(findGroupByTitle(card, "卡住")).toBeUndefined();
});

it("验收标准 2（仅卡住运行）：仅有 1 条「卡住」运行时不显示空态和空「排队中」分组，正常显示「卡住」分组", () => {
  const runOnlyStuck = makeActiveRun({
    id: 2003,
    name: "run-only-stuck",
    hoursAgo: 25,
    jobs: [],
    jobsError: null,
  });
  const card = renderCard("zh-CN", makeProject({ queued: [runOnlyStuck] }));

  expect(normalizeText(card)).not.toContain("暂无 CI 运行记录");
  expect(findGroupByTitle(card, "排队中")).toBeUndefined();

  const stuckGroup = requireGroupByTitle(card, "卡住");
  expect(hasRunInGroup(stuckGroup, runOnlyStuck)).toBe(true);
});

it("验收标准 2（无卡住运行）：没有卡住运行时不出现「卡住」分组标题", () => {
  const runRecent = makeActiveRun({
    id: 2004,
    name: "run-recent",
    hoursAgo: 2,
    jobs: [],
    jobsError: null,
  });
  const runDone = makeCompletedRun(2005, "run-done", 1);
  const card = renderCard("zh-CN", makeProject({ queued: [runRecent], completed: [runDone] }));

  expect(findGroupByTitle(card, "排队中")).toBeDefined();
  expect(findGroupByTitle(card, "卡住")).toBeUndefined();
  expect(normalizeText(card)).not.toContain("卡住");
});

it("验收标准 3（英文界面）：locale=en 下卡住组标题不含中文、位于 Recently completed 下方，且 Queued 计数排除卡住运行", () => {
  const { project, runStuck25h, runRecent23h, runStarted25h, runDone } = makeMixedQueuedProject();
  const card = renderCard("en", project);

  const queuedGroup = requireGroupByTitle(card, "Queued");
  expect(readGroupHeading(queuedGroup)).toMatch(/^Queued\s*·\s*2$/u);
  expect(hasRunInGroup(queuedGroup, runRecent23h)).toBe(true);
  expect(hasRunInGroup(queuedGroup, runStarted25h)).toBe(true);
  expect(hasRunInGroup(queuedGroup, runStuck25h)).toBe(false);

  const completedGroup = requireGroupByTitle(card, "Recently completed");
  expect(hasRunInGroup(completedGroup, runDone)).toBe(true);

  const stuckGroup = groupSections(card).find((section) => hasRunInGroup(section, runStuck25h));
  expect(stuckGroup, "expected a dedicated group containing the stuck run in en locale").toBeDefined();
  if (stuckGroup === undefined) throw new Error("missing stuck group in en locale");
  expect(stuckGroup).not.toBe(queuedGroup);
  expect(stuckGroup).not.toBe(completedGroup);

  const stuckHeading = readGroupHeading(stuckGroup);
  expect(stuckHeading).toMatch(/[A-Za-z]/u);
  expect(stuckHeading).not.toMatch(/[\u4e00-\u9fff]/u);
  expect(hasRunInGroup(stuckGroup, runRecent23h)).toBe(false);
  expect(hasRunInGroup(stuckGroup, runStarted25h)).toBe(false);

  expect(isStrictlyBefore(completedGroup, stuckGroup)).toBe(true);
});
