import { GITHUB_UNAVAILABLE_REASONS, type CiProject } from "@orca-board/contract";
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import { expect, it } from "vitest";
import {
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
