// AI 出口清洗测试共用的样本：每个给 AI 用的接口一份请求和一份返回，返回里凡是装得下的地方都塞了编的敏感内容。
// 同一份样本拿 RAW 填出来是洗之前的，拿 WASHED 填出来就是该收到的样子。
import {
  ListAgentsOutputSchema, ProjectIdSchema, WORK_GROUP_DEVICE_CHECK_IDS, type ListAgentsOutput,
} from "@orca-board/contract";

export interface SensitiveWords {
  readonly email: string;
  readonly home: string;
  readonly token: string;
  readonly machine: string;
}

export const RAW: SensitiveWords = {
  email: "alice.zhang@mail.example.com", home: "/home/carol", token: "orca_super_secret_token_999999", machine: "remote-laptop",
};
export const WASHED: SensitiveWords = { email: "[redacted-email]", home: "~", token: "[redacted]", machine: "m2" };
/** RAW 里的 `machine` 登记以后的样子。 */
export const RAW_MACHINE = { machineCode: "m2", name: RAW.machine, host: "", target: "" } as const;

export const PROJECT = ProjectIdSchema.parse("repo:0123456789abcdef");
export const GROUP = "wg-123456-abc123";
const QUESTION = "q:abcdefgh01";
/** 网址里花括号那几处填什么。 */
export const PATH_VALUES: Readonly<Record<string, string>> = { groupId: GROUP, machine: "m2", questionId: QUESTION };
const TIME = "2026-12-20T10:00:00.000Z";
const SCOPE = "resource:box2-core-id:gemini_app";

/** 四样都在的一句话，不到 120 字，最短的那个字段也装得下。 */
export function leakyLine({ email, home, token, machine }: SensitiveWords): string {
  return `ask ${email}, cd ${home}/w, token ${token}, on ${machine}`;
}

export function inboxEntry(words: SensitiveWords, seq: number): object {
  return {
    id: `report-${String(seq)}`, seq, time: TIME, from: `${words.machine}/t5`, role: "worker", kind: "done", summary: leakyLine(words),
    links: [`https://example.com/pull/${String(seq)}?token=${words.token}`], read: false,
  };
}

/** 请示连同它的答复：问的话、选项、答的话都是自由文字；答的人的 `terminalId` 只会是编号。 */
function answeredAsk(words: SensitiveWords): object {
  const line = leakyLine(words);
  return {
    ...inboxEntry(words, 2), kind: "decide",
    ask: {
      question: line, options: [line, "wait"], recommendation: line, reason: line, ifUndecided: line,
      version: 1, since: TIME, fromLead: false, issueNumber: 123456, projectId: PROJECT,
    },
    answer: { at: TIME, by: { kind: "lead", terminalId: "m1:t1" }, text: line, via: "sent", deliveredTo: `${words.machine}/t5` },
  };
}

function roster(words: SensitiveWords) {
  return {
    groupId: GROUP, projectId: PROJECT, issueNumber: 123456, issueQueue: [123456], completedIssues: [],
    leadTerminalId: "m1:t1", configVersion: "a".repeat(64), createdAt: TIME,
    members: [{
      terminalId: "m2:t5", address: `${words.machine}/t5`, role: "worker", deliveredReportSeq: 1, stagedDir: `${words.home}/.orca/roles/t5`,
    }],
    worktrees: [{ machineCode: "m2", branch: `fix/${words.email}`, repoPath: `${words.home}/repo`, worktreePath: `${words.home}/wt/${words.token}` }],
    scratchDirs: [{ machineCode: "m2", path: `${words.home}/scratch` }],
    pendingCleanupDirs: [],
    isolatedSessions: [{ machineCode: "m2", sessionName: leakyLine(words) }],
  };
}

function launched({ machine }: SensitiveWords) {
  return { terminalId: "m2:t6", address: `${machine}/t6`, machine, role: "worker", aiProgram: "claude_code", model: "claude-opus-5-6" };
}

/** GET /agents 的返回，已经过了接口自己的格式校验。 */
export function agentList(words: SensitiveWords): ListAgentsOutput {
  return ListAgentsOutputSchema.parse({
    serverTime: TIME, latestSeq: 7, stallMinutes: 10,
    projects: [{
      kind: "remote_repo", id: PROJECT, machineCode: null, name: `widget ${words.email}`,
      agents: [{
        id: "m2:t5", terminalId: "m2:t5", machineCode: "m2", machineLabel: words.machine, projectId: PROJECT,
        name: `fix login on ${words.machine}`, parentTerminalId: null, roleLabel: "worker", groupLabel: GROUP, provider: "claude_code",
        statusSince: TIME, activity: leakyLine(words), turnSeq: 3, status: "working", waitingKind: null,
      }],
    }],
  });
}

