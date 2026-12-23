// #1104 验收预写：验收标准 1（.github/workflows/merge-queue-cancel-stale.yml 的触发、执行条件、最小权限、只检出主干、
// 第三方 action 钉 40 位 SHA、evaluateWorkflowFilePolicies 与 check:workflows 同款检查含 actionlint 零违规）、
// 验收标准 3 在工作流里的接线（merge_group 下 --current-run-id 接本次 run id、--protect-sha 接合并组 head_sha）、
// 验收标准 5（package.json 的全仓 check 不放松、测试与检查配置不为本目录开例外、本目录有紧邻单元测试）。
// 只读真仓库文件，按 GitHub 公开的事件字段求值 if / ${{ }}；调用 CLI 的步骤按「run 里出现 cancel-stale-runs.ts，
// 或调用的 package.json 脚本里出现它」认。
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { checkWorkflows } from "../../workflows/check-workflows.ts";
import { evaluateExpression, isTruthy, toText } from "../../workflows/merge-queue-expression.acceptance.integration-helper.ts";
import { evaluateWorkflowFilePolicies } from "../../workflows/policy.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const WORKFLOW_PATH = ".github/workflows/merge-queue-cancel-stale.yml";
const CLI_FILE_NAME = "cancel-stale-runs.ts";
const REPO_SLUG = "example-org/orca-board";
const RUN_ID = "424242";
const MERGE_GROUP_HEAD_SHA = "2".repeat(40);
const MAIN_SHA = "3".repeat(40);
const FAILED_GROUP_SHA = "4".repeat(40);
const PINNED_USES_RE = /^[^/\s@]+\/[^\s@]+@[0-9a-f]{40}$/u;
const CHECKOUT_RE = /^actions\/checkout@/iu;
const MAIN_REFS: ReadonlySet<string> = new Set(["main", "refs/heads/main"]);
const MAIN_OR_DEFAULT_REFS: ReadonlySet<string> = new Set(["", "main", "refs/heads/main"]);
const SWITCH_CHECKOUT_RE = /\bgit\s+(?:checkout|switch|worktree|restore|reset)\b|\bgh\s+pr\s+checkout\b/u;
const LEVELS: Readonly<Record<string, number>> = { none: 0, read: 1, write: 2 };
const TOP_PERMISSIONS: Readonly<Record<string, string>> = { contents: "read", actions: "write", "pull-requests": "read" };

const Scalar = z.union([z.string(), z.number(), z.boolean()]);
const Cond = z.union([z.string(), z.number(), z.boolean()]).optional();
const EnvSchema = z.record(z.string(), Scalar).optional();
const StepSchema = z.object({
  if: Cond,
  uses: z.string().optional(),
  run: z.string().optional(),
  with: z.record(z.string(), Scalar).optional(),
  env: EnvSchema,
});
const JobSchema = z.object({
  if: Cond,
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  uses: z.string().optional(),
  permissions: z.unknown().optional(),
  env: EnvSchema,
  steps: z.array(StepSchema).default([]),
});
const WorkflowSchema = z.object({
  on: z.record(z.string(), z.unknown()),
  permissions: z.unknown(),
  env: EnvSchema,
  jobs: z.record(z.string(), JobSchema),
});
const PackageJsonSchema = z.object({ scripts: z.record(z.string(), z.string()) });
type Workflow = z.infer<typeof WorkflowSchema>;
type Job = z.infer<typeof JobSchema>;
type Step = z.infer<typeof StepSchema>;
type Ctx = Readonly<Record<string, unknown>>;

function loadWorkflow(): { readonly content: string; readonly wf: Workflow } {
  const content = readFileSync(join(REPO_ROOT, WORKFLOW_PATH), "utf8");
  return { content, wf: WorkflowSchema.parse(parseYaml(content)) };
}

function readPackageScripts(): Readonly<Record<string, string>> {
  return parseJson(readFileSync(join(REPO_ROOT, "package.json"), "utf8"), PackageJsonSchema).scripts;
}

