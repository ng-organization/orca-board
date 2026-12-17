import { GITHUB_UNAVAILABLE_REASONS } from "@orca-board/contract";
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import { expect, it } from "vitest";
import {
  formatCiConclusionLabel,
  formatCiStartedAgo,
  formatCiTextValue,
  formatGithubErrorLabel,
  formatRunnerKindLabel,
  formatWorkflowName,
} from "./ci-labels.ts";

const NOW_MS = Date.parse("2026-12-07T10:10:00.000Z");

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

it("formats all runner kinds including unknown in both locales", () => {
  expect(formatRunnerKindLabel("en", "self_hosted")).toBe(enMessages["board.ci_runner_kind_self_hosted"]);
  expect(formatRunnerKindLabel("en", "github_hosted")).toBe(enMessages["board.ci_runner_kind_github_hosted"]);
  expect(formatRunnerKindLabel("en", "unassigned")).toBe(enMessages["board.ci_runner_kind_unassigned"]);
  expect(formatRunnerKindLabel("en", "unknown")).toBe(enMessages["board.ci_runner_kind_unknown"]);
  expect(formatRunnerKindLabel("zh-CN", "unknown")).toBe(zhCnMessages["board.ci_runner_kind_unknown"]);
});

it("formats all shared GitHub error reasons from errors.github.*", () => {
  for (const reason of GITHUB_UNAVAILABLE_REASONS) {
    expect(formatGithubErrorLabel("en", reason).length).toBeGreaterThan(0);
    expect(formatGithubErrorLabel("zh-CN", reason).length).toBeGreaterThan(0);
  }
});
