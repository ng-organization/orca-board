// 合并测试用的假 GitHub：一个可执行的假 `gh`（子进程），接到的参数逐行记进日志，按「剧本」回包：
// - `gh api graphql`：还没有成功的 `gh pr merge` 之前按 beforeMerge 顺序回；成功合过一次之后改按 afterMerge 顺序回；
//   两张表都是最后一条一直重复。回包形状用 graphqlReply（GitHub GraphQL 原字段名）。
// - `gh pr merge`：按 merge 回（默认退出 0）；退出 0 就记为「已合过」。
// - `gh pr checks`（可带 --required）和 REST 查分支提交（pulls/N/commits、compare/…）：照最近回过的那条 graphql 内容回，
//   不占剧本。
// - 其他调用一律退出 1。
// 测试中途可以 replan() 换剧本（「已合过」默认保留，两张表都从头读），用来模拟 GitHub 上 PR 状态变化。
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { createGithubMergeAdapter, type GithubMergeAdapter, type GithubMergeAdapterOptions } from "../adapters/github-merge.ts";
import {
  BASE_SHA,
  HEAD_SHA,
  MERGE_PR,
  MERGE_REPO_SLUG,
  graphqlReply,
  type PrStateFixture,
  type RollupNode,
  type ScriptedReply,
} from "../adapters/github-merge-fake-gh-test-fixture.ts";

export interface GhScript {
  readonly beforeMerge: readonly ScriptedReply[];
  readonly afterMerge?: readonly ScriptedReply[];
  readonly merge?: ScriptedReply;
  /** replan() 时传 true：连「已合过」也忘掉，前一段误合不会带偏后一段。 */
  readonly forgetMerge?: boolean;
}

export interface FakeGithub {
  readonly command: string;
  replan(script: GhScript): void;
  mergeCalls(): readonly (readonly string[])[];
  graphqlCallCount(): number;
  /** 记下一次会起假 gh 的调用，原样交回结果；收尾等记下的都结束了才删目录。 */
  track<T>(call: Promise<T>): Promise<T>;
}

const ArgvLineSchema = z.array(z.string());
const cleanups: (() => void | Promise<void>)[] = [];

/** 登记一件收尾的事，由 runMergeCleanups 倒着做。 */
export function onMergeCleanup(cleanup: () => void | Promise<void>): void {
  cleanups.push(cleanup);
}

/** 放进 afterEach（在删 herdr-core 目录的 runCleanups 之前）：停后台、等假 gh 结束、删假 gh 目录。 */
export async function runMergeCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

