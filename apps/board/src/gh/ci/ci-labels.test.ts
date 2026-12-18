import {
  GITHUB_UNAVAILABLE_REASONS,
  type CiActiveRun,
  type CiJob,
  type CiProject,
} from "@orca-board/contract";
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import { expect, it } from "vitest";
import {
  CI_STUCK_QUEUED_THRESHOLD_MS,
  aggregateCiRunners,
  computeCiHeaderCounts,
  formatCiConclusionLabel,
  formatCiHeaderSummary,
  formatCiStartedAgo,
  formatCiTextValue,
  formatGithubErrorLabel,
  formatJobRunnerLabel,
  formatRunnerKindLabel,
  formatWorkflowName,
  partitionQueuedCiRuns,
} from "./ci-labels.ts";

const NOW_MS = Date.parse("2026-12-07T10:10:00.000Z");

function sampleProject(
  projectId: CiProject["projectId"],
  runners: CiProject["runners"],
  error: CiProject["error"] = null,
): CiProject {
  return {
    projectId,
    projectName: projectId,
    owner: "example-org",
    repo: projectId,
    queued: [],
    inProgress: [],
    completed: [],
    runners,
    error,
  };
}

function queuedRunStub(
  id: number,
  startedAt: string,
  jobStatuses: readonly string[] = [],
  jobsError: CiActiveRun["jobsError"] = null,
): CiActiveRun {
  const jobs: CiJob[] = jobStatuses.map((status, idx) => ({
    id: id * 100 + idx,
    name: `task-${String(idx)}`,
    status,
    runnerKind: "unassigned",
    runnerName: null,
    htmlUrl: `/runs/${String(id)}/job/${String(idx)}`,
  }));
  return {
    id,
    workflowName: `wf-${String(id)}`,
    branch: "main",
    event: "push",
    startedAt,
    htmlUrl: `/runs/${String(id)}`,
    jobs,
    jobsError,
  };
}

it("formats dynamic CI values and workflow names with fallback when empty", () => {
  expect(formatCiTextValue("en", "alpha-remote")).toBe("alpha-remote");
  expect(formatWorkflowName("en", "CI")).toBe("CI");
  expect(formatWorkflowName("en", "  Build  ")).toBe("Build");
  expect(formatWorkflowName("en", null)).toBe(enMessages["board.ci_workflow_unnamed"]);
  expect(formatWorkflowName("zh-CN", null)).toBe(zhCnMessages["board.ci_workflow_unnamed"]);
  expect(formatWorkflowName("en", "")).toBe(enMessages["board.ci_workflow_unnamed"]);
  expect(formatWorkflowName("zh-CN", "   ")).toBe(zhCnMessages["board.ci_workflow_unnamed"]);
});

it("formats run start elapsed time in zh-CN and en", () => {
  expect(formatCiStartedAgo("en", "2026-12-07T10:03:00.000Z", NOW_MS)).toBe("7m ago");
  expect(formatCiStartedAgo("zh-CN", "2026-12-07T10:03:00.000Z", NOW_MS)).toBe("7 分钟前");
  expect(formatCiStartedAgo("en", "2026-12-07T10:09:30.000Z", NOW_MS)).toBe(
    enMessages["board.ci_started_just_now"],
  );
  expect(formatCiStartedAgo("zh-CN", "not-a-timestamp", NOW_MS)).toBe(
    zhCnMessages["board.ci_started_just_now"],
  );
});

it("formats all completed conclusions in both locales", () => {
  expect(formatCiConclusionLabel("en", "success")).toBe(enMessages["board.ci_conclusion_success"]);
  expect(formatCiConclusionLabel("en", "failure")).toBe(enMessages["board.ci_conclusion_failure"]);
  expect(formatCiConclusionLabel("en", "cancelled")).toBe(enMessages["board.ci_conclusion_cancelled"]);
  expect(formatCiConclusionLabel("en", "other")).toBe(enMessages["board.ci_conclusion_other"]);
  expect(formatCiConclusionLabel("zh-CN", "success")).toBe(zhCnMessages["board.ci_conclusion_success"]);
  expect(formatCiConclusionLabel("zh-CN", "failure")).toBe(zhCnMessages["board.ci_conclusion_failure"]);
  expect(formatCiConclusionLabel("zh-CN", "cancelled")).toBe(zhCnMessages["board.ci_conclusion_cancelled"]);
  expect(formatCiConclusionLabel("zh-CN", "other")).toBe(zhCnMessages["board.ci_conclusion_other"]);
});

