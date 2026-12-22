import { ISSUES_LIST_MAX_ITEMS, type ListAgentsOutput, type ProjectId } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { GithubReadResult } from "../adapters/github-cli-rules.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { createIssuesService } from "./issues-service.ts";

const REPO_PROJECT_ID: ProjectId = "repo:0123456789abcdef0123456789abcdef";
const LOCAL_PROJECT_ID: ProjectId = "local:m1:0123456789abcdef0123456789abcdef";
const NOW = new Date("2026-12-11T12:00:00Z");

function makeSnapshot(): ListAgentsOutput {
  return {
    serverTime: NOW.toISOString(), latestSeq: 1,
    projects: [{
      kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: "widgets",
      agents: [{
        id: "m1:t4", terminalId: "m1:t4", machineCode: "m1", machineLabel: "local",
        projectId: REPO_PROJECT_ID, name: "claude-t4", parentTerminalId: null, roleLabel: null,
        groupLabel: "wk-4", provider: "claude_code", status: "waiting", waitingKind: "approval",
        statusSince: NOW.toISOString(), activity: null, turnSeq: 0,
      }],
    }],
  };
}

function makeRawOpenIssues(count: number) {
  return [...Array(count).keys()].map((idx) => ({
    number: idx + 1, title: `Open issue ${String(idx + 1)}`,
    url: `https://github.com/acme/widgets/issues/${String(idx + 1)}`,
    state: "OPEN", labels: [], updatedAt: "2026-12-11T10:00:00Z", closedAt: null,
  }));
}

function makeRawOpenPrs(count: number) {
  return [...Array(count).keys()].map((idx) => ({
    number: 5_000 + idx, url: `https://github.com/acme/widgets/pull/${String(5_000 + idx)}`,
    isDraft: false, closingIssuesReferences: [],
  }));
}

function makeRawIssueDetail(issueNumber: number) {
  return {
    number: issueNumber, title: `Issue ${String(issueNumber)}`,
    url: `https://github.com/acme/widgets/issues/${String(issueNumber)}`,
    state: "OPEN", labels: [], updatedAt: NOW.toISOString(), closedAt: null, body: "Body", comments: [],
  };
}

function createIssueDetailTestService(params: {
  readonly snapshot: ListAgentsOutput;
  readonly getDoc: NonNullable<HerdrClientPort["getDoc"]>;
  readonly logger?: Pick<ServerLogger, "warn">;
}) {
  return createIssuesService({
    boardService: { listAgents: () => params.snapshot },
    projectResolver: { lookupRemoteRepo: () => Promise.resolve("github.com/acme/widgets") },
    githubCli: {
      readJson: (...ghCall) =>
        ghCall[1][0] === "issue" ? Promise.resolve({ ok: true, data: makeRawIssueDetail(42) }) : Promise.resolve({ ok: true, data: [] }),
    },
    herdrClient: { getDoc: params.getDoc },
    ...(params.logger !== undefined ? { logger: params.logger } : {}),
    now: () => NOW,
  });
}

it("returns not_on_github without calling gh for local, other, or non-github remotes", async () => {
  const readJson = vi.fn<(remote: string, args: readonly string[]) => Promise<GithubReadResult>>();
  const service = createIssuesService({
    boardService: { listAgents: () => makeSnapshot() },
    projectResolver: { lookupRemoteRepo: (id) => Promise.resolve(id === REPO_PROJECT_ID ? "gitlab.com/acme/widgets" : null) },
    githubCli: { readJson }, now: () => NOW,
  });
  expect(await service.listIssues({ projectId: LOCAL_PROJECT_ID })).toEqual({ ok: false, code: "GITHUB_UNAVAILABLE", reason: "not_on_github" });
  expect(await service.getIssue({ projectId: "other", number: 1 })).toEqual({ ok: false, code: "GITHUB_UNAVAILABLE", reason: "not_on_github" });
  expect(await service.listIssues({ projectId: REPO_PROJECT_ID })).toEqual({ ok: false, code: "GITHUB_UNAVAILABLE", reason: "not_on_github" });
  expect(readJson).not.toHaveBeenCalled();
});

it("makes 3 fixed gh calls with limit 1000 and returns all 130 open issues with truncated=false", async () => {
  const calls: { readonly remote: string; readonly args: readonly string[] }[] = [];
  const service = createIssuesService({
    boardService: { listAgents: () => makeSnapshot() },
    projectResolver: { lookupRemoteRepo: () => Promise.resolve("github.com/acme/widgets") },
    githubCli: {
      readJson: (remote, args) => {
        calls.push({ remote, args });
        return Promise.resolve({ ok: true, data: args[0] === "issue" && args.includes("open") ? makeRawOpenIssues(130) : [] });
      },
    },
    now: () => NOW,
  });
  const res = await service.listIssues({ projectId: REPO_PROJECT_ID });
  expect(calls).toHaveLength(3);
  expect(calls.every((c) => c.args.includes(String(ISSUES_LIST_MAX_ITEMS)))).toBe(true);
  expect(res.ok).toBe(true);
  expect(res.ok ? res.output.groups.flatMap((g) => g.issues) : []).toHaveLength(130);
  expect(res.ok ? res.output.truncated : null).toBe(false);
});