const FAKE_GH_BODY = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(DIR, "argv.jsonl"), JSON.stringify(args) + "\n");
const script = JSON.parse(fs.readFileSync(path.join(DIR, "script.json"), "utf8"));
const progressPath = path.join(DIR, "progress.json");
const saved = fs.existsSync(progressPath) ? JSON.parse(fs.readFileSync(progressPath, "utf8")) : { merged: false, epoch: -1, reads: 0 };
const progress = saved.epoch === script.epoch ? saved : { merged: saved.merged && !script.forgetMerge, epoch: script.epoch, reads: 0, last: saved.last };
function pick(list) { return list[Math.min(progress.reads, list.length - 1)]; }
let reply = { exitCode: 1, stderr: "fake gh: unexpected call: " + args.join(" ") + "\n" };
function currentPullRequest() {
  const stdout = progress.last || pick(progress.merged && script.afterMerge ? script.afterMerge : script.beforeMerge).stdout;
  try { return JSON.parse(stdout).data.repository.pullRequest; } catch { return null; }
}
function checkRow(node) {
  const state = (node.__typename === "CheckRun" ? node.conclusion || node.status : node.state).toUpperCase();
  const bucket = ["SUCCESS", "NEUTRAL"].includes(state) ? "pass" : state === "CANCELLED" ? "cancel"
    : state === "SKIPPED" ? "skipping" : ["FAILURE", "ERROR", "TIMED_OUT"].includes(state) ? "fail" : "pending";
  return { name: node.name || node.context, state, bucket, link: node.detailsUrl || node.targetUrl };
}
const restPath = args[0] === "api" && args.find((arg) => /repos\/[^/]+\/[^/]+\/(pulls\/\d+\/commits|compare\/)/.test(arg));
if (args[0] === "api" && args.includes("graphql")) {
  reply = pick(progress.merged && script.afterMerge ? script.afterMerge : script.beforeMerge);
  progress.reads += 1;
  if ((reply.exitCode || 0) === 0) progress.last = reply.stdout;
} else if (args[0] === "pr" && args[1] === "checks" && currentPullRequest()?.statusCheckRollup) {
  const nodes = currentPullRequest().statusCheckRollup.contexts.nodes;
  reply = { stdout: JSON.stringify(nodes.filter((node) => !args.includes("--required") || node.isRequired).map(checkRow)) };
} else if (restPath && currentPullRequest()) {
  const rows = currentPullRequest().commits.nodes.map(({ commit }) => ({ sha: commit.oid, parents: commit.parents.nodes.map((p) => ({ sha: p.oid })) }));
  const body = restPath.includes("/compare/") ? { total_commits: rows.length, commits: rows } : rows;
  reply = { stdout: JSON.stringify(args.includes("--slurp") ? [body] : body) };
} else if (args[0] === "pr" && args[1] === "merge") {
  reply = script.merge || { exitCode: 0 };
  if ((reply.exitCode || 0) === 0) { progress.merged = true; progress.reads = 0; }
}
const progressTemp = progressPath + "." + process.pid + ".tmp";
fs.writeFileSync(progressTemp, JSON.stringify(progress));
fs.renameSync(progressTemp, progressPath);
if (reply.stdout) process.stdout.write(reply.stdout);
if (reply.stderr) process.stderr.write(reply.stderr);
process.exitCode = reply.exitCode || 0;
`;

export function createFakeGithub(script: GhScript): FakeGithub {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orca-merge-gh-")));
  const inFlight = new Set<Promise<unknown>>();
  // 后台停下时不等它起的 gh，gh 还会往这个目录里写，所以先等再删。后台比这里晚登记、先停，停的途中新起的也等得到；
  // 等的时候还可能接着起下一个，所以等到一个不剩。之后同步删除，中间插不进新的调用。
  cleanups.push(async () => {
    while (inFlight.size > 0) await Promise.allSettled(inFlight);
    rmSync(dir, { recursive: true, force: true });
  });
  let epoch = 0;
  const writeScript = (next: GhScript): void => {
    const temp = join(dir, "script.json.tmp");
    writeFileSync(temp, JSON.stringify({ ...next, epoch }), "utf8");
    renameSync(temp, join(dir, "script.json"));
  };
  writeScript(script);
  const command = join(dir, "gh");
  writeFileSync(command, `#!${process.execPath}\nconst DIR = ${JSON.stringify(dir)};\n${FAKE_GH_BODY}`, { encoding: "utf8", mode: 0o755 });
  const calls = (): readonly (readonly string[])[] => {
    let text = "";
    try {
      text = readFileSync(join(dir, "argv.jsonl"), "utf8");
    } catch (err: unknown) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
    }
    return text.split("\n").filter((line) => line.length > 0).map((line) => parseJson(line, ArgvLineSchema));
  };
  return {
    command,
    replan: (next) => {
      epoch += 1;
      writeScript(next);
    },
    mergeCalls: () => calls().filter((argv) => argv[0] === "pr" && argv[1] === "merge"),
    graphqlCallCount: () => calls().filter((argv) => argv[0] === "api" && argv.includes("graphql")).length,
    track: async (call) => {
      inFlight.add(call);
      try {
        return await call;
      } finally {
        inFlight.delete(call);
      }
    },
  };
}

/** 真适配器：gh 指向假 GitHub，退避 sleep 立即返回；适配器的调用要等 gh 进程退出才有结果，每次都记给假 GitHub。 */
export function adapterFor(github: FakeGithub, options: Omit<GithubMergeAdapterOptions, "ghCommand"> = {}): GithubMergeAdapter {
  const adapter = createGithubMergeAdapter({
    ghCommand: github.command,
    timeoutMs: 4_000,
    sleep: () => Promise.resolve(),
    ...options,
  });
  return {
    inspectPullRequestMergeState: (params) => github.track(adapter.inspectPullRequestMergeState(params)),
    executePullRequestMerge: (params) => github.track(adapter.executePullRequestMerge(params)),
  };
}

