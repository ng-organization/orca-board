// #1155 验收测试（标准 1 服务端组装）：工单详情 getIssue 从工作组花名册（owg-<组号>）补齐挑号依据。
// 在 #805 的进程内假 herdr-core 上起真后台（startServer），注入假 GitHub 与项目解析，全程经 HTTP 调
// GET /projects/{projectId}/issues/{number}，不绑工人内部函数名与新依赖名：
// - 花名册里有挑号记录的成员 → 该成员带 accountSelection（原样，含未知原因码）；没记录的成员不带；
// - 花名册里的 recentSelectionFailures → 对应工作组带 recentSelectionFailures；
// - 手工起的终端分组、只有工作组标签但没有花名册文档的分组 → 照旧展示，挑号字段省略（或 null / 空），不报错；
// - 输出里不出现 usedPct / resetsInHours / burnRateScore、邮箱、本机路径（花名册里的工作副本与临时目录路径不外漏）。
// 工作组标签 wg-<号>-<6 位> 的 6 位后缀取成与工单号相同，现行「标签末尾数字 = 工单号」与按 wg-<号>- 认工单两种认法都对得上。
import {
  GetIssueOutputSchema, WORK_GROUPS_INDEX_DOC_NAME, WorkGroupRosterDocSchema, parseJson, workGroupRosterDocName,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { GithubCliAdapter } from "../adapters/github-cli.ts";
import type { RunningServer, StartServerOptions } from "../index.ts";
import { PROJECT_ID, SETTLE, boot, call, createHarness, runCleanups, type Harness } from "./work-groups-805-test-fixture.ts";

afterEach(runCleanups);

const REMOTE = "github.com/acme/widgets";
const ISSUE_WITH_ROSTER = 115500;
const ISSUE_WITHOUT_ROSTER = 115501;
const GROUP_ID = "wg-115500-115500";
const MANUAL_GROUP = "hand-115500";
const LABEL_ONLY_GROUP = "wg-115501-115501";
const MANUAL_GROUP_B = "hand-115501";
const SECRET_DIR = "/srv/orca-1155-roster-only";
const FUTURE_REASON = "future_custom_reason";
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/u;

const WORKER_SELECTION = {
  strategy: "quota_and_load",
  quotaDataStatus: "ok",
  selectedAlias: "worker-alpha",
  borrowedExpiring: false,
  totalCandidates: 6,
  skippedByReason: { quota_exhausted: 2, five_hour_quota_high: 1, pool_rate_limited: 1, [FUTURE_REASON]: 1 },
  skippedSample: [
    { accountAlias: "worker-beta", reason: "quota_exhausted" },
    { accountAlias: "worker-gamma", reason: "quota_exhausted", allReasons: ["quota_exhausted", "pool_rate_limited"] },
    { accountAlias: "worker-delta", reason: "five_hour_quota_high" },
    { accountAlias: "worker-epsilon", reason: "pool_rate_limited", liveLoad: 3 },
    { accountAlias: "worker-zeta", reason: FUTURE_REASON },
  ],
} as const;

const REVIEWER_SELECTION = {
  strategy: "quota_and_load",
  quotaDataStatus: "unavailable",
  quotaUnavailableReason: "rate_limited",
  selectedAlias: "lend-omega",
  borrowedExpiring: true,
  totalCandidates: 3,
  skippedByReason: { quota_exhausted: 2 },
  skippedSample: [
    { accountAlias: "reviewer-alpha", reason: "quota_exhausted" },
    { accountAlias: "reviewer-beta", reason: "quota_exhausted" },
  ],
} as const;

const SELECTION_FAILURES = [
  {
    role: "reviewer",
    at: "2026-12-21T09:30:00.000Z",
    code: "NO_ACCOUNT_AVAILABLE",
    message: "No usable account for role \"reviewer\" (2 candidates; skipped: quota_exhausted=1, five_hour_quota_high=1).",
    accountSelection: {
      strategy: "quota_and_load", quotaDataStatus: "ok", selectedAlias: null, borrowedExpiring: false, totalCandidates: 2,
      skippedByReason: { quota_exhausted: 1, five_hour_quota_high: 1 },
      skippedSample: [
        { accountAlias: "reviewer-gamma", reason: "quota_exhausted" },
        { accountAlias: "reviewer-delta", reason: "five_hour_quota_high" },
      ],
    },
  },
  { role: "worker", at: "2026-12-21T09:40:00.000Z", code: "DEVICE_UNAVAILABLE", message: "Target machine is not reachable for role \"worker\"." },
] as const;

function buildRoster(): unknown {
  return WorkGroupRosterDocSchema.parse({
    groupId: GROUP_ID, projectId: PROJECT_ID, issueNumber: ISSUE_WITH_ROSTER, issueQueue: [], completedIssues: [],
    leadTerminalId: "m1:t1", configVersion: "a".repeat(64), createdAt: "2026-12-21T08:00:00.000Z",
    members: [
      { terminalId: "m1:t5", address: "t5", role: "worker", deliveredReportSeq: 0, accountSelection: WORKER_SELECTION, agentId: "m1:t5", stagedDir: `${SECRET_DIR}/staged/t5` },
      { terminalId: "m1:t6", address: "t6", role: "reviewer", deliveredReportSeq: 0, accountSelection: REVIEWER_SELECTION, agentId: "m1:t6" },
      { terminalId: "m1:t9", address: "t9", role: "verifier", deliveredReportSeq: 0, agentId: "m1:t9" },
    ],
    worktrees: [{ machineCode: "m1", branch: "feat/115500-account-selection", repoPath: `${SECRET_DIR}/repo`, worktreePath: `${SECRET_DIR}/wt`, issueNumber: ISSUE_WITH_ROSTER }],
    scratchDirs: [{ machineCode: "m1", path: `${SECRET_DIR}/scratch` }],
    pendingCleanupDirs: [], isolatedSessions: [],
    recentSelectionFailures: SELECTION_FAILURES,
  });
}

function ghIssue(number: number): Readonly<Record<string, unknown>> {
  return {
    number, title: `账号池挑号依据 ${String(number)}`, url: `https://github.com/acme/widgets/issues/${String(number)}`,
    state: "OPEN", labels: [], updatedAt: "2026-12-21T09:00:00Z", closedAt: null, body: "工单正文", comments: [],
  };
}

function fakeGithubOptions(): Pick<StartServerOptions, "createGithubCliAdapter" | "projectResolver"> {
  const known = new Set([ISSUE_WITH_ROSTER, ISSUE_WITHOUT_ROSTER]);
  return {
    createGithubCliAdapter: (): GithubCliAdapter => ({
      readJson: (...ghCall) => {
        const args = ghCall[1];
        if (args[0] === "pr" && args[1] === "list") return Promise.resolve({ ok: true, data: [] });
        if (args[0] === "issue" && args[1] === "view") {
          const num = Number(args[2]);
          return Promise.resolve(known.has(num) ? { ok: true, data: ghIssue(num) } : { ok: false, reason: "failed", notFound: true });
        }
        return Promise.resolve({ ok: false, reason: "failed" });
      },
      readApi: () => Promise.resolve({ ok: false, reason: "failed" }),
      dispose: () => undefined,
    }),
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "widgets" }),
      lookupRemoteRepo: (projectId) => Promise.resolve(projectId === PROJECT_ID ? REMOTE : null),
      clearCache: () => undefined,
    },
  };
}