function makeContext(eventName: string, event: Ctx, sha: string, ref: string): Ctx {
  return {
    github: {
      event_name: eventName,
      event: { ...event, repository: { full_name: REPO_SLUG, default_branch: "main" } },
      sha,
      ref,
      ref_name: ref.replace(/^refs\/heads\//u, ""),
      run_id: RUN_ID,
      run_attempt: "1",
      repository: REPO_SLUG,
      repository_owner: "example-org",
      workflow: "merge-queue-cancel-stale",
      token: "acceptance-fake-token",
      base_ref: "",
      head_ref: "",
    },
    secrets: { GITHUB_TOKEN: "acceptance-fake-token" },
    runner: { os: "Linux", arch: "X64", temp: "/tmp/runner-temp" },
    job: { status: "success" },
    env: {},
    vars: {},
    inputs: {},
    needs: {},
    steps: {},
    matrix: {},
    strategy: {},
  };
}

const MERGE_GROUP_REF = `refs/heads/gh-readonly-queue/main/pr-7-${MERGE_GROUP_HEAD_SHA}`;
const MERGE_GROUP_CTX = makeContext(
  "merge_group",
  {
    action: "checks_requested",
    merge_group: {
      head_sha: MERGE_GROUP_HEAD_SHA,
      head_ref: MERGE_GROUP_REF,
      base_sha: MAIN_SHA,
      base_ref: "refs/heads/main",
      head_commit: { id: MERGE_GROUP_HEAD_SHA, tree_id: MERGE_GROUP_HEAD_SHA },
    },
  },
  MERGE_GROUP_HEAD_SHA,
  MERGE_GROUP_REF,
);
const DISPATCH_CTX = makeContext("workflow_dispatch", { inputs: {}, ref: "refs/heads/main" }, MAIN_SHA, "refs/heads/main");

function workflowRunCtx(event: string, conclusion: string): Ctx {
  const workflowRun = {
    id: 777,
    name: "ci",
    path: ".github/workflows/ci.yml",
    event,
    status: "completed",
    conclusion,
    head_sha: FAILED_GROUP_SHA,
    head_branch: event === "merge_group" ? `gh-readonly-queue/main/pr-8-${FAILED_GROUP_SHA}` : "feature/x",
  };
  return makeContext("workflow_run", { action: "completed", workflow_run: workflowRun, workflow: { name: "ci" } }, MAIN_SHA, "refs/heads/main");
}

function condition(value: string | number | boolean | undefined, ctx: Ctx): boolean {
  if (value === undefined) return true;
  if (typeof value !== "string") return isTruthy(value);
  const wrapped = /^\s*\$\{\{([\s\S]*)\}\}\s*$/u.exec(value);
  return isTruthy(evaluateExpression(wrapped?.[1] ?? value, ctx));
}

function interpolate(text: string, ctx: Ctx): string {
  return text.replace(/\$\{\{([\s\S]*?)\}\}/gu, (slot: string) => toText(evaluateExpression(slot.slice(3, -2), ctx)));
}

function jobActive(wf: Workflow, jobId: string, ctx: Ctx, seen: ReadonlySet<string> = new Set()): boolean {
  const job = wf.jobs[jobId];
  if (job === undefined || seen.has(jobId) || !condition(job.if, ctx)) return false;
  if (typeof job.if === "string" && /\balways\(\)/u.test(job.if)) return true;
  const needs = job.needs === undefined ? [] : [job.needs].flat();
  return needs.every((need) => jobActive(wf, need, ctx, new Set([...seen, jobId])));
}

function runsCli(step: Step, scripts: Readonly<Record<string, string>>): boolean {
  const run = step.run ?? "";
  if (run.includes(CLI_FILE_NAME)) return true;
  return Object.entries(scripts)
    .filter(([, command]) => command.includes(CLI_FILE_NAME))
    .some(([name]) => new RegExp(`\\bpnpm\\s+(?:run\\s+)?${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\w:-])`, "u").test(run));
}

interface JobStep {
  readonly jobId: string;
  readonly job: Job;
  readonly step: Step;
}

function allSteps(wf: Workflow): JobStep[] {
  return Object.entries(wf.jobs).flatMap(([jobId, job]) => job.steps.map((step) => ({ jobId, job, step })));
}

function activeCliSteps(wf: Workflow, ctx: Ctx): JobStep[] {
  const scripts = readPackageScripts();
  return allSteps(wf).filter(
    ({ jobId, step }) => jobActive(wf, jobId, ctx) && runsCli(step, scripts) && condition(step.if, ctx),
  );
}

/** 按 GitHub 的做法展开 env 层（工作流 → job → step）与 ${{ }}，再把 $VAR / ${VAR} 换成值，得到实际执行的命令。 */
function resolvedCommand(wf: Workflow, { job, step }: JobStep, ctx: Ctx): string {
  const env: Record<string, string> = { GITHUB_RUN_ID: RUN_ID, GITHUB_SHA: MERGE_GROUP_HEAD_SHA, GITHUB_REPOSITORY: REPO_SLUG };
  for (const layer of [wf.env, job.env, step.env]) {
    for (const [key, raw] of Object.entries(layer ?? {})) env[key] = interpolate(String(raw), ctx);
  }
  return expandShellVars(interpolate(step.run ?? "", ctx).replace(/\\\r?\n/gu, " "), env);
}

/** 展开 $VAR、${VAR}、${VAR:-默认}、${VAR:+替换}；不认识的变量原样保留。 */
function expandShellVars(text: string, env: Readonly<Record<string, string>>): string {
  const re = /\$\{(\w+)(?:(:?[-+=?])([^}]*))?\}|\$(\w+)/gu;
  return text.replace(re, (whole: string, braced?: string, op?: string, word?: string, bare?: string) => {
    const value = env[braced ?? bare ?? ""];
    if (op === undefined) return value ?? whole;
    const isSet = value !== undefined && (!op.startsWith(":") || value !== "");
    if (op.endsWith("+")) return isSet ? expandShellVars(word ?? "", env) : "";
    return value !== undefined && isSet ? value : expandShellVars(word ?? "", env);
  });
}