/** 一条 GitHub GraphQL 回包；allowed 只列仓库允许的合入方式时，其余方式改成不允许。 */
export function prState(fixture: PrStateFixture, allowed?: readonly ("rebase" | "squash" | "merge")[]): ScriptedReply {
  const reply = graphqlReply(fixture);
  if (allowed === undefined) return reply;
  const RepoSchema = z.looseObject({ data: z.looseObject({ repository: z.looseObject({}) }) });
  const parsed = parseJson(reply.stdout ?? "", RepoSchema);
  const repository = {
    ...parsed.data.repository,
    rebaseMergeAllowed: allowed.includes("rebase"),
    squashMergeAllowed: allowed.includes("squash"),
    mergeCommitAllowed: allowed.includes("merge"),
  };
  return { ...reply, stdout: JSON.stringify({ ...parsed, data: { ...parsed.data, repository } }) };
}

/** 网页报错：gh 退出 1，stdout 是 HTML，stderr 是 JSON 解析失败。 */
export const HTML_ERROR: ScriptedReply = {
  exitCode: 1,
  stdout: "<!DOCTYPE html><html><head><title>Unicorn! 502</title></head><body>502 Bad Gateway</body></html>\n",
  stderr: "invalid character '<' looking for beginning of value\n",
};

/** 失败检查：名称与链接互不包含，测试分别查名称和链接。 */
export const FAILED_CHECKS = [
  { name: "typecheck-strict", url: `https://github.com/${MERGE_REPO_SLUG}/actions/runs/7001/job/88` },
  { name: "ci/jenkins", url: "https://ci.example.test/jenkins/77" },
] as const;

const FAILED_ROLLUP: readonly RollupNode[] = [
  { __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: `https://github.com/${MERGE_REPO_SLUG}/actions/runs/7001/job/1` },
  { __typename: "CheckRun", name: FAILED_CHECKS[0].name, status: "COMPLETED", conclusion: "FAILURE", detailsUrl: FAILED_CHECKS[0].url },
  { __typename: "StatusContext", context: FAILED_CHECKS[1].name, state: "FAILURE", targetUrl: FAILED_CHECKS[1].url },
];

const GREEN_ROLLUP: readonly RollupNode[] = [
  { __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: `https://github.com/${MERGE_REPO_SLUG}/actions/runs/7001/job/1` },
];
const PENDING_ROLLUP: readonly RollupNode[] = [
  ...GREEN_ROLLUP,
  { __typename: "CheckRun", name: "e2e", status: "IN_PROGRESS", conclusion: null, detailsUrl: `https://github.com/${MERGE_REPO_SLUG}/actions/runs/7001/job/2` },
];

/** 常用的 PR 状态（要求合并队列的仓库）。 */
export const PR = {
  queueGreen: prState({ requiresMergeQueue: true, rollupState: "SUCCESS", checks: GREEN_ROLLUP }),
  queuePending: prState({ requiresMergeQueue: true, rollupState: "PENDING", checks: PENDING_ROLLUP }),
  inQueue: prState({ requiresMergeQueue: true, isInMergeQueue: true, rollupState: "SUCCESS", checks: GREEN_ROLLUP }),
  autoMergePending: prState({ requiresMergeQueue: true, autoMergeEnabled: true, rollupState: "PENDING", checks: PENDING_ROLLUP }),
  merged: prState({ requiresMergeQueue: true, state: "MERGED", rollupState: "SUCCESS", checks: GREEN_ROLLUP }),
  /** 真被踢出：OPEN、不在队列、没开自动合并、有失败检查。 */
  ejected: prState({ requiresMergeQueue: true, rollupState: "FAILURE", checks: FAILED_ROLLUP }),
} as const;

/** 非合并队列仓库、检查全绿的 PR（allowed 为仓库允许的合入方式）。 */
export function directGreen(allowed?: readonly ("rebase" | "squash" | "merge")[]): ScriptedReply {
  return prState({ requiresMergeQueue: false, rollupState: "SUCCESS", checks: GREEN_ROLLUP }, allowed);
}

// ---------- 合并队列状态机扩展（#1377） ----------

type QueueEntryState = "LOCKED" | "AWAITING_CHECKS" | "QUEUED" | "MERGEABLE" | "UNMERGEABLE";

interface QueueEntryFixture {
  readonly prNumber: number;
  readonly state: QueueEntryState;
  readonly headRefOid?: string;
}

