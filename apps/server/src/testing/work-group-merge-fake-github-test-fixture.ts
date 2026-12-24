// 合并测试用的假 GitHub：一个可执行的假 `gh`（子进程），接到的参数逐行记进日志，按「剧本」回包：
// - `gh api graphql`：还没有成功的 `gh pr merge` 之前按 beforeMerge 顺序回；成功合过一次之后改按 afterMerge 顺序回；
//   两张表都是最后一条一直重复。回包形状用 graphqlReply（GitHub GraphQL 原字段名）。
// - `gh pr merge`：按 merge 回（默认退出 0）；退出 0 就记为「已合过」。
// - `gh pr checks`（可带 --required）和 REST 查分支提交（pulls/N/commits、compare/…）：照最近回过的那条 graphql 内容回，
//   不占剧本。
// - 其他调用一律退出 1。
// 测试中途可以 replan() 换剧本（「已合过」默认保留，两张表都从头读），用来模拟 GitHub 上 PR 状态变化。
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { createGithubMergeAdapter, type GithubMergeAdapter } from "../adapters/github-merge.ts";
import {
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
export function adapterFor(github: FakeGithub): GithubMergeAdapter {
  const adapter = createGithubMergeAdapter({ ghCommand: github.command, timeoutMs: 4_000, sleep: () => Promise.resolve() });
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