function flagValue(command: string, flag: string): string | null {
  return new RegExp(`${flag}(?:\\s+|=)["']?([^\\s"']+)`, "u").exec(command)?.[1] ?? null;
}

it("验收标准 1：触发含 merge_group（checks_requested）、workflow_run（ci / completed）与 workflow_dispatch", () => {
  const { wf } = loadWorkflow();
  expect(Object.keys(wf.on)).toEqual(expect.arrayContaining(["merge_group", "workflow_run", "workflow_dispatch"]));
  const on = z
    .object({
      merge_group: z.object({ types: z.array(z.string()) }),
      workflow_run: z.object({ workflows: z.array(z.string()), types: z.array(z.string()) }),
    })
    .parse(wf.on);
  expect(on.merge_group.types).toEqual(["checks_requested"]);
  expect(on.workflow_run.workflows).toEqual(["ci"]);
  expect(on.workflow_run.types).toEqual(["completed"]);
});

it("验收标准 1：清理只在 merge_group、手动触发、以及 merge_group 下的 ci 失败完成时执行", () => {
  const { wf } = loadWorkflow();
  const cases: readonly [string, Ctx, boolean][] = [
    ["merge_group checks_requested", MERGE_GROUP_CTX, true],
    ["workflow_dispatch", DISPATCH_CTX, true],
    ["workflow_run：merge_group 的 ci failure", workflowRunCtx("merge_group", "failure"), true],
    ["workflow_run：merge_group 的 ci success", workflowRunCtx("merge_group", "success"), false],
    ["workflow_run：merge_group 的 ci cancelled", workflowRunCtx("merge_group", "cancelled"), false],
    ["workflow_run：pull_request 的 ci failure", workflowRunCtx("pull_request", "failure"), false],
    ["workflow_run：push 的 ci failure", workflowRunCtx("push", "failure"), false],
  ];
  const actual = Object.fromEntries(cases.map(([label, ctx]) => [label, activeCliSteps(wf, ctx).length > 0]));
  expect(actual).toEqual(Object.fromEntries(cases.map(([label, , expected]) => [label, expected])));
});

it("验收标准 1：顶层 permissions 只含 contents: read、actions: write、pull-requests: read，job 级不放大", () => {
  const { wf } = loadWorkflow();
  expect(wf.permissions).toEqual(TOP_PERMISSIONS);
  const escalations = Object.entries(wf.jobs).flatMap(([jobId, job]) => {
    if (job.permissions === undefined) return [];
    const parsed = z.record(z.string(), z.string()).safeParse(job.permissions);
    if (!parsed.success) return [`${jobId}：job 级 permissions 不是逐项写法（${JSON.stringify(job.permissions)}）`];
    return Object.entries(parsed.data)
      .filter(([scope, level]) => (LEVELS[level] ?? 2) > (LEVELS[TOP_PERMISSIONS[scope] ?? "none"] ?? 0))
      .map(([scope, level]) => `${jobId}：${scope}: ${level} 超出顶层最小权限`);
  });
  expect(escalations).toEqual([]);
});

