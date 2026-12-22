import type { ProjectGroup } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  buildIssueGroups,
  classifyIssueGroup,
  collectProjectWorkGroupsByIssue,
  extractIssueNumberFromGroupLabel,
  formatClosedSinceSearchDate,
  mergeUniqueIssues,
  parseGhIssueDetail,
  parseGhIssueList,
  parseGhOpenPrsByIssue,
  type ParsedGhIssue,
} from "./issues-github-parser.ts";

const TARGET = { owner: "acme", repo: "widgets", slug: "acme/widgets" };
const NOW_MS = Date.parse("2026-12-11T12:00:00Z");
const PROJECT_ID = "repo:0123456789abcdef0123456789abcdef";

function makeParsedIssue(
  number: number,
  overrides: Partial<ParsedGhIssue> = {},
): ParsedGhIssue {
  return {
    number,
    title: `Issue #${String(number)}`,
    url: `https://github.com/acme/widgets/issues/${String(number)}`,
    state: "OPEN",
    labels: [],
    updatedAt: "2026-12-10T10:00:00Z",
    closedAt: null,
    ...overrides,
  };
}

function makeSampleProject(): ProjectGroup {
  return {
    kind: "remote_repo",
    id: PROJECT_ID,
    machineCode: null,
    name: "widgets",
    agents: [
      {
        id: "m1:t6", terminalId: "m1:t6", machineCode: "m1", machineLabel: "local",
        projectId: PROJECT_ID, name: "claude-t6", parentTerminalId: null, roleLabel: null,
        groupLabel: "wk-6", provider: "claude_code", status: "idle", waitingKind: null,
        statusSince: "2026-12-11T00:00:00Z", activity: null, turnSeq: 0,
      },
      {
        id: "m1:t426", terminalId: "m1:t426", machineCode: "m1", machineLabel: "local",
        projectId: PROJECT_ID, name: "claude-t426", parentTerminalId: null, roleLabel: null,
        groupLabel: "x-426", provider: "claude_code", status: "waiting", waitingKind: "approval",
        statusSince: "2026-12-11T00:00:00Z", activity: null, turnSeq: 0,
      },
    ],
    terminals: [
      {
        id: "m1:t16", machineCode: "m1", machineLabel: "local", projectId: PROJECT_ID,
        name: "shell-t16", parentTerminalId: null, roleLabel: null, groupLabel: "wk-6",
        command: "zsh", title: "zsh", startedAt: "2026-12-11T00:00:00Z",
      },
      {
        id: "m1:t10", machineCode: "m1", machineLabel: "local", projectId: PROJECT_ID,
        name: "shell-t10", parentTerminalId: null, roleLabel: null, groupLabel: "sh-10",
        command: "zsh", title: "zsh", startedAt: "2026-12-11T00:00:00Z",
      },
    ],
  };
}

it("extracts issue numbers from orca wg-<issue>-<6hex> labels and trailing numeric suffixes", () => {
  expect(extractIssueNumberFromGroupLabel("x-426")).toBe(426);
  expect(extractIssueNumberFromGroupLabel("lead-orca-board-533")).toBe(533);
  expect(extractIssueNumberFromGroupLabel("wk-4")).toBe(4);
  expect(extractIssueNumberFromGroupLabel("wg-111-a1b2c3")).toBe(111);
  expect(extractIssueNumberFromGroupLabel("wg-115500-115500")).toBe(115500);
  expect(extractIssueNumberFromGroupLabel("426")).toBeNull();
  expect(extractIssueNumberFromGroupLabel("-426")).toBeNull();
  expect(extractIssueNumberFromGroupLabel("x-0")).toBeNull();
  expect(extractIssueNumberFromGroupLabel("x-0426")).toBeNull();
  expect(extractIssueNumberFromGroupLabel("x-426-extra")).toBeNull();
});

it("indexes open PRs by same-repo closingIssuesReferences and ignores foreign repos", () => {
  const raw = [
    {
      number: 105,
      url: "https://github.com/acme/widgets/pull/105",
      isDraft: true,
      closingIssuesReferences: [
        { number: 5, repository: { name: "Widgets", owner: { login: "ACME" } } },
        { number: 5, repository: { name: "other-repo", owner: { login: "acme" } } },
        { number: 9, repository: { name: "widgets", owner: { login: "other-org" } } },
      ],
    },
    {
      number: 104,
      url: "https://github.com/acme/widgets/pull/104",
      isDraft: false,
      closingIssuesReferences: [{ number: 5 }],
    },
  ];
  const parsed = parseGhOpenPrsByIssue(raw, TARGET);
  expect(parsed?.totalCount).toBe(2);
  expect(parsed?.prsByIssue.get(5)).toEqual([
    { number: 104, url: "https://github.com/acme/widgets/pull/104", isDraft: false },
    { number: 105, url: "https://github.com/acme/widgets/pull/105", isDraft: true },
  ]);
  expect(parsed?.prsByIssue.get(9)).toBeUndefined();
  expect(parseGhOpenPrsByIssue("not-an-array", TARGET)).toBeNull();
});

