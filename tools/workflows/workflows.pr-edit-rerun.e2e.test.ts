// #1606 验收测试：改 PR 标题或正文不重跑整套检查、不掐掉正在跑的那遍；
// 只有关联工单变化导致「是不是 bug 单」或「是不是检查调整单」变化时才重跑整套，
// 失败时在 PR 上留言说明怎么手动重跑；草稿转正式照旧自动跑全套，且合并队列守卫拦得住违规换单。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  FakeGitHub,
  PR,
  makeRun,
} from "../ci-guards/github/fake-github-actions-test-fixture.ts";
import type { GitHubApiClientOptions } from "../ci-guards/github/github-api.ts";
import { sync } from "../ci-guards/github/label-sync-test-fixture.ts";
import { evaluateMergeGroupViaApi } from "../ci-guards/pr-policy/merge-group-guard.ts";
import {
  checkJobIds,
  runGate,
  simulateWorkflow,
  type NeedResult,
} from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { requiredResult } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";
import {
  REPO_ROOT,
  loadCi,
  needsOf,
  type CiWorkflow,
} from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";

const WORKFLOWS_DIR = join(REPO_ROOT, ".github/workflows");
const ADR_0031_PATH = join(REPO_ROOT, "docs/adr/0031-merge-queue-speedup.md");
const GITHUB_GUARDS_DIR = join(REPO_ROOT, "tools/ci-guards/github");
const MAIN_BASE = "refs/heads/main";
const ALLGREEN_RULE = {
  type: "merge_queue",
  parameters: { merge_method: "REBASE", grouping_strategy: "ALLGREEN" },
};

const PullRequestEventSchema = z.object({
  types: z.array(z.string()).optional(),
});
const PermissionsSchema = z.record(z.string(), z.string());
const StepSchema = z.object({
  name: z.string().optional(),
  run: z.string().optional(),
});
const JobSchema = z.object({
  if: z.string().optional(),
  permissions: PermissionsSchema.optional(),
  steps: z.array(StepSchema).default([]),
});
const ConcurrencySchema = z.object({
  group: z.string(),
  "cancel-in-progress": z.union([z.boolean(), z.string()]).optional(),
});
const WorkflowSchema = z.object({
  name: z.string().optional(),
  on: z
    .object({
      pull_request: PullRequestEventSchema.nullable().optional(),
      pull_request_target: PullRequestEventSchema.nullable().optional(),
      merge_group: z.unknown().optional(),
    })
    .optional(),
  permissions: PermissionsSchema.optional(),
  concurrency: ConcurrencySchema.optional(),
  jobs: z.record(z.string(), JobSchema).default({}),
});

type ParsedWorkflow = z.infer<typeof WorkflowSchema>;

interface LoadedWorkflow {
  readonly file: string;
  readonly raw: string;
  readonly parsed: ParsedWorkflow;
}

function loadAllWorkflows(): readonly LoadedWorkflow[] {
  return readdirSync(WORKFLOWS_DIR)
    .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
    .sort()
    .map((file) => {
      const raw = readFileSync(join(WORKFLOWS_DIR, file), "utf8");
      return { file, raw, parsed: WorkflowSchema.parse(parseYaml(raw)) };
    });
}

function pullRequestTypesOf(workflow: ParsedWorkflow): readonly string[] {
  return [
    ...(workflow.on?.pull_request?.types ?? []),
    ...(workflow.on?.pull_request_target?.types ?? []),
  ];
}

function ciListensToEdited(ci: CiWorkflow): boolean {
  const parsed = WorkflowSchema.parse(ci.root);
  return (parsed.on?.pull_request?.types ?? []).includes("edited");
}

function effectivePermissions(
  workflow: ParsedWorkflow,
  job: z.infer<typeof JobSchema>,
): Readonly<Record<string, string>> {
  return job.permissions ?? workflow.permissions ?? {};
}

function workflowsListeningToEdited(): readonly LoadedWorkflow[] {
  return loadAllWorkflows().filter((item) =>
    pullRequestTypesOf(item.parsed).includes("edited"),
  );
}

function referencesSharedRerunLogic(scriptText: string): boolean {
  if (scriptText.includes("check-issue-label-sync.ts")) return true;
  if (scriptText.includes("rerun-after-label-change.ts")) return true;
  if (scriptText.includes("label-sync-comment.ts")) return true;
  const match = /tools\/ci-guards\/github\/([\w.-]+\.ts)/u.exec(scriptText);
  if (match?.[1] === undefined) return false;
  const source = readFileSync(join(GITHUB_GUARDS_DIR, match[1]), "utf8");
  return (
    source.includes("rerun-after-label-change.ts") ||
    source.includes("label-sync-comment.ts")
  );
}