/** 流水账的一笔：说明、编号、仓库、程序和型号都能带进自由文字或机器名；`role`、`terminalId` 只装编号（ADR 0032 第 3.7 节）。 */
function journalEntry(words: SensitiveWords) {
  return {
    kind: "mistake", id: leakyLine(words), occurredAt: TIME, precision: "exact", recordedAt: TIME, source: "ai", projectId: PROJECT,
    repo: `acme/${words.machine}`, groupId: GROUP, issue: 123456, role: "worker", isLead: false, step: "implement",
    terminalId: "m2:t5", agent: words.machine, model: `${words.email}:${words.home}/m`, reportKind: null, prNumber: 7,
    commit: "b".repeat(40), note: leakyLine(words),
  };
}

function journalProgress() {
  return {
    done: false, startedAt: TIME, mergedAt: null, rejections: { review: 1, judge: 0 }, atLeast: false, fixesAfterMerge: [],
    steps: [{ stage: "coding", since: TIME, precision: "exact", terminalId: "m2:t5", endedAt: null }],
  };
}

interface ExitSample {
  readonly input?: Readonly<Record<string, unknown>>;
  readonly output: (words: SensitiveWords) => object;
}

const REPORT = {
  from: "m2:t5", seq: 1,
  report: { kind: "done", summary: "done", links: ["https://example.com/pull/1"], evidence: "checks green" },
} as const;

/**
 * 出口要洗的接口。名额那三个的返回里只有编号、名额名和占用者，格式只放得下机器名，别的三样塞不进去。
 * 契约里新加了给 AI 用的接口，就在这里补一份样本；故意不洗的，写进测试里的例外名单。
 */