it("sets truncated=true when open issues or open PRs reach the 1000-item cap", async () => {
  const openFullService = createIssuesService({
    boardService: { listAgents: () => makeSnapshot() },
    projectResolver: { lookupRemoteRepo: () => Promise.resolve("github.com/acme/widgets") },
    githubCli: {
      readJson: (...ghCall) =>
        Promise.resolve({ ok: true, data: ghCall[1][0] === "issue" && ghCall[1].includes("open") ? makeRawOpenIssues(ISSUES_LIST_MAX_ITEMS) : [] }),
    },
    now: () => NOW,
  });
  const openFullRes = await openFullService.listIssues({ projectId: REPO_PROJECT_ID });
  expect(openFullRes.ok ? openFullRes.output.truncated : false).toBe(true);

  const prFullService = createIssuesService({
    boardService: { listAgents: () => makeSnapshot() },
    projectResolver: { lookupRemoteRepo: () => Promise.resolve("github.com/acme/widgets") },
    githubCli: {
      readJson: (remote, args) =>
        remote !== "github.com/acme/widgets"
          ? Promise.resolve({ ok: false, reason: "not_on_github" })
          : Promise.resolve({ ok: true, data: args[0] === "pr" ? makeRawOpenPrs(ISSUES_LIST_MAX_ITEMS) : [] }),
    },
    now: () => NOW,
  });
  const prFullRes = await prFullService.listIssues({ projectId: REPO_PROJECT_ID });
  expect(prFullRes.ok ? prFullRes.output.truncated : false).toBe(true);
});

it("maps gh notFound to ISSUE_NOT_FOUND and propagates gh failure reasons", async () => {
  const service = createIssuesService({
    boardService: { listAgents: () => makeSnapshot() },
    projectResolver: { lookupRemoteRepo: () => Promise.resolve("github.com/acme/widgets") },
    githubCli: {
      readJson: (remote, args) => {
        if (remote !== "github.com/acme/widgets") return Promise.resolve({ ok: false, reason: "not_on_github" });
        if (args[0] === "issue" && args[1] === "view" && args[2] === "9999") return Promise.resolve({ ok: false, reason: "failed", notFound: true });
        if (args[0] === "issue" && args[1] === "view" && args[2] === "500") return Promise.resolve({ ok: false, reason: "timeout" });
        return Promise.resolve({ ok: true, data: [] });
      },
    },
    now: () => NOW,
  });
  expect(await service.getIssue({ projectId: REPO_PROJECT_ID, number: 9999 })).toEqual({ ok: false, code: "ISSUE_NOT_FOUND", projectId: REPO_PROJECT_ID, number: 9999 });
  expect(await service.getIssue({ projectId: REPO_PROJECT_ID, number: 500 })).toEqual({ ok: false, code: "GITHUB_UNAVAILABLE", reason: "timeout" });
});

function makeRosterEnrichmentFixture() {
  const groupId = "wg-42-a1b2c3";
  const selection = {
    strategy: "quota_and_load" as const, quotaDataStatus: "ok" as const,
    selectedAlias: "worker-alpha", borrowedExpiring: true, totalCandidates: 4,
    skippedByReason: { quota_exhausted: 2, future_custom_reason: 1 },
    skippedSample: [{ accountAlias: "worker-beta", reason: "quota_exhausted" }, { accountAlias: "worker-zeta", reason: "future_custom_reason" }],
  };
  const roster = {
    groupId, projectId: REPO_PROJECT_ID, issueNumber: 42, issueQueue: [], completedIssues: [],
    leadTerminalId: "m1:t1", configVersion: "a".repeat(64), createdAt: NOW.toISOString(),
    members: [
      { terminalId: "m1:t5", address: "t5", role: "worker", deliveredReportSeq: 0, agentId: "m1:t5", accountSelection: selection, stagedDir: "/srv/secret/staged" },
      { terminalId: "m1:t6", address: "t6", role: "verifier", deliveredReportSeq: 0, agentId: "m1:t6" },
    ],
    worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
    recentSelectionFailures: [
      { role: "reviewer", at: NOW.toISOString(), code: "NO_ACCOUNT_AVAILABLE", message: "No usable account for role \"reviewer\"." },
      { role: "worker", at: NOW.toISOString(), code: "DEVICE_UNAVAILABLE", message: "Failed at /srv/secret/worktree for ops@example.com" },
    ],
  };
  const baseAgent = makeSnapshot().projects[0]?.agents[0];
  if (baseAgent === undefined) throw new Error("missing base agent fixture");
  const snapshot: ListAgentsOutput = {
    serverTime: NOW.toISOString(), latestSeq: 1,
    projects: [{
      kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: "widgets",
      agents: [
        { ...baseAgent, id: "m1:t5", terminalId: "m1:t5", groupLabel: groupId, status: "working", waitingKind: null },
        { ...baseAgent, id: "m1:t6", terminalId: "m1:t6", groupLabel: groupId, status: "idle", waitingKind: null },
        { ...baseAgent, id: "m1:t7", terminalId: "m1:t7", groupLabel: "hand-42", status: "idle", waitingKind: null },
        { ...baseAgent, id: "m1:t8", terminalId: "m1:t8", groupLabel: "wg-42-b1c2d3", status: "idle", waitingKind: null },
      ],
    }],
  };
  return { groupId, selection, roster, snapshot };
}