async function addTerminals(h: Harness): Promise<void> {
  await h.core.addTerminal("m1:t5", { group: GROUP_ID, "orca.role": "worker" });
  await h.core.addTerminal("m1:t6", { group: GROUP_ID, "orca.role": "reviewer" });
  await h.core.addTerminal("m1:t9", { group: GROUP_ID, "orca.role": "verifier" });
  await h.core.addTerminal("m1:t7", { group: MANUAL_GROUP });
  await h.core.addTerminal("m1:t8", { group: LABEL_ONLY_GROUP, "orca.role": "worker" });
  await h.core.addTerminal("m1:t10", { group: MANUAL_GROUP_B });
}

const AgentOutSchema = z.looseObject({ id: z.string(), status: z.string() });
const GroupOutSchema = z.looseObject({ name: z.string(), agents: z.array(AgentOutSchema) });
const DetailOutSchema = z.looseObject({ number: z.number(), workGroups: z.array(GroupOutSchema) });
type GroupOut = z.infer<typeof GroupOutSchema>;

interface IssueReply {
  readonly text: string;
  readonly json: unknown;
  readonly groups: ReadonlyMap<string, GroupOut>;
}

/** 反复读工单详情，直到每个预期工作组都列出了预期成员（看板认项目是异步的）。 */
async function readIssueWhenListed(server: RunningServer, issue: number, expected: Readonly<Record<string, readonly string[]>>): Promise<IssueReply> {
  return vi.waitFor(async (): Promise<IssueReply> => {
    const res = await call(server, "GET", `/projects/${encodeURIComponent(PROJECT_ID)}/issues/${String(issue)}`);
    expect(res.status, `issues.get #${String(issue)} answered: ${res.text.slice(0, 400)}`).toBe(200);
    const json = parseJson(res.text, z.unknown());
    const detail = DetailOutSchema.parse(json);
    const groups = new Map(detail.workGroups.map((g) => [g.name, g]));
    for (const [name, ids] of Object.entries(expected)) {
      expect(groups.get(name)?.agents.map((a) => a.id).sort(), `work group ${name}`).toEqual([...ids].sort());
    }
    return { text: res.text, json, groups };
  }, SETTLE);
}