function findEditedRerunJob(): {
  readonly file: string;
  readonly permissions: Readonly<Record<string, string>>;
  readonly runs: string;
} | null {
  for (const item of workflowsListeningToEdited()) {
    for (const job of Object.values(item.parsed.jobs)) {
      const perms = effectivePermissions(item.parsed, job);
      const runs = job.steps.map((step) => step.run ?? "").join("\n");
      if (perms["actions"] === "write" && runs.includes("tools/ci-guards/github/")) {
        return { file: item.file, permissions: perms, runs };
      }
    }
  }
  return null;
}

function draftFailureOutput(ci: CiWorkflow): string {
  const checkId = checkJobIds(ci)[0] ?? "";
  const upstream = needsOf(ci.jobs[checkId]);
  const results: Readonly<Record<string, NeedResult>> = Object.fromEntries(
    upstream.map((id) => [id, requiredResult("pr-draft", id)]),
  );
  return runGate(ci, "pr-draft", results).output;
}

function createMergeGroupClient(params: {
  readonly prNumber: number;
  readonly body: string;
  readonly issues: readonly {
    readonly number: number;
    readonly labels: readonly string[];
  }[];
  readonly files?: readonly {
    readonly filename: string;
    readonly status: string;
  }[];
}): GitHubApiClientOptions {
  const files = params.files ?? [
    { filename: "apps/server/src/example.ts", status: "modified" },
  ];
  const issueMap = new Map(params.issues.map((item) => [item.number, item]));
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  return {
    repo: { owner: "ng-technology-llc", repo: "orca-board" },
    token: "test-token",
    fetchImpl: (url) => {
      if (url.includes("/rules/branches/")) return Promise.resolve(json([ALLGREEN_RULE]));
      if (url.endsWith(`/pulls/${String(params.prNumber)}`)) {
        return Promise.resolve(
          json({
            number: params.prNumber,
            body: params.body,
            merged: false,
            changed_files: files.length,
            base: { sha: "1111111", ref: "main" },
            head: { sha: "head1234", ref: "feat/1606" },
          }),
        );
      }
      if (url.includes("/files?")) return Promise.resolve(json(files));
      const issueMatch = /\/issues\/(\d+)$/u.exec(url);
      const issue = issueMatch?.[1] === undefined ? undefined : issueMap.get(Number(issueMatch[1]));
      if (issue !== undefined) {
        return Promise.resolve(
          json({
            number: issue.number,
            state: "open",
            title: `工单 ${String(issue.number)}`,
            labels: issue.labels.map((name) => ({ name })),
          }),
        );
      }
      return Promise.resolve(json({ message: `Unexpected URL: ${url}` }));
    },
  };
}

function ciProtectsInProgressOnEdited(ci: CiWorkflow): boolean {
  if (!ciListensToEdited(ci)) return true;
  const parsed = WorkflowSchema.parse(ci.root);
  const cancelExpr = String(parsed.concurrency?.["cancel-in-progress"] ?? "");
  const groupExpr = parsed.concurrency?.group ?? "";
  return cancelExpr.includes("edited") || groupExpr.includes("github.event.action");
}

function editedRerunIsWired(ci: CiWorkflow): boolean {
  if (ciListensToEdited(ci)) return ciProtectsInProgressOnEdited(ci);
  const job = findEditedRerunJob();
  return job !== null && referencesSharedRerunLogic(job.runs);
}

describe("#1606 行为 1：只改 PR 标题或正文不重跑整套、不掐正在跑的那遍", () => {
  it("ci.yml 不得因无关的 edited 事件掐掉正在跑的 PR 检查，也不得让测试全跑", () => {
    expect(
      ciProtectsInProgressOnEdited(loadCi()),
      "ci.yml 仍听 edited 且对所有 pull_request 共享并发组并无条件 cancel-in-progress，改标题/正文会掐掉正在跑的那遍",
    ).toBe(true);
  });
});