export const WASHED_SAMPLES: Readonly<Record<string, ExitSample>> = {
  "agents.list": { output: agentList },
  "workGroups.start": {
    input: { projectId: PROJECT, issueNumber: 123456, leadTerminalId: "m1:t1" },
    output: (words) => ({ groupId: GROUP, configVersion: "a".repeat(64), workGroup: roster(words), baseTerminalId: `${words.machine}/t9` }),
  },
  "workGroups.list": { output: (words) => ({ workGroups: [roster(words)] }) },
  "workGroups.get": { output: (words) => ({ workGroup: roster(words), inbox: [inboxEntry(words, 1)] }) },
  "workGroups.checkDevice": {
    input: {},
    output: (words) => ({
      ok: false, machine: words.machine, message: leakyLine(words),
      checks: WORK_GROUP_DEVICE_CHECK_IDS.map((id) => ({ id, status: "fail", message: leakyLine(words), fix: leakyLine(words) })),
    }),
  },
  "workGroups.spawn": {
    input: { role: "worker" },
    output: (words) => ({ groupId: GROUP, ...launched(words), degradedToSameVendor: false, warning: leakyLine(words) }),
  },
  "workGroups.setQueue": {
    input: { issues: [201] },
    output: (words) => ({ groupId: GROUP, issueNumber: 201, issueQueue: [201], completedIssues: [], leadName: leakyLine(words) }),
  },
  "workGroups.report": {
    input: REPORT,
    output: (words) => ({
      groupId: GROUP, seq: 1, deliveredReportSeq: 1, deduplicated: false,
      queueAdvanced: { completedIssue: 101, nextIssue: null, remainingIssues: [], leadName: leakyLine(words) },
    }),
  },
  "workGroups.wait": {
    input: { timeoutSeconds: 1 },
    output: (words) => ({ groupId: GROUP, ended: true, reason: leakyLine(words), terminal: `${words.machine}/t5`, unreadCount: 1 }),
  },
  "workGroups.waitAll": {
    input: { timeoutSeconds: 1 },
    output: (words) => ({
      timedOut: false, reason: "notices",
      notices: [{
        kind: "lead_error", dedupeKey: "lead-1", time: TIME, summary: leakyLine(words), terminal: `${words.machine}/t1`,
        links: [`https://example.com/run?token=${words.token}`], meta: { detail: leakyLine(words), nested: [{ stderr: leakyLine(words) }] },
      }],
    }),
  },
  "workGroups.disband": {
    input: {},
    output: (words) => ({
      groupId: GROUP, disbanded: true, stoppedMembers: [`${words.machine}/t5`], releasedHolders: [`${words.machine}/t5`],
      worktrees: [{ machineCode: "m2", worktreePath: leakyLine(words), status: "dirty_preserved" }],
    }),
  },
  "workGroups.merge": {
    input: { pr: 7 },
    output: (words) => ({
      groupId: GROUP, prNumber: 7, prUrl: `https://example.com/pull/7?token=${words.token}`, repoSlug: "acme/widget", headCommit: "b".repeat(40),
      method: "squash", status: "ejected", enqueued: true, inboxSeq: null,
      failedChecks: [{ name: leakyLine(words), conclusion: "failure" }], summary: leakyLine(words),
    }),
  },
  "workGroups.dispatch": {
    input: { projectId: PROJECT, event: "nightly" },
    output: (words) => ({ dispatchId: leakyLine(words), ...launched(words), inboxDocName: "oin-dispatch" }),
  },
  "workGroups.reportDispatch": {
    input: REPORT,
    output: (words) => ({ inboxDocName: "oin-dispatch", entry: inboxEntry(words, 1), duplicate: false }),
  },
  "workGroups.answer": {
    input: { entryId: "report-2", text: "go ahead" },
    output: (words) => ({ status: "answered", entry: answeredAsk(words) }),
  },
  "slots.acquire": {
    input: { scope: SCOPE, holder: "m2:t5" },
    output: ({ machine }) => ({ scope: `resource:${machine}:gemini_app`, holder: `${machine}/t5`, status: "queued", position: 1 }),
  },
  "slots.release": {
    input: { scope: SCOPE, holder: "m2:t5" },
    output: ({ machine }) => ({ scope: SCOPE, holder: `${machine}/t5`, released: true, promotedHolders: [`${machine}/t6`] }),
  },
  "slots.list": {
    output: ({ machine }) => ({
      slots: [{ scope: SCOPE, limit: 1, holders: [{ holder: `${machine}/t5`, offlineOccupied: true }], queue: [{ holder: `${machine}/t6` }] }],
    }),
  },
  "journal.note": {
    input: { kind: "mistake", issue: 123456, note: "n", requestId: "01234567-89ab-4cde-8f01-23456789abcd" },
    output: (words) => ({ entry: journalEntry(words), duplicate: false }),
  },
  "journal.listByIssue": {
    input: { projectId: PROJECT, issue: 123456 },
    output: (words) => ({ entries: [journalEntry(words)], unrecordedCount: 0, progress: journalProgress() }),
  },
  "journal.listByTime": {
    input: { from: TIME, to: TIME },
    output: (words) => ({ entries: [journalEntry(words)], unrecordedCount: 0 }),
  },
  "journal.listOpen": {
    output: (words) => ({
      issues: [{ projectId: PROJECT, repo: `acme/${words.machine}`, issue: 123456, groupId: GROUP, progress: journalProgress() }],
      unrecordedCount: 0,
    }),
  },
};

const PENDING_QUESTION = {
  id: QUESTION, questionNumber: 1, source: "cli", answerableOnBoard: true, kind: "approval", agentId: "m1:t1", agentName: `lead ${RAW.machine}`,
  provider: "claude_code", machineCode: "m1", machineLabel: RAW.machine, projectId: PROJECT, projectName: "widget", isWorkerRole: false, askedAt: TIME,
  approval: { toolName: "Bash", summary: leakyLine(RAW), command: `cat ${RAW.home}/a.txt`, inputPreview: null, suggestions: [] },
};

/** 问题接口的返回：原样是什么，AI 就该收到什么。最后一个是交办人看板用的，也不洗。 */
export const UNTOUCHED_SAMPLES: Readonly<Record<string, { readonly input?: object; readonly output: object }>> = {
  "questions.register": {
    input: { kind: "approval", approval: PENDING_QUESTION.approval },
    output: { question: PENDING_QUESTION, deduplicated: false },
  },
  "questions.wait": {
    input: { timeoutSeconds: 1 },
    output: {
      status: "answered", questionId: QUESTION, serverTime: TIME,
      answer: { kind: "approval", decision: "deny", updatedPermissions: [], message: leakyLine(RAW), answeredAt: TIME },
      claudeHookOutput: {
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: leakyLine(RAW) } },
      },
    },
  },
  "questions.cancel": { input: {}, output: { questionId: QUESTION, cancelled: true, status: "cancelled" } },
  "questions.list": { output: { serverTime: TIME, totalCount: 1, questions: [PENDING_QUESTION], groups: [] } },
};