it("验收标准 1：actions/checkout 只检出主干，绝不检出合并队列临时提交、失败组提交或 PR 代码", () => {
  const { wf } = loadWorkflow();
  const steps = allSteps(wf);
  const checkouts = steps.filter(({ step }) => CHECKOUT_RE.test(step.uses ?? ""));
  const refCases: readonly [string, Ctx, ReadonlySet<string>][] = [
    ["merge_group", MERGE_GROUP_CTX, MAIN_REFS],
    ["workflow_run", workflowRunCtx("merge_group", "failure"), MAIN_OR_DEFAULT_REFS],
    ["workflow_dispatch", DISPATCH_CTX, MAIN_OR_DEFAULT_REFS],
  ];
  const problems = checkouts.flatMap(({ jobId, step }) => {
    const refProblems = refCases
      .map(([label, ctx, allowed]) => [label, interpolate(String(step.with?.["ref"] ?? ""), ctx).trim(), allowed] as const)
      .filter(([, ref, allowed]) => !allowed.has(ref))
      .map(([label, ref]) => `${jobId} 的 checkout 在 ${label} 下 ref 解析为 "${ref}"，应为 main 或 refs/heads/main`);
    const repo = step.with?.["repository"];
    const repoOk = repo === undefined || interpolate(String(repo), MERGE_GROUP_CTX) === REPO_SLUG;
    return repoOk ? refProblems : [...refProblems, `${jobId} 的 checkout 指定了别的仓库 ${String(repo)}`];
  });
  const switches = steps.filter(({ step }) => SWITCH_CHECKOUT_RE.test(step.run ?? "")).map(({ jobId }) => `${jobId} 的 run 里另行切换检出`);
  expect(checkouts.length, "调用清理 CLI 前须先检出主干代码").toBeGreaterThan(0);
  expect([...problems, ...switches]).toEqual([]);
});

it("验收标准 1：所有第三方 action（含 actions/*）都钉死 40 位 commit SHA", () => {
  const { wf } = loadWorkflow();
  const uses = [...Object.values(wf.jobs).map((job) => job.uses), ...allSteps(wf).map(({ step }) => step.uses)]
    .filter((value): value is string => value !== undefined)
    .filter((value) => !value.startsWith("./") && !value.startsWith("docker://"));
  expect(uses.length).toBeGreaterThan(0);
  expect(uses.filter((value) => !PINNED_USES_RE.test(value))).toEqual([]);
});

it("验收标准 1：evaluateWorkflowFilePolicies 零违规，check:workflows 同款检查（含 actionlint）零违规", async () => {
  const { content } = loadWorkflow();
  const file = { path: WORKFLOW_PATH, content };
  expect(evaluateWorkflowFilePolicies(file)).toEqual([]);
  const result = await checkWorkflows({ cwd: REPO_ROOT, workflowFiles: [file] });
  expect(result.violations).toEqual([]);
});

it("验收标准 3：merge_group 下工作流把本次 run id 传给 --current-run-id、合并组 head_sha 传给 --protect-sha", () => {
  const { wf } = loadWorkflow();
  const commands = activeCliSteps(wf, MERGE_GROUP_CTX).map((jobStep) => resolvedCommand(wf, jobStep, MERGE_GROUP_CTX));
  const detail = commands.join("\n---\n");
  expect(commands.length, "merge_group 下应有调用清理 CLI 的步骤").toBeGreaterThan(0);
  expect(commands.map((command) => flagValue(command, "--current-run-id")), detail).toEqual(commands.map(() => RUN_ID));
  expect(commands.map((command) => flagValue(command, "--protect-sha")), detail).toEqual(commands.map(() => MERGE_GROUP_HEAD_SHA));
});

it("验收标准 5：package.json 的 check 仍串起全部全仓检查，test 仍跑全量 vitest", () => {
  const scripts = readPackageScripts();
  const required = ["typecheck", "lint", "check:decisions", "test", "check:openapi", "check:layout", "check:deps", "check:dup"];
  const requiredTail = ["check:unused", "check:stopgap", "check:external-scripts", "check:adr", "check:glossary", "check:i18n", "check:docs", "check:workflows", "check:style-tokens"];
  const steps = (scripts["check"] ?? "").split("&&").map((part) => part.trim());
  expect(steps).toEqual(expect.arrayContaining([...required, ...requiredTail].map((name) => `pnpm run ${name}`)));
  expect(scripts["test"]).toBe("node tools/run-with-ci-env.ts vitest run");
  expect(scripts["check:workflows"]).toBe("node tools/run-with-ci-env.ts node tools/workflows/check-workflows.ts");
});

it("验收标准 5：测试与检查配置不为本目录开例外，且本目录有不起子进程的紧邻单元测试", () => {
  const configs = ["vitest.config.ts", "eslint.config.ts", ".dependency-cruiser.mjs", "tools/quality/jscpd.json", "tools/quality/jscpd-tests.json"];
  const exempted = configs.filter((path) => /merge-queue-cleanup|cancel-stale/u.test(readFileSync(join(REPO_ROOT, path), "utf8")));
  expect(exempted).toEqual([]);
  const dirEntries = readdirSync(resolve(import.meta.dirname));
  const unitTests = dirEntries.filter((name) => name.endsWith(".test.ts") && !/\.(?:integration|e2e)\.test\.ts$/u.test(name));
  expect(unitTests.length, `目录现有：${dirEntries.join(", ")}`).toBeGreaterThan(0);
});