it("enriches getIssue workGroups with roster accountSelection and sanitized recentSelectionFailures while degrading cleanly without rosters", async () => {
  const { groupId, selection, roster, snapshot } = makeRosterEnrichmentFixture();
  const docs = new Map<string, unknown>([[`owg-${groupId}`, roster]]);
  const warn = vi.fn();
  const service = createIssueDetailTestService({
    snapshot, logger: { warn },
    getDoc: ({ name }) => Promise.resolve({ name, value: docs.get(name) ?? null, version: docs.has(name) ? 1 : 0 }),
  });
  const res = await service.getIssue({ projectId: REPO_PROJECT_ID, number: 42 });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  const groups = new Map(res.output.workGroups.map((g) => [g.name, g]));
  expect(groups.get(groupId)?.agents).toEqual([{ id: "m1:t5", status: "working", accountSelection: selection }, { id: "m1:t6", status: "idle" }]);
  expect(groups.get(groupId)?.recentSelectionFailures).toEqual([
    { role: "reviewer", at: NOW.toISOString(), code: "NO_ACCOUNT_AVAILABLE", message: "No usable account for role \"reviewer\"." },
    { role: "worker", at: NOW.toISOString(), code: "DEVICE_UNAVAILABLE", message: "Account selection failed (DEVICE_UNAVAILABLE)." },
  ]);
  expect(groups.get("hand-42")).toEqual({ name: "hand-42", agents: [{ id: "m1:t7", status: "idle" }] });
  expect(groups.get("wg-42-b1c2d3")).toEqual({ name: "wg-42-b1c2d3", agents: [{ id: "m1:t8", status: "idle" }] });
  expect(warn).not.toHaveBeenCalled();
  expect(JSON.stringify(res.output)).not.toContain("/srv/secret");
  expect(JSON.stringify(res.output)).not.toContain("ops@example.com");
});

function makeLeakySelectionReasonsFixture() {
  const { groupId, roster, snapshot } = makeRosterEnrichmentFixture();
  const homeUsersPath = ["/Users", "owner-box", "secret-token"].join("/");
  const memberSelection = {
    strategy: "quota_and_load" as const, quotaDataStatus: "ok" as const, selectedAlias: "worker-alpha", borrowedExpiring: false, totalCandidates: 7,
    skippedByReason: { quota_exhausted: 1, future_custom_reason: 2, "skip:ops@example.com": 2, "~/secret/dir": 1, [`err:${homeUsersPath}`]: 3, "C:\\Users\\owner\\secret": 1 },
    skippedSample: [
      { accountAlias: "worker-beta", reason: "skip:ops@example.com", allReasons: ["skip:ops@example.com", "~/secret/dir", "future_custom_reason"] },
      { accountAlias: "worker-gamma", reason: "~/secret/dir" },
      { accountAlias: "worker-delta", reason: homeUsersPath, allReasons: [`err:${homeUsersPath}`, "C:\\Users\\owner\\secret"] },
      { accountAlias: "worker-zeta", reason: "future_custom_reason", allReasons: ["future_custom_reason"] },
    ],
  };
  const failureSelection = {
    strategy: "quota_and_load" as const, quotaDataStatus: "ok" as const, selectedAlias: null, borrowedExpiring: false, totalCandidates: 3,
    skippedByReason: { "reviewer@example.com": 1, "err:~/secret/dir": 2, future_custom_reason: 1 },
    skippedSample: [{ accountAlias: "reviewer-alpha", reason: "err:~/secret/dir", allReasons: ["reviewer@example.com", homeUsersPath, "future_custom_reason"] }],
  };
  return {
    groupId, homeUsersPath, snapshot,
    leakyRoster: {
      ...roster, members: [{ ...roster.members[0], accountSelection: memberSelection }],
      recentSelectionFailures: [{ role: "reviewer", at: NOW.toISOString(), code: "NO_ACCOUNT_AVAILABLE", message: "Failed reading ~/secret/dir", accountSelection: failureSelection }],
    },
  };
}

