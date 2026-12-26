// 改 PR 正文的测试共用：假 GitHub 里除了 PR 现在的正文，还有最新一遍 ci 开跑时认的是哪份正文。
// 那一遍各任务的结果按 evaluatePrPolicy 推出来，走 GitHub 的 /actions/runs/<id>/jobs 接口查得到。
import {
  evaluatePrPolicy,
  extractClosingIssueNumbers,
  type LinkedIssueRecord,
} from "../pr-policy/policy.ts";
import { FakeGitHub, PR, makeRun } from "./fake-github-actions-test-fixture.ts";
import type { GitHubApiClientOptions } from "./github-api.ts";

const REPO = { owner: "o", repo: "r" } as const;
export const CI_RUN_ID = 4001;

interface FakeIssue {
  readonly labels: readonly string[];
  readonly state?: "open" | "closed";
}

const ISSUES: ReadonlyMap<number, FakeIssue> = new Map<number, FakeIssue>([
  [5, { labels: ["bug"], state: "closed" }],
  [10, { labels: ["ready-for-agent"] }],
  [11, { labels: ["ready-for-agent"] }],
  [12, { labels: ["bug"] }],
  [13, { labels: ["check-adjustment"] }],
]);

export interface RecognizedKinds {
  readonly ok: boolean;
  readonly mode: string;
  readonly isBug: boolean;
}

function readIssue(number: number): LinkedIssueRecord {
  const issue = ISSUES.get(number);
  if (issue === undefined) return { kind: "not_found", number };
  return {
    kind: "issue",
    number,
    state: issue.state ?? "open",
    title: `工单 ${String(number)}`,
    labels: issue.labels,
  };
}

/** ci 的 pr-guard 看到这份正文会认成什么；改动的文件都不受保护。 */
export function recognize(body: string): RecognizedKinds {
  const { ok, mode, isBug } = evaluatePrPolicy({
    linkedIssues: extractClosingIssueNumbers(body, REPO).map(readIssue),
    changedFiles: [],
    packageJsonDiffs: new Map(),
    prMerged: false,
  });
  return { ok, mode, isBug };
}

function ciJobs({ ok, mode, isBug }: RecognizedKinds): readonly unknown[] {
  const passed = ok ? "success" : "failure";
  const skippedUnless = (ran: boolean): string => (ran ? "success" : "skipped");
  const job = (name: string, conclusion: string, steps: readonly unknown[] = []): unknown => ({
    id: CI_RUN_ID * 10 + name.length,
    run_id: CI_RUN_ID,
    run_attempt: 1,
    name,
    status: "completed",
    conclusion,
    steps,
  });
  const step = (name: string, conclusion: string): unknown => ({ name, status: "completed", conclusion });
  return [
    job("pr-guard", passed),
    job("static", passed, [
      step("Evaluate PR linked issues and protected files", passed),
      step("Apply base branch check configs and tools for normal PR", skippedUnless(ok && mode === "normal")),
    ]),
    job("bug-regression", skippedUnless(ok && isBug)),
    job("check", passed),
  ];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

export interface PrEditCiState {
  readonly github: FakeGitHub;
  readonly client: GitHubApiClientOptions;
}

export function prEditCiState(params: {
  /** 最新一遍 ci 开跑时 PR 的正文。 */
  readonly bodyWhenCiRan: string;
  readonly bodyNow: string;
  /** 路径里带这一段的读取一律回 502。 */
  readonly unreadable?: string;
}): PrEditCiState {
  const recognized = recognize(params.bodyWhenCiRan);
  const github = new FakeGitHub(
    makeRun({
      id: CI_RUN_ID,
      workflow: "ci.yml",
      status: "completed",
      conclusion: recognized.ok ? "success" : "failure",
    }),
  );
  const answer = (path: string): Response | null => {
    if (params.unreadable !== undefined && path.includes(params.unreadable)) {
      return json({ message: "Server Error" }, 502);
    }
    if (path.startsWith("/rules/branches/")) {
      return json([{ type: "merge_queue", parameters: { grouping_strategy: "ALLGREEN" } }]);
    }
    if (path === `/pulls/${String(PR)}`) {
      return json({
        number: PR,
        body: params.bodyNow,
        merged: false,
        state: "open",
        changed_files: 1,
        base: { sha: "1111111", ref: "main" },
        head: { sha: github.headSha, ref: "feat/x" },
      });
    }
    if (path === `/pulls/${String(PR)}/files`) {
      return json([{ filename: "apps/server/src/example.ts", status: "modified" }]);
    }
    if (/^\/actions\/runs\/\d+(?:\/attempts\/\d+)?\/jobs$/u.test(path)) {
      const jobs = ciJobs(recognized);
      return json({ total_count: jobs.length, jobs });
    }
    const issueNumber = /^\/issues\/(\d+)$/u.exec(path)?.[1];
    if (issueNumber === undefined) return null;
    const issue = readIssue(Number(issueNumber));
    if (issue.kind !== "issue") return json({ message: "Not Found" }, 404);
    return json({ ...issue, labels: issue.labels.map((name) => ({ name })) });
  };
  const client: GitHubApiClientOptions = {
    repo: REPO,
    token: "test-token",
    fetchImpl: (input, init) => {
      const path = new URL(input).pathname.replace(/^\/repos\/[^/]+\/[^/]+/u, "");
      const answered = init?.method === "POST" ? null : answer(path);
      return answered === null ? github.fetchImpl(input, init) : Promise.resolve(answered);
    },
  };
  return { github, client };
}
