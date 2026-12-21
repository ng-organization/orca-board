// #1105 验收测试用：一个场景 = 一台假 GitHub + 若干次合并队列失败 run，
// 用真实子进程跑 node tools/ci-guards/flaky-ledger/record-merge-queue-flaky.ts（--now 固定时间），
// 再从假 GitHub 的内存数据里看台账工单、自动开的单和评论。
import { resolve } from "node:path";
import { buildFakeGitHubToken, spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { startFakeGitHub, type FakeGitHub } from "./flaky-ledger.fake-github.integration-helper.ts";
import { HUMAN_LOGIN, type FakeIssue, type FakeRun } from "./flaky-ledger.fake-github-state.integration-helper.ts";
import { githubLogText, mergeQueueJobs } from "./flaky-ledger.log-fixtures.integration-helper.ts";

export const REPO = "acme-test/flaky-fixture";
export const LEDGER_TITLE = "偶发失败台账：合并队列（自动维护）";
const FLAKY_TITLE_PREFIX = "偶发失败：";
export const T0 = Date.parse("2026-11-02T12:00:00.000Z");
export const DAY_MS = 86_400_000;

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI_PATH = resolve(import.meta.dirname, "record-merge-queue-flaky.ts");

interface RunSpec {
  readonly id: number;
  readonly pr: number;
  readonly atMs: number;
  readonly failing: Readonly<Record<string, readonly string[]>>;
}

interface IssueSeed {
  readonly title: string;
  readonly body: string;
  readonly createdAtMs: number;
  readonly closedAtMs?: number;
  readonly comments?: readonly string[];
}

export interface LedgerScenario {
  readonly gh: FakeGitHub;
  readonly addRun: (spec: RunSpec) => FakeRun;
  readonly record: (runId: number, atMs: number, extraArgs?: readonly string[]) => Promise<void>;
  readonly seedIssue: (seed: IssueSeed) => FakeIssue;
  readonly flakyIssues: () => readonly FakeIssue[];
  readonly ledgerIssues: () => readonly FakeIssue[];
  readonly ledgerCommentsText: () => string;
  readonly mentionsPr: (text: string, pr: number) => boolean;
  readonly diag: () => string;
}

function buildCliEnv(token: string, apiBase: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GITHUB_") && !key.startsWith("GH_")) env[key] = value;
  }
  return { ...env, GITHUB_TOKEN: token, GITHUB_API_URL: apiBase };
}

function addRunTo(gh: FakeGitHub, spec: RunSpec): FakeRun {
  const createdMs = spec.atMs - 30 * 60_000;
  const headSha = spec.id.toString(16).padStart(40, "c");
  const run: FakeRun = {
    id: spec.id,
    prNumber: spec.pr,
    headBranch: `gh-readonly-queue/main/pr-${String(spec.pr)}-${"b".repeat(40)}`,
    headSha,
    createdAt: new Date(createdMs).toISOString(),
    updatedAt: new Date(spec.atMs - 2 * 60_000).toISOString(),
    jobs: mergeQueueJobs(spec.failing).map((job, idx) => ({
      id: spec.id * 100 + idx,
      name: job.name,
      conclusion: job.conclusion,
      log: githubLogText(job.lines, createdMs + idx * 60_000),
    })),
  };
  gh.state.runs.set(run.id, run);
  return run;
}

function seedIssueInto(gh: FakeGitHub, seed: IssueSeed): FakeIssue {
  const createdAt = new Date(seed.createdAtMs).toISOString();
  const closedAt = seed.closedAtMs === undefined ? null : new Date(seed.closedAtMs).toISOString();
  const issue: FakeIssue = {
    number: gh.state.nextIssueNumber++,
    title: seed.title,
    body: seed.body,
    state: closedAt === null ? "open" : "closed",
    labels: ["ready-for-agent"],
    createdAt,
    updatedAt: closedAt ?? createdAt,
    closedAt,
    author: HUMAN_LOGIN,
    comments: (seed.comments ?? []).map((body, idx) => ({
      id: 10_000 + gh.state.nextIssueNumber * 10 + idx,
      body,
      createdAt,
      updatedAt: createdAt,
      author: HUMAN_LOGIN,
    })),
  };
  gh.state.issues.push(issue);
  return issue;
}

export async function createLedgerScenario(): Promise<LedgerScenario> {
  const token = buildFakeGitHubToken();
  const gh = await startFakeGitHub(REPO, token);
  let lastOutput = "";
  const record = async (runId: number, atMs: number, extraArgs: readonly string[] = []): Promise<void> => {
    gh.state.nowMs = atMs;
    const args = [
      CLI_PATH, "--run-id", String(runId), "--repo", REPO, "--api-base", gh.baseUrl,
      "--now", new Date(atMs).toISOString(), ...extraArgs,
    ];
    const res = await spawnCommand({ bin: process.execPath, args, cwd: REPO_ROOT, env: buildCliEnv(token, gh.baseUrl) });
    lastOutput = `exit=${String(res.code)}\nstdout:\n${res.stdout.slice(-1500)}\nstderr:\n${res.stderr.slice(-1500)}`;
    if (res.code !== 0) {
      throw new Error(`记账程序处理 run ${String(runId)} 失败：\n${lastOutput}\n假 GitHub 未认出的请求：${gh.state.unhandled.join("; ")}`);
    }
  };
  const ledgerIssues = (): readonly FakeIssue[] => gh.state.issues.filter((i) => i.title === LEDGER_TITLE);
  return {
    gh,
    addRun: (spec) => addRunTo(gh, spec),
    record,
    seedIssue: (seed) => seedIssueInto(gh, seed),
    flakyIssues: () => gh.state.issues.filter((i) => i.title.startsWith(FLAKY_TITLE_PREFIX)),
    ledgerIssues,
    ledgerCommentsText: () => ledgerIssues().flatMap((i) => i.comments.map((c) => c.body)).join("\n"),
    mentionsPr: (text, pr) => {
      let stripped = text;
      for (const run of gh.state.runs.values()) {
        stripped = stripped.replaceAll(run.headBranch, " ").replaceAll(run.headSha, " ");
      }
      return new RegExp(`(?<!\\d)${String(pr)}(?!\\d)`, "u").test(stripped);
    },
    diag: () => `${lastOutput}\n假 GitHub 未认出的请求：${gh.state.unhandled.join("; ")}`,
  };
}