function prop(obj: unknown, key: string): unknown {
  if (typeof obj !== "object" || obj === null) return undefined;
  const value: unknown = Reflect.get(obj, key);
  return value;
}

function agentOf(reply: IssueReply, group: string, id: string): unknown {
  return reply.groups.get(group)?.agents.find((a) => a.id === id);
}

function expectNoFailures(group: GroupOut | undefined, label: string): void {
  const failures = prop(group, "recentSelectionFailures");
  expect(failures === undefined || failures === null || (Array.isArray(failures) && failures.length === 0), `${label}: ${JSON.stringify(failures)}`).toBe(true);
}

function expectNoSensitive(reply: IssueReply, h: Harness, label: string): void {
  for (const key of ["usedPct", "resetsInHours", "burnRateScore", "stagedDir", "worktreePath", "repoPath"]) {
    expect(reply.text.includes(key), `${label} 输出不得含 ${key}`).toBe(false);
  }
  expect(reply.text.match(EMAIL_PATTERN), `${label} 输出不得含邮箱`).toBeNull();
  expect(reply.text.includes(SECRET_DIR), `${label} 输出不得含花名册里的本机路径`).toBe(false);
  expect(reply.text.includes(h.root), `${label} 输出不得含终端所在本机路径`).toBe(false);
}

it("#1155 标准 1 getIssue 从花名册补齐成员 accountSelection 与组级 recentSelectionFailures，无花名册的分组平滑省略，输出零敏感字段", async () => {
  const h = await createHarness();
  await addTerminals(h);
  h.core.writeDocDirect(workGroupRosterDocName(GROUP_ID), buildRoster());
  h.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP_ID] });
  const { server } = await boot(h, undefined, h.core, fakeGithubOptions());

  const withRoster = await readIssueWhenListed(server, ISSUE_WITH_ROSTER, { [GROUP_ID]: ["m1:t5", "m1:t6", "m1:t9"], [MANUAL_GROUP]: ["m1:t7"] });
  expect(GetIssueOutputSchema.safeParse(withRoster.json).success, "回包符合工单详情契约").toBe(true);
  expect(prop(agentOf(withRoster, GROUP_ID, "m1:t5"), "accountSelection"), "工人成员的挑号依据（含未知原因码原样保留）").toEqual(WORKER_SELECTION);
  expect(prop(agentOf(withRoster, GROUP_ID, "m1:t6"), "accountSelection"), "审查成员的挑号依据（借用快清零）").toEqual(REVIEWER_SELECTION);
  expect(prop(agentOf(withRoster, GROUP_ID, "m1:t9"), "accountSelection") ?? null, "花名册里没挑号记录的成员不带").toBeNull();
  const failures = prop(withRoster.groups.get(GROUP_ID), "recentSelectionFailures");
  expect(Array.isArray(failures) ? failures.length : failures, "组级最近挑号失败条数").toBe(SELECTION_FAILURES.length);
  for (const item of SELECTION_FAILURES) expect(failures, `组级最近挑号失败含 ${item.role} ${item.at}`).toContainEqual(item);
  expect(prop(agentOf(withRoster, MANUAL_GROUP, "m1:t7"), "accountSelection") ?? null, "手工分组成员不带挑号依据").toBeNull();
  expectNoFailures(withRoster.groups.get(MANUAL_GROUP), "手工分组");
  expectNoSensitive(withRoster, h, `#${String(ISSUE_WITH_ROSTER)}`);

  const withoutRoster = await readIssueWhenListed(server, ISSUE_WITHOUT_ROSTER, { [LABEL_ONLY_GROUP]: ["m1:t8"], [MANUAL_GROUP_B]: ["m1:t10"] });
  expect(GetIssueOutputSchema.safeParse(withoutRoster.json).success, "无花名册时回包仍符合契约").toBe(true);
  for (const [group, id] of [[LABEL_ONLY_GROUP, "m1:t8"], [MANUAL_GROUP_B, "m1:t10"]] as const) {
    expect(prop(agentOf(withoutRoster, group, id), "accountSelection") ?? null, `${group} 无花名册：成员不带挑号依据`).toBeNull();
    expectNoFailures(withoutRoster.groups.get(group), `${group} 无花名册`);
  }
  expectNoSensitive(withoutRoster, h, `#${String(ISSUE_WITHOUT_ROSTER)}`);
});