export interface QueueScript {
  readonly entries: readonly QueueEntryFixture[];
  readonly requiresMergeQueue?: boolean;
  /** dequeue 指定 PR 时，顺手把目标 PR 翻成 AWAITING_CHECKS（模拟挪到一半前面有一张正好开跑）。 */
  readonly startRunningOnDequeue?: Readonly<Record<string, number>>;
  /** 对指定 PR 的前 N 次 enqueuePullRequest 返回非限流错误。 */
  readonly failReenqueueFor?: Readonly<Record<string, number>>;
  /** 前 N 次 enqueuePullRequest 返回 HTTP 403 限流错误。 */
  readonly rateLimitRemaining?: number;
  /** 可选覆盖目标 PR 的 headRefOid（默认 HEAD_SHA）。 */
  readonly targetHeadOid?: string;
}

interface QueueEntrySnapshot {
  readonly prNumber: number;
  readonly position: number;
  readonly state: QueueEntryState;
}

export interface QueueFakeGithub extends FakeGithub {
  entries(): readonly QueueEntrySnapshot[];
  cancelledRuns(): readonly number[];
  dequeueCalls(): readonly (readonly string[])[];
  enqueueCalls(): readonly (readonly string[])[];
  mutateEntries(fn: (entries: QueueEntrySnapshot[]) => QueueEntrySnapshot[]): void;
}

const QueueEntrySnapshotSchema = z.object({
  prNumber: z.number().int().positive(),
  position: z.number().int().positive(),
  state: z.enum(["LOCKED", "AWAITING_CHECKS", "QUEUED", "MERGEABLE", "UNMERGEABLE"]),
});
const QueueStateFileSchema = z.object({
  entries: z.array(QueueEntrySnapshotSchema),
  cancelledRuns: z.array(z.number().int().positive()),
  mergedPrs: z.array(z.number().int().positive()),
  failReenqueueFor: z.record(z.string(), z.number().int().min(0)),
  rateLimitRemaining: z.number().int().min(0),
  startRunningOnDequeue: z.record(z.string(), z.number().int().positive()),
  requiresMergeQueue: z.boolean(),
  targetHeadOid: z.string(),
});

