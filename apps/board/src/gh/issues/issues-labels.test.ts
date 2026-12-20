import { AgentIdSchema, AgentSummarySchema, ISSUE_GROUP_KEYS } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  buildIssueSummaryMetaParts,
  formatIssueCommentsHeading,
  formatIssueGroupCount,
  formatIssueGroupLabel,
  formatIssueNumber,
  formatIssuePrNumber,
  formatIssueTimestamp,
  formatIssuesFailureMessage,
  formatWorkGroupAgentStatus,
} from "./issues-labels.ts";

it("maps all five issue group keys to distinct labels in zh-CN and en", () => {
  const zhLabels = ISSUE_GROUP_KEYS.map((key) => formatIssueGroupLabel("zh-CN", key));
  const enLabels = ISSUE_GROUP_KEYS.map((key) => formatIssueGroupLabel("en", key));

  expect(zhLabels).toEqual([
    "等你定",
    "在做",
    "已开 PR",
    "没开始",
    "最近 7 天关掉",
  ]);
  expect(enLabels).toEqual([
    "Waiting on you",
    "In progress",
    "PR open",
    "Not started",
    "Closed in last 7 days",
  ]);
  expect(new Set(zhLabels).size).toBe(5);
  expect(new Set(enLabels).size).toBe(5);
});

it("formats group counts, issue numbers, PR numbers, comments headings, and summary meta across locales", () => {
  expect(formatIssueGroupCount("zh-CN", 0)).toBe("0");
  expect(formatIssueGroupCount("en", 12)).toBe("12");
  expect(formatIssueNumber("zh-CN", 534)).toBe("#534");
  expect(formatIssueNumber("en", 101)).toBe("#101");
  expect(formatIssuePrNumber("zh-CN", 301)).toBe("PR #301");
  expect(formatIssuePrNumber("en", 302)).toBe("PR #302");
  expect(formatIssueCommentsHeading("zh-CN", 2)).toBe("留言 · 2");
  expect(formatIssueCommentsHeading("en", 2)).toBe("Comments · 2");

  expect(buildIssueSummaryMetaParts("zh-CN", { workGroups: [], pullRequests: [] })).toEqual([]);
  const memberId = AgentIdSchema.parse("m1:t1");
  expect(
    buildIssueSummaryMetaParts("zh-CN", {
      workGroups: [{ name: "alpha-101", agents: [{ id: memberId, status: "working" }] }],
      pullRequests: [
        { number: 501, url: "https://github.com/acme/alpha/pull/501", isDraft: false },
        { number: 502, url: "https://github.com/acme/alpha/pull/502", isDraft: true },
      ],
    }),
  ).toEqual(["alpha-101", "关联 2 个 PR"]);
  expect(
    buildIssueSummaryMetaParts("en", {
      workGroups: [],
      pullRequests: [{ number: 501, url: "https://github.com/acme/alpha/pull/501", isDraft: false }],
    }),
  ).toEqual(["1 linked PR"]);
});

it("formats comment timestamps, fetch errors, and work-group AI statuses cleanly", () => {
  const ts1 = formatIssueTimestamp("en", "2026-12-05T18:55:00.000Z");
  const ts2 = formatIssueTimestamp("en", "2026-12-07T09:47:00.000Z");
  expect(ts1).not.toBe(ts2);
  expect(formatIssueTimestamp("en", "not-a-timestamp")).toBe("not-a-timestamp");
  expect(formatIssuesFailureMessage("en", { kind: "github", reason: "timeout" }, { suppressTailscaleHint: false })).toContain("timed out");

  const waitingAgent = AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:aaaaaaaaaaaaaaaa",
    name: "alpha-lead",
    parentTerminalId: null,
    roleLabel: "lead",
    groupLabel: "grp-111",
    provider: "claude_code",
    status: "waiting",
    waitingKind: "approval",
    statusSince: "2026-12-07T10:05:00.000Z",
    activity: "Waiting",
    turnSeq: 1,
  });

  expect(formatWorkGroupAgentStatus("en", "waiting", waitingAgent)).toBe("Waiting · Approval");
  expect(formatWorkGroupAgentStatus("zh-CN", "waiting", null)).toBe("等你");
  expect(formatWorkGroupAgentStatus("en", "working", null)).toBe("Processing");
  expect(formatWorkGroupAgentStatus("zh-CN", "idle", null)).toBe("完成");
});
