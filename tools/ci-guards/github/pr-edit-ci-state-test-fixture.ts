// 改 PR 正文的测试共用：假 GitHub 里除了 PR 现在的正文，还有最新一遍 ci 开跑时认的是哪份正文。
// 那一遍各任务的结果按 evaluatePrPolicy 推出来，走 GitHub 的 /actions/runs/<id>/jobs 接口查得到。
import {
  evaluatePrPolicy,
  extractClosingIssueNumbers,
  type LinkedIssueRecord,
} from "../pr-policy/policy.ts";
import { syncPrEditToCi } from "./check-pr-edit-sync.ts";
import { FakeGitHub, LABEL_AT_MS, PR, iso, makeRun } from "./fake-github-actions-test-fixture.ts";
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

const PLAIN_FILE = "apps/server/src/example.ts";

/** ci 的 pr-guard 看到这份正文会认成什么；不写文件就是改了一个不受保护的。 */
export function recognize(body: string, changedFile: string = PLAIN_FILE): RecognizedKinds {
  const { ok, mode, isBug } = evaluatePrPolicy({
    linkedIssues: extractClosingIssueNumbers(body, REPO).map(readIssue),
    changedFiles: [{ path: changedFile, status: "modified" }],
    packageJsonDiffs: new Map(),
    prMerged: false,
  });
  return { ok, mode, isBug };
}

/**
 * 最新一遍 ci 走到哪了。judging：刚开跑，pr-guard 还没判完，后面的任务还没建出来；
 * testing：认完了，测试（bug 单还有回归检查）正在跑；ended：全跑完了。
 */
export type CiStage = "judging" | "testing" | "ended";

/** 程序靠这几个名字认 ci 开跑时认成了什么，要跟 ci.yml 里的一字不差。 */
export const CI_NAMES = {
  guard: "pr-guard",
  regression: "bug-regression",
  static: "static",
  normalStep: "Apply base branch check configs and tools for normal PR",
} as const;

function ciJobs(
  { ok, mode, isBug }: RecognizedKinds,
  stage: CiStage,
  draft: boolean,
  staticBrokeEarly: boolean,
): readonly unknown[] {
  const passed = ok ? "success" : "failure";
  const skippedUnless = (ran: boolean): string => (ran ? "success" : "skipped");
  const job = (name: string, conclusion: string | null, steps: readonly unknown[] = []): unknown => ({
    id: CI_RUN_ID * 10 + name.length,
    run_id: CI_RUN_ID,
    run_attempt: 1,
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    steps,
  });
  if (stage === "judging") return [job(CI_NAMES.guard, null), job(CI_NAMES.static, null)];
  const whenEnded = (conclusion: string): string | null => (stage === "ended" ? conclusion : null);
  const step = (name: string, conclusion: string): unknown => ({ name, status: "completed", conclusion });
  return [
    job(CI_NAMES.guard, passed),
    job(CI_NAMES.static, whenEnded(staticBrokeEarly ? "failure" : passed), [
      step("Evaluate PR linked issues and protected files", staticBrokeEarly ? "skipped" : passed),
      step(CI_NAMES.normalStep, skippedUnless(ok && mode === "normal" && !staticBrokeEarly)),
    ]),
    job(CI_NAMES.regression, ok && isBug && !draft ? whenEnded("success") : "skipped"),
    ...(stage === "ended" ? [job("check", draft ? "failure" : passed)] : []),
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
  /** 改正文那一刻 ci 走到哪了，不写就是跑完了。judging 过 30 秒判完；测试要跑很久，等不到它完。 */
  readonly stage?: CiStage;
  readonly draft?: boolean;
  readonly changedFile?: string;
  /** static 装依赖就挂了，没走到认工单那步，后面的步骤全跳过。 */
  readonly staticBrokeEarly?: boolean;
}): PrEditCiState {
  const changedFile = params.changedFile ?? PLAIN_FILE;
  const draft = params.draft ?? false;
  const recognized = recognize(params.bodyWhenCiRan, changedFile);
  let stage = params.stage ?? "ended";
  const github = new FakeGitHub(
    makeRun({
      id: CI_RUN_ID,
      workflow: "ci.yml",
      ...(stage === "ended"
        ? { status: "completed", conclusion: recognized.ok && !draft ? "success" : "failure" }
        : { status: "in_progress" }),
    }),
  );
  if (stage === "judging") {
    github.after(30_000, () => {
      stage = "testing";
    });
  }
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
        draft,
        changed_files: 1,
        base: { sha: "1111111", ref: "main" },
        head: { sha: github.headSha, ref: "feat/x" },
      });
    }
    if (path === `/pulls/${String(PR)}/files`) {
      return json([{ filename: changedFile, status: "modified" }]);
    }
    if (/^\/actions\/runs\/\d+(?:\/attempts\/\d+)?\/jobs$/u.test(path)) {
      const jobs = ciJobs(recognized, stage, draft, params.staticBrokeEarly ?? false);
      return json({ total_count: jobs.length, jobs });
    }
    if (path === `/issues/${String(PR)}/comments`) {
      return json(github.comments.map(({ body }) => ({ body, user: { login: "github-actions[bot]" } })));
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

/** 处理一次正文编辑。直接抛错也算没重跑成，留没留言由各条测试看假 GitHub。 */
export async function handleBodyEdit(
  { client, github }: PrEditCiState,
  previousBody: string,
  editedAtMs = LABEL_AT_MS,
): Promise<void> {
  const params = {
    client,
    prNumber: PR,
    editedAt: iso(editedAtMs),
    hasBodyChange: true,
    previousBody,
    waitOptions: { now: github.now, sleep: github.sleep },
  };
  await Promise.allSettled([syncPrEditToCi(params)]);
}