const QUEUE_FAKE_GH_BODY = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(DIR, "argv.jsonl"), JSON.stringify(args) + "\n");
const statePath = path.join(DIR, "queue.json");
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const RUNNING = new Set(["LOCKED", "AWAITING_CHECKS"]);
function save() {
  state.entries = state.entries.map((entry, idx) => ({ ...entry, position: idx + 1 }));
  const tmp = statePath + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, statePath);
}
function flagValue(key) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if ((arg === "-f" || arg === "-F") && args[i + 1] && args[i + 1].startsWith(key + "=")) {
      return args[i + 1].slice(key.length + 1);
    }
    if (arg.startsWith("-f" + key + "=")) return arg.slice(key.length + 3);
    if (arg.startsWith("-F" + key + "=")) return arg.slice(key.length + 3);
  }
  return undefined;
}
function parsePrFromId(raw) {
  if (!raw) return null;
  const match = String(raw).match(/(\d+)$/);
  return match ? Number(match[1]) : null;
}
function prPayload(prNumber) {
  const entry = state.entries.find((e) => e.prNumber === prNumber) || null;
  const isMerged = state.mergedPrs.includes(prNumber);
  const headRefOid = state.targetHeadOid || ${JSON.stringify(HEAD_SHA)};
  const queue = state.requiresMergeQueue ? {
    id: "MQ_kwDOAcmeWidgets",
    url: "https://github.com/${MERGE_REPO_SLUG}/queue/main",
    configuration: { mergeMethod: "SQUASH" },
    entries: {
      nodes: state.entries.map((e) => ({
        position: e.position,
        state: e.state,
        pullRequest: { id: "PR_" + e.prNumber, number: e.prNumber },
      })),
    },
  } : null;
  const rollup = {
    state: "SUCCESS",
    contexts: {
      pageInfo: { hasNextPage: false },
      nodes: [{ __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/${MERGE_REPO_SLUG}/actions/runs/7001/job/1", isRequired: true }],
    },
  };
  return {
    data: {
      repository: {
        rebaseMergeAllowed: true,
        squashMergeAllowed: true,
        mergeCommitAllowed: true,
        autoMergeAllowed: true,
        mergeQueue: queue,
        pullRequest: {
          id: "PR_" + prNumber,
          number: prNumber,
          url: "https://github.com/${MERGE_REPO_SLUG}/pull/" + prNumber,
          state: isMerged ? "MERGED" : "OPEN",
          headRefOid,
          baseRefName: "main",
          baseRef: { name: "main" },
          isMergeQueueEnabled: state.requiresMergeQueue,
          isInMergeQueue: entry !== null,
          mergeQueueEntry: entry ? { state: entry.state, position: entry.position } : null,
          autoMergeRequest: null,
          mergeQueue: queue,
          statusCheckRollup: rollup,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          commits: {
            totalCount: 1,
            pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
            nodes: [{ commit: { oid: headRefOid, parents: { totalCount: 1, nodes: [{ oid: ${JSON.stringify(BASE_SHA)} }] } } }],
          },
        },
      },
    },
  };
}
let reply = { exitCode: 1, stderr: "fake gh: unexpected call: " + args.join(" ") + "\n" };
if (args[0] === "api" && args.includes("graphql")) {
  const query = flagValue("query") || "";
  if (query.includes("dequeuePullRequest")) {
    const rawId = flagValue("id") || flagValue("pullRequestId") || (query.match(/id\s*:\s*"([^"]+)"/) || [])[1];
    const prNumber = parsePrFromId(rawId);
    const idx = state.entries.findIndex((e) => e.prNumber === prNumber);
    if (idx >= 0) {
      const removed = state.entries[idx];
      if (RUNNING.has(removed.state) && !state.cancelledRuns.includes(removed.prNumber)) {
        state.cancelledRuns.push(removed.prNumber);
      }
      state.entries.splice(idx, 1);
      const flipTarget = state.startRunningOnDequeue[String(prNumber)];
      if (flipTarget !== undefined) {
        const nextRunning = state.entries.find((e) => e.prNumber === flipTarget);
        if (nextRunning && !RUNNING.has(nextRunning.state)) nextRunning.state = "AWAITING_CHECKS";
      }
      save();
      reply = { exitCode: 0, stdout: JSON.stringify({ data: { dequeuePullRequest: { mergeQueueEntry: { position: removed.position, state: removed.state } } } }) };
    } else {
      reply = { exitCode: 1, stderr: "GraphQL: pull request not in merge queue: " + prNumber + "\n" };
    }
  } else if (query.includes("enqueuePullRequest")) {
    const rawId = flagValue("pullRequestId") || flagValue("id") || (query.match(/pullRequestId\s*:\s*"([^"]+)"/) || [])[1];
    const prNumber = parsePrFromId(rawId);
    const jumpVal = flagValue("jump");
    const isJump = jumpVal === "true" || /jump\s*:\s*true\b/.test(query);
    if (state.rateLimitRemaining > 0) {
      state.rateLimitRemaining -= 1;
      save();
      reply = { exitCode: 1, stderr: "HTTP 403: API rate limit exceeded\n" };
    } else if (prNumber !== null && (state.failReenqueueFor[String(prNumber)] || 0) > 0) {
      state.failReenqueueFor[String(prNumber)] -= 1;
      save();
      reply = { exitCode: 1, stderr: "HTTP 500: Internal Server Error\n" };
    } else if (prNumber !== null) {
      state.entries = state.entries.filter((e) => e.prNumber !== prNumber);
      if (isJump) {
        for (const e of state.entries) {
          if (RUNNING.has(e.state) && !state.cancelledRuns.includes(e.prNumber)) {
            state.cancelledRuns.push(e.prNumber);
          }
        }
        state.entries.unshift({ prNumber, position: 1, state: "AWAITING_CHECKS" });
      } else {
        state.entries.push({ prNumber, position: state.entries.length + 1, state: "QUEUED" });
      }
      save();
      const added = state.entries.find((e) => e.prNumber === prNumber);
      reply = { exitCode: 0, stdout: JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: { position: added.position, state: added.state } } } }) };
    }
  } else {
    const prNum = Number(flagValue("number") || ${String(MERGE_PR)});
    reply = { exitCode: 0, stdout: JSON.stringify(prPayload(prNum)) };
  }
} else if (args[0] === "pr" && args[1] === "merge") {
  const prNum = Number(args[2] || ${String(MERGE_PR)});
  if (state.requiresMergeQueue) {
    if (!state.entries.some((e) => e.prNumber === prNum)) {
      state.entries.push({ prNumber: prNum, position: state.entries.length + 1, state: "QUEUED" });
      save();
    }
    reply = { exitCode: 0 };
  } else {
    if (!state.mergedPrs.includes(prNum)) state.mergedPrs.push(prNum);
    save();
    reply = { exitCode: 0 };
  }
}
if (reply.stdout) process.stdout.write(reply.stdout);
if (reply.stderr) process.stderr.write(reply.stderr);
process.exitCode = reply.exitCode || 0;
`;

export function createQueueFakeGithub(script: QueueScript): QueueFakeGithub {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orca-merge-queue-gh-")));
  const inFlight = new Set<Promise<unknown>>();
  cleanups.push(async () => {
    while (inFlight.size > 0) await Promise.allSettled(inFlight);
    rmSync(dir, { recursive: true, force: true });
  });
  const statePath = join(dir, "queue.json");
  const writeState = (next: z.infer<typeof QueueStateFileSchema>): void => {
    const tmp = `${statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), "utf8");
    renameSync(tmp, statePath);
  };
  writeState({
    entries: script.entries.map((entry, idx) => ({ prNumber: entry.prNumber, position: idx + 1, state: entry.state })),
    cancelledRuns: [],
    mergedPrs: [],
    failReenqueueFor: { ...(script.failReenqueueFor ?? {}) },
    rateLimitRemaining: script.rateLimitRemaining ?? 0,
    startRunningOnDequeue: { ...(script.startRunningOnDequeue ?? {}) },
    requiresMergeQueue: script.requiresMergeQueue ?? true,
    targetHeadOid: script.targetHeadOid ?? HEAD_SHA,
  });
  const command = join(dir, "gh");
  writeFileSync(command, `#!${process.execPath}\nconst DIR = ${JSON.stringify(dir)};\n${QUEUE_FAKE_GH_BODY}`, { encoding: "utf8", mode: 0o755 });
  const readState = (): z.infer<typeof QueueStateFileSchema> => parseJson(readFileSync(statePath, "utf8"), QueueStateFileSchema);
  const calls = (): readonly (readonly string[])[] => {
    const logPath = join(dir, "argv.jsonl");
    if (!existsSync(logPath)) return [];
    return readFileSync(logPath, "utf8").split("\n").filter((line) => line.length > 0).map((line) => parseJson(line, ArgvLineSchema));
  };
  const graphqlQuery = (argv: readonly string[]): string => {
    const idx = argv.findIndex((arg) => arg.startsWith("query="));
    return idx >= 0 ? (argv[idx] ?? "") : "";
  };
  return {
    command,
    replan: () => undefined,
    mergeCalls: () => calls().filter((argv) => argv[0] === "pr" && argv[1] === "merge"),
    graphqlCallCount: () => calls().filter((argv) => argv[0] === "api" && argv.includes("graphql")).length,
    entries: () => readState().entries,
    cancelledRuns: () => readState().cancelledRuns,
    dequeueCalls: () => calls().filter((argv) => argv[0] === "api" && argv.includes("graphql") && graphqlQuery(argv).includes("dequeuePullRequest")),
    enqueueCalls: () => calls().filter((argv) => argv[0] === "api" && argv.includes("graphql") && graphqlQuery(argv).includes("enqueuePullRequest")),
    mutateEntries: (fn) => {
      const current = readState();
      const updated = fn([...current.entries]).map((entry, idx) => ({ ...entry, position: idx + 1 }));
      writeState({ ...current, entries: updated });
    },
    track: async (call) => {
      inFlight.add(call);
      try {
        return await call;
      } finally {
        inFlight.delete(call);
      }
    },
  };
}

/**
 * 假 gh 外面再套一层，由 `body` 决定回什么。`body` 里拿得到：fs、args、run()（照原样跑里面那个假 gh）、answer(结果)、
 * seen(名字)（这是第几次，从 0 数）。记号只追加、只看大小，不会读到写了一半的。
 */
export function wrapGh(github: FakeGithub, body: readonly string[]): string {
  const wrapped = `${github.command}-wrapped`;
  writeFileSync(wrapped, [
    `#!${process.execPath}`,
    `const { spawnSync } = require("node:child_process");`,
    `const fs = require("node:fs");`,
    `const args = process.argv.slice(2);`,
    `const run = () => spawnSync(${JSON.stringify(github.command)}, args, { encoding: "utf8" });`,
    `const answer = (res) => { process.stdout.write(res.stdout); process.stderr.write(res.stderr); process.exitCode = res.status; };`,
    `const seen = (name) => { const mark = __filename + "." + name; const n = fs.existsSync(mark) ? fs.statSync(mark).size : 0; fs.appendFileSync(mark, "x"); return n; };`,
    `const reply = () => { ${body.join("\n")} };`,
    `reply();`,
  ].join("\n"), { encoding: "utf8", mode: 0o755 });
  return wrapped;
}