it("parses issue list and detail with ghost fallback for deleted authors", () => {
  const list = parseGhIssueList([
    {
      number: 1, title: "Open", url: "https://github.com/acme/widgets/issues/1",
      state: "OPEN", labels: [{ name: "bug" }], updatedAt: "2026-12-10T00:00:00Z", closedAt: "",
    },
  ]);
  expect(list?.[0]?.closedAt).toBeNull();
  expect(list?.[0]?.labels).toEqual(["bug"]);

  const detail = parseGhIssueDetail({
    number: 4, title: "Detail", url: "https://github.com/acme/widgets/issues/4",
    state: "OPEN", labels: [{ name: "perf" }], updatedAt: "2026-12-10T00:00:00Z", closedAt: null,
    body: "Markdown body",
    comments: [
      { author: null, createdAt: "2026-12-10T01:00:00Z", body: "Deleted author" },
      { author: { login: "alice" }, createdAt: "2026-12-10T02:00:00Z", body: "Hi" },
    ],
  });
  expect(detail?.body).toBe("Markdown body");
  expect(detail?.comments).toEqual([
    { author: "ghost", createdAt: "2026-12-10T01:00:00Z", body: "Deleted author" },
    { author: "alice", createdAt: "2026-12-10T02:00:00Z", body: "Hi" },
  ]);
});

it("collects agents and plain terminals by groupLabel suffix within one project", () => {
  const grouped = collectProjectWorkGroupsByIssue(makeSampleProject());
  expect(grouped.get(6)).toEqual([{ name: "wk-6", agents: [{ id: "m1:t6", status: "idle" }] }]);
  expect(grouped.get(10)).toEqual([{ name: "sh-10", agents: [] }]);
  expect(grouped.get(426)).toEqual([{ name: "x-426", agents: [{ id: "m1:t426", status: "waiting" }] }]);
  expect(grouped.get(26)).toBeUndefined();
});

it("applies grouping rules 1..5 in priority order and drops issues closed over 7 days ago", () => {
  const waitingGroup = [{ name: "wk-4", agents: [{ id: "m1:t4", status: "waiting" as const }] }];
  const idleGroup = [{ name: "wk-5", agents: [{ id: "m1:t5", status: "idle" as const }] }];
  const pr = [{ number: 104, url: "https://github.com/acme/widgets/pull/104", isDraft: false }];

  expect(classifyIssueGroup({
    issue: makeParsedIssue(1, { state: "CLOSED", closedAt: "2026-12-09T00:00:00Z" }),
    pullRequests: pr, workGroups: waitingGroup, nowMs: NOW_MS,
  })).toBe("recently_closed");
  expect(classifyIssueGroup({
    issue: makeParsedIssue(2, { state: "CLOSED", closedAt: "2026-12-04T11:59:59Z" }),
    pullRequests: [], workGroups: [], nowMs: NOW_MS,
  })).toBeNull();
  expect(classifyIssueGroup({
    issue: makeParsedIssue(4), pullRequests: pr, workGroups: waitingGroup, nowMs: NOW_MS,
  })).toBe("waiting_on_owner");
  expect(classifyIssueGroup({
    issue: makeParsedIssue(5), pullRequests: pr, workGroups: idleGroup, nowMs: NOW_MS,
  })).toBe("pr_open");
  expect(classifyIssueGroup({
    issue: makeParsedIssue(6), pullRequests: [], workGroups: idleGroup, nowMs: NOW_MS,
  })).toBe("in_progress");
  expect(classifyIssueGroup({
    issue: makeParsedIssue(7), pullRequests: [], workGroups: [], nowMs: NOW_MS,
  })).toBe("not_started");
});

it("deduplicates overlapping open/closed issues and emits fixed 5-group order", () => {
  const merged = mergeUniqueIssues(
    [makeParsedIssue(1, { updatedAt: "2026-12-10T00:00:00Z" })],
    [makeParsedIssue(1, { state: "CLOSED", updatedAt: "2026-12-11T00:00:00Z", closedAt: "2026-12-11T00:00:00Z" })],
  );
  expect(merged).toHaveLength(1);
  expect(merged[0]?.state).toBe("CLOSED");

  const groups = buildIssueGroups({
    issues: merged, prsByIssue: new Map(), workGroupsByIssue: new Map(), nowMs: NOW_MS,
  });
  expect(groups.map((g) => g.key)).toEqual([
    "waiting_on_owner", "in_progress", "pr_open", "not_started", "recently_closed",
  ]);
  expect(groups[4]?.issues.map((i) => i.number)).toEqual([1]);
  expect(formatClosedSinceSearchDate(NOW_MS)).toBe("2026-12-03");
});