it("formats all runner kinds with and without runner names in both locales", () => {
  expect(formatRunnerKindLabel("en", "self_hosted")).toBe(enMessages["board.ci_runner_kind_self_hosted"]);
  expect(formatRunnerKindLabel("en", "github_hosted")).toBe(enMessages["board.ci_runner_kind_github_hosted"]);
  expect(formatRunnerKindLabel("en", "unassigned")).toBe(enMessages["board.ci_runner_kind_unassigned"]);
  expect(formatRunnerKindLabel("en", "unknown")).toBe(enMessages["board.ci_runner_kind_unknown"]);
  expect(formatRunnerKindLabel("zh-CN", "unknown")).toBe(zhCnMessages["board.ci_runner_kind_unknown"]);

  expect(formatJobRunnerLabel("zh-CN", "self_hosted", "runner-01")).toBe("自托管 · runner-01");
  expect(formatJobRunnerLabel("en", "self_hosted", "runner-01")).toBe("Self-hosted · runner-01");
  expect(formatJobRunnerLabel("zh-CN", "github_hosted", "ubuntu-latest")).toBe("GitHub 托管 · ubuntu-latest");
  expect(formatJobRunnerLabel("en", "unassigned", null)).toBe(enMessages["board.ci_runner_kind_unassigned"]);
  expect(formatJobRunnerLabel("zh-CN", "unknown", "   ")).toBe(zhCnMessages["board.ci_runner_kind_unknown"]);
});

it("formats all shared GitHub error reasons from errors.github.*", () => {
  for (const reason of GITHUB_UNAVAILABLE_REASONS) {
    expect(formatGithubErrorLabel("en", reason).length).toBeGreaterThan(0);
    expect(formatGithubErrorLabel("zh-CN", reason).length).toBeGreaterThan(0);
  }
});

it("deduplicates runners by name across projects and formats singular/plural CI header summaries", () => {
  const projects: readonly CiProject[] = [
    sampleProject("project-alpha", {
      status: "available",
      items: [
        { name: "shared-org-runner", online: true, busy: false, labels: ["self-hosted"] },
        { name: "alpha-runner", online: false, busy: false, labels: ["self-hosted"] },
      ],
    }),
    sampleProject("project-beta", {
      status: "available",
      items: [
        { name: "shared-org-runner", online: true, busy: true, labels: ["self-hosted"] },
      ],
    }),
    sampleProject("project-gamma", {
      status: "unavailable",
      reason: "no_access",
    }),
  ];

  const aggregated = aggregateCiRunners(projects);
  expect(aggregated.items).toEqual([
    { name: "shared-org-runner", online: true, busy: true, labels: ["self-hosted"] },
    { name: "alpha-runner", online: false, busy: false, labels: ["self-hosted"] },
  ]);
  expect(aggregated.unavailableReasons).toEqual(["no_access"]);

  const counts = computeCiHeaderCounts(projects);
  expect(counts).toEqual({ projectCount: 3, runnerCount: 2 });
  expect(formatCiHeaderSummary("zh-CN", counts)).toBe("3 个项目 · 2 台自托管机器");
  expect(formatCiHeaderSummary("en", counts)).toBe("3 projects · 2 self-hosted runners");
  expect(formatCiHeaderSummary("en", { projectCount: 1, runnerCount: 1 })).toBe(
    "1 project · 1 self-hosted runner",
  );
  expect(formatCiHeaderSummary("en", { projectCount: 2, runnerCount: 0 })).toBe(
    "2 projects · 0 self-hosted runners",
  );
});

it("partitions queued runs strictly over 24h without started jobs into stuck while preserving order", () => {
  const hourMs = 60 * 60 * 1000;
  const isoBefore = (deltaMs: number): string => new Date(NOW_MS - deltaMs).toISOString();

  const stuckNoJobs25h = queuedRunStub(1, isoBefore(25 * hourMs), []);
  const exact24h = queuedRunStub(2, isoBefore(CI_STUCK_QUEUED_THRESHOLD_MS), []);
  const recent23h = queuedRunStub(3, isoBefore(23 * hourMs), []);
  const badStartedAt = queuedRunStub(4, "invalid-date", []);
  const jobsError25h = queuedRunStub(5, isoBefore(25 * hourMs), [], "timeout");
  const inProgressJob25h = queuedRunStub(6, isoBefore(25 * hourMs), ["queued", "in_progress"]);
  const completedJob25h = queuedRunStub(7, isoBefore(25 * hourMs), ["completed"]);
  const stuckUnstartedJobs25h = queuedRunStub(8, isoBefore(25 * hourMs), [
    "queued",
    " Waiting ",
    "PENDING",
    "requested",
  ]);

  const result = partitionQueuedCiRuns(
    [
      stuckNoJobs25h,
      exact24h,
      recent23h,
      badStartedAt,
      jobsError25h,
      inProgressJob25h,
      completedJob25h,
      stuckUnstartedJobs25h,
    ],
    NOW_MS,
  );

  expect(result.stuck.map((r) => r.id)).toEqual([1, 8]);
  expect(result.queued.map((r) => r.id)).toEqual([2, 3, 4, 5, 6, 7]);
});

it("keeps queued runs out of stuck when referenceNowMs is NaN or infinite", () => {
  const staleStartedAt = new Date(NOW_MS - 48 * 60 * 60 * 1000).toISOString();
  const runs = [
    queuedRunStub(1, staleStartedAt, []),
    queuedRunStub(2, staleStartedAt, ["queued", "waiting"]),
  ];

  for (const invalidNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const result = partitionQueuedCiRuns(runs, invalidNow);
    expect(result.stuck).toEqual([]);
    expect(result.queued.map((r) => r.id)).toEqual([1, 2]);
  }
});