it("folds custom reason codes containing emails, ~/ paths, or host paths into redacted_reason while keeping valid unknown codes", async () => {
  const { groupId, homeUsersPath, snapshot, leakyRoster } = makeLeakySelectionReasonsFixture();
  const service = createIssueDetailTestService({
    snapshot, getDoc: ({ name }) => Promise.resolve({ name, value: name === `owg-${groupId}` ? leakyRoster : null, version: 1 }),
  });
  const res = await service.getIssue({ projectId: REPO_PROJECT_ID, number: 42 });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  const group = res.output.workGroups.find((g) => g.name === groupId);
  const agentSelection = group?.agents.find((a) => a.id === "m1:t5")?.accountSelection;
  expect(agentSelection?.skippedByReason).toEqual({ quota_exhausted: 1, future_custom_reason: 2, redacted_reason: 7 });
  expect(agentSelection?.skippedSample).toEqual([
    { accountAlias: "worker-beta", reason: "redacted_reason", allReasons: ["redacted_reason", "redacted_reason", "future_custom_reason"] },
    { accountAlias: "worker-gamma", reason: "redacted_reason" },
    { accountAlias: "worker-delta", reason: "redacted_reason", allReasons: ["redacted_reason", "redacted_reason"] },
    { accountAlias: "worker-zeta", reason: "future_custom_reason", allReasons: ["future_custom_reason"] },
  ]);
  const failure = group?.recentSelectionFailures?.[0];
  expect(failure?.message).toBe("Account selection failed (NO_ACCOUNT_AVAILABLE).");
  expect(failure?.accountSelection?.skippedByReason).toEqual({ redacted_reason: 3, future_custom_reason: 1 });
  expect(failure?.accountSelection?.skippedSample).toEqual([
    { accountAlias: "reviewer-alpha", reason: "redacted_reason", allReasons: ["redacted_reason", "redacted_reason", "future_custom_reason"] },
  ]);
  const serialized = JSON.stringify(res.output);
  for (const token of ["ops@example.com", "reviewer@example.com", "~/secret", homeUsersPath, "C:\\Users"]) expect(serialized).not.toContain(token);
});

it("logs structured warn without raw doc leaks when roster read throws or fails parsing and degrades getIssue smoothly", async () => {
  const { groupId, snapshot } = makeRosterEnrichmentFixture();
  const homeUsersPath = ["/Users", "owner-box", "private-roster"].join("/");
  const warnCalls: { readonly event: string; readonly fields?: Readonly<Record<string, unknown>> }[] = [];
  const service = createIssueDetailTestService({
    snapshot,
    logger: { warn: (event, fields) => { warnCalls.push({ event, ...(fields !== undefined ? { fields } : {}) }); } },
    getDoc: ({ name }) => {
      if (name === `owg-${groupId}`) return Promise.reject(new Error(`sqlite open failed at ${homeUsersPath} for ops@example.com`));
      if (name === "owg-wg-42-b1c2d3") {
        return Promise.resolve({ name, version: 1, value: { groupId: "wg-42-b1c2d3", members: "corrupted-payload", rawPath: "~/secret/dir", email: "ops@example.com" } });
      }
      return Promise.resolve({ name, value: null, version: 0 });
    },
  });
  const res = await service.getIssue({ projectId: REPO_PROJECT_ID, number: 42 });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.output.workGroups).toEqual([
    { name: "hand-42", agents: [{ id: "m1:t7", status: "idle" }] },
    { name: groupId, agents: [{ id: "m1:t5", status: "working" }, { id: "m1:t6", status: "idle" }] },
    { name: "wg-42-b1c2d3", agents: [{ id: "m1:t8", status: "idle" }] },
  ]);
  expect(warnCalls).toHaveLength(2);
  expect(warnCalls.find((c) => c.event === "issue_work_group_roster_read_failed")).toEqual({
    event: "issue_work_group_roster_read_failed",
    fields: { groupId, reason: "redacted_sensitive_error" },
  });
  const parseWarn = warnCalls.find((c) => c.event === "issue_work_group_roster_parse_failed");
  expect(parseWarn?.fields?.["groupId"]).toBe("wg-42-b1c2d3");
  expect(typeof parseWarn?.fields?.["reason"]).toBe("string");
  const warnText = JSON.stringify(warnCalls);
  for (const token of ["corrupted-payload", "~/secret", homeUsersPath, "ops@example.com", "hand-42"]) expect(warnText).not.toContain(token);
});