describe("#1606 行为 2 & 3：换关联工单导致标签类型变化时复用现有机制重跑，失败必留言", () => {
  it("存在监听 PR edited 并复用 rerun-after-label-change / check-issue-label-sync 重跑的工作流", () => {
    expect(
      editedRerunIsWired(loadCi()),
      "ci.yml 不再听 edited 后，必须有另一个工作流监听 edited、带 actions: write 并复用现有重跑脚本；若由 ci.yml 自己听 edited，则必须避免取消正在跑的那遍",
    ).toBe(true);
  });

  it("监听 PR edited 的重跑工作流具备留言权限并复用失败留言逻辑，不静悄悄留着旧结果", () => {
    const job = findEditedRerunJob();
    expect(
      job,
      "缺少监听 PR edited 并在重跑失败时留言的工作流",
    ).not.toBeNull();
    const canComment =
      job?.permissions["pull-requests"] === "write" ||
      job?.permissions["issues"] === "write";
    expect(canComment, "重跑工作流必须拥有 pull-requests: write 或 issues: write 才能在 PR 上留言").toBe(true);
    expect(referencesSharedRerunLogic(job?.runs ?? "")).toBe(true);
  });

  it("复用现有夹具守住现状：重跑被拒时在 PR 上留言并附带 gh run rerun 命令", async () => {
    const run = makeRun({ id: 2001, workflow: "ci.yml" });
    const github = new FakeGitHub(run);
    github.refuseRerun = true;

    const outcome = await sync(github);

    expect(outcome.ok).toBe(false);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.target).toBe(PR);
    expect(github.comments[0]?.body).toContain("gh run rerun 2001");
  });
});

describe("#1606 行为 4：草稿转正式照旧跑全套，且提示文案不再写「改一下标题」", () => {
  it("守住现状：ready_for_review 仍会触发与正式 PR 完全一致的全套检查", () => {
    const ci = loadCi();
    const types = WorkflowSchema.parse(ci.root).on?.pull_request?.types ?? [];
    expect(types).toContain("ready_for_review");
    expect(simulateWorkflow(ci, "pr-ready")).toEqual(simulateWorkflow(ci, "pr-normal"));
  });

  it("ci.yml 的草稿判红提示不再写「改一下标题」", () => {
    const output = draftFailureOutput(loadCi());
    expect(output).not.toContain("改一下标题");
  });

  it("docs/adr/0031-merge-queue-speedup.md 不再写「改一下标题」", () => {
    const adr = readFileSync(ADR_0031_PATH, "utf8");
    expect(adr).not.toContain("改一下标题");
  });
});

describe("#1606 行为 5：关联工单换了且旧绿结果还在时，合并队列守卫拦得住", () => {
  it("守住现状：merge-group-guard.yml 监听 merge_group 并调用 evaluate-merge-group", () => {
    const guard = loadAllWorkflows().find((item) => item.file === "merge-group-guard.yml");
    expect(guard).toBeDefined();
    expect(guard?.parsed.on?.merge_group).not.toBeUndefined();
    const runs = Object.values(guard?.parsed.jobs ?? {})
      .flatMap((job) => job.steps)
      .map((step) => step.run ?? "")
      .join("\n");
    expect(runs).toContain("evaluate-merge-group");
  });

  it("守住现状：去掉关联工单、混提 check-adjustment、或普通单改受保护文件时 merge_group 判红", async () => {
    const missingIssue = await evaluateMergeGroupViaApi({
      client: createMergeGroupClient({ prNumber: 801, body: "只是改了正文", issues: [] }),
      headRef: "refs/heads/gh-readonly-queue/main/pr-801-abcdef0",
      baseRef: MAIN_BASE,
    });
    expect(missingIssue.ok).toBe(false);

    const mixedAdjustment = await evaluateMergeGroupViaApi({
      client: createMergeGroupClient({
        prNumber: 802,
        body: "Closes #10\nCloses #11",
        issues: [
          { number: 10, labels: ["check-adjustment"] },
          { number: 11, labels: ["ready-for-agent"] },
        ],
      }),
      headRef: "refs/heads/gh-readonly-queue/main/pr-802-abcdef0",
      baseRef: MAIN_BASE,
    });
    expect(mixedAdjustment.ok).toBe(false);

    const protectedEdit = await evaluateMergeGroupViaApi({
      client: createMergeGroupClient({
        prNumber: 803,
        body: "Closes #12",
        issues: [{ number: 12, labels: ["ready-for-agent"] }],
        files: [{ filename: ".github/workflows/ci.yml", status: "modified" }],
      }),
      headRef: "refs/heads/gh-readonly-queue/main/pr-803-abcdef0",
      baseRef: MAIN_BASE,
    });
    expect(protectedEdit.ok).toBe(false);
  });
});
