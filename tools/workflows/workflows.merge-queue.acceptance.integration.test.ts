// #751 验收预写：验收标准 1、2。标准 3（单下写清考虑过的做法）是工单文字，不在这里测。
// 只读真仓库的 .github/workflows/*.yml，按 GitHub 合并队列 merge_group 事件求值 if / ${{ }}，
// 并在 bash 里真跑相关步骤（pnpm / node / npx 换成只记参数的替身）；不联网、不碰 GitHub 远端设置。
// 约定（内部文件名、函数名随工人定）：
//   - 三项必过检查按 GitHub 回报的检查名认：check（ci.yml）、gitleaks（secrets.yml）、
//     guard（某个触发含 merge_group 的工作流；pr-policy-guard.yml 受仓库 Actions Policy 限制只能留 pull_request_target）。
//   - merge_group 下 check:decisions / check:glossary 收到的 --base 须正好是 github.event.merge_group.base_sha；
//     取值写在该步或上层的 env / run 里，不经别的步骤 outputs 中转（测试把 steps.*.outputs.* 当空值）。
//   - merge_group 下的 guard job 只能检出主干：checkout 的 ref 解析后是 main 或 refs/heads/main
//     （例如 github.event.merge_group.base_ref）。不写 ref 会检出合并队列临时提交；
//     merge_group.base_sha 对排在后面的组是前一组的临时提交。两者都含 PR 代码。
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  MERGE_GROUP_BASE_SHA,
  conditionUnderMergeGroup,
  findJobsByCheckName,
  interpolateUnderMergeGroup,
  loadAllWorkflows,
  loadWorkflow,
  runStepUnderMergeGroup,
  type LoadedWorkflow,
  type WorkflowJob,
  type WorkflowStep,
} from "./merge-queue.acceptance.integration-helper.ts";
import { evaluateWorkflowFilePolicies, extractWorkflowTriggerEvents } from "./policy.ts";
import { loadCi } from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { stepsRunWhenGreen } from "../ci-guards/static-report/ci-workflow-run-job.e2e-helper.ts";

const CI = ".github/workflows/ci.yml";
const SECRETS = ".github/workflows/secrets.yml";
const PR_POLICY_GUARD = ".github/workflows/pr-policy-guard.yml";
const REQUIRED_CI_SCRIPTS = [
  "typecheck",
  "lint",
  "check:decisions",
  "test",
  "check:openapi",
  "check:layout",
  "check:deps",
  "check:dup",
  "check:unused",
  "check:stopgap",
  "check:external-scripts",
  "check:adr",
  "check:glossary",
  "check:i18n",
  "check:docs",
  "check:workflows",
  "check:style-tokens",
] as const;
// #1107：这两个 job 的步骤本来就只在 pull_request 下执行，merge_group 的 PR 策略由 merge-group-guard.yml 在主干信任根上执行。
// #1256：warm-cache 只在合进主干时存缓存，不跑任何检查和测试。
const NOT_IN_QUEUE_JOBS: ReadonlySet<string> = new Set(["pr-guard", "bug-regression", "warm-cache"]);
const READONLY_LEVELS: ReadonlySet<string> = new Set(["read", "none"]);
const PINNED_USES_RE = /^[^/\s@]+\/[^\s@]+@[0-9a-f]{40}$/u;
const CHECKOUT_RE = /^actions\/checkout@/iu;
const MAIN_REFS: ReadonlySet<string> = new Set(["main", "refs/heads/main"]);
const SWITCH_CHECKOUT_RE = /\bgit\s+(?:checkout|switch|worktree|restore|reset)\b|\bgh\s+pr\s+checkout\b/u;
const OnMapSchema = z.record(z.string(), z.unknown());
const PushFilterSchema = z
  .object({ branches: z.array(z.string()).optional(), "branches-ignore": z.array(z.string()).optional() })
  .nullable();
const RawNeedsSchema = z.object({ needs: z.union([z.string(), z.array(z.string())]).optional() });
const RawJobsSchema = z.object({ jobs: z.record(z.string(), RawNeedsSchema) });
const TEST_PROJECTS = ["unit", "integration", "e2e"] as const;
const STATIC_STEPS = new Set(loadCi().jobs["static"]?.steps.flatMap((step) => step.run ?? []));
const STATIC_RUNS = stepsRunWhenGreen(loadCi(), "static", "merge-group");

/** static 的步骤条件要看前面步骤的结果，单看判不出来，只认全绿走一遍时真跑到的；别的步骤照条件判。 */
function stepRunsUnderMergeGroup(step: WorkflowStep): boolean {
  if (step.run !== undefined && STATIC_STEPS.has(step.run)) return STATIC_RUNS.has(step.run);
  return conditionUnderMergeGroup(step.if, true);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function invokesScript(run: string | undefined, script: string): boolean {
  const re = new RegExp(`(?:^|[\\s;&|(])pnpm\\s+(?:run\\s+)?${escapeRegExp(script)}(?=$|[\\s;&|)"'])`, "mu");
  return re.test(run ?? "");
}

function triggerSummary(wf: LoadedWorkflow): Readonly<Record<string, unknown>> {
  const events = extractWorkflowTriggerEvents(wf.root);
  const onMap = OnMapSchema.safeParse(wf.root["on"]);
  const filters = PushFilterSchema.safeParse(onMap.success ? (onMap.data["push"] ?? null) : null);
  const filter = filters.success ? filters.data : null;
  return {
    missingEvents: ["merge_group", "pull_request", "push"].filter((e) => !events.includes(e)),
    pushBranches: filter?.branches ?? "未限定分支（每个分支推送都跑一遍）",
    pushBranchesIgnore: filter?.["branches-ignore"] ?? null,
  };
}

const EXPECTED_TRIGGERS = { missingEvents: [], pushBranches: ["main"], pushBranchesIgnore: null };

function requiredJob(wf: LoadedWorkflow, checkName: string): { problems: string[]; job: WorkflowJob | undefined } {
  const problems: string[] = [];
  if (!extractWorkflowTriggerEvents(wf.root).includes("merge_group")) {
    problems.push(`${wf.path} 的触发不含 merge_group，合并队列里收不到 ${checkName} 的结论`);
  }
  const jobs = findJobsByCheckName(wf, checkName);
  if (jobs.length !== 1) {
    problems.push(`${wf.path} 里检查名为 ${checkName} 的 job 应正好 1 个，实际 ${String(jobs.length)} 个`);
  }
  const job = jobs[0];
  if (job !== undefined && !conditionUnderMergeGroup(job.if, true)) {
    problems.push(`job ${checkName} 在 merge_group 下被 if 跳过（跳过的必过检查会被当成通过）`);
  }
  if (job !== undefined && conditionUnderMergeGroup(job["continue-on-error"], false)) {
    problems.push(`job ${checkName} 设了 continue-on-error，失败也算过`);
  }
  return { problems, job };
}

function activeStepProblems(
  job: WorkflowJob | undefined,
  label: string,
  matches: (step: WorkflowStep) => boolean,
): string[] {
  if (job === undefined) return [];
  const steps = job.steps.filter(matches);
  if (steps.length === 0) return [`缺少${label}步骤`];
  const active = steps.filter(stepRunsUnderMergeGroup);
  if (active.length === 0) return [`${label}步骤在 merge_group 下被 if 跳过`];
  if (active.every((s) => conditionUnderMergeGroup(s["continue-on-error"], false))) {
    return [`${label}步骤设了 continue-on-error，失败也算过`];
  }
  return [];
}

function baseArgOf(call: readonly string[], script: string): string | null {
  const rest = call.slice(call.indexOf(script) + 1);
  const eqForm = rest.find((arg) => arg.startsWith("--base="));
  if (eqForm !== undefined) return eqForm.slice("--base=".length);
  const idx = rest.indexOf("--base");
  return idx >= 0 ? (rest[idx + 1] ?? null) : null;
}

function needsOfJob(wf: LoadedWorkflow, jobId: string): readonly string[] {
  const parsed = RawJobsSchema.safeParse(wf.root);
  const raw = parsed.success ? parsed.data.jobs[jobId]?.needs : undefined;
  if (raw === undefined) return [];
  return typeof raw === "string" ? [raw] : raw;
}

function reachableJobsFromCheck(wf: LoadedWorkflow): { problems: string[]; jobs: WorkflowJob[] } {
  const matched = Object.entries(wf.workflow.jobs).filter(([id, job]) => (job.name ?? id) === "check");
  const checkEntry = matched[0];
  if (matched.length !== 1 || checkEntry === undefined) {
    return { problems: [`${wf.path} 里检查名为 check 的 job 应正好 1 个，实际 ${String(matched.length)} 个`], jobs: [] };
  }
  const problems: string[] = [];
  const seen = new Set<string>();
  const jobs: WorkflowJob[] = [];
  const queue = [checkEntry[0]];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const job = wf.workflow.jobs[id];
    if (job === undefined) problems.push(`${wf.path} 的 needs 引用了不存在的 job ${id}`);
    else if (!conditionUnderMergeGroup(job.if, true)) {
      // #1107：只有 PR 专属 job（pr-guard / bug-regression）和只存缓存的 warm-cache 可在 merge_group 下被 job 级 if 跳过，且它不得带任何必过脚本；
      // 必过检查是否仍被别的 job 照跑，由调用方的逐脚本覆盖核对兜底，check 对这几个 job 的事件感知核对在 #1107 验收测试里守死。
      if (!NOT_IN_QUEUE_JOBS.has(id) || job.steps.some((s) => REQUIRED_CI_SCRIPTS.some((script) => invokesScript(s.run, script)))) {
        problems.push(`job ${id} 在 merge_group 下被 if 跳过（跳过的必过检查会被当成通过）`);
      }
    }
    else if (conditionUnderMergeGroup(job["continue-on-error"], false)) problems.push(`job ${id} 设了 continue-on-error，失败也算过`);
    else { jobs.push(job); queue.push(...needsOfJob(wf, id)); }
  }
  return { problems, jobs };
}

function testProjectCoverageProblems(jobs: readonly WorkflowJob[]): string[] {
  const runs = jobs.flatMap((j) => j.steps.filter((s) => invokesScript(s.run, "test") && conditionUnderMergeGroup(s.if, true) && !conditionUnderMergeGroup(s["continue-on-error"], false)));
  if (runs.some((s) => !/--project(?:=|\s+)/u.test(s.run ?? ""))) return [];
  return TEST_PROJECTS.filter((p) => !runs.some((s) => new RegExp(`--project(?:=|\\s+)${p}(?=$|[\\s;&|)"'])`, "u").test(s.run ?? ""))).map((p) => `pnpm run test 未覆盖 project ${p}`);
}

/** 在 merge_group 下真跑 ci.yml check 及其上游 job 里调用该脚本的步骤，收集它收到的 --base。 */
function basesUnderMergeGroup(script: string): { failures: string[]; bases: (string | null)[] } {
  const ci = loadWorkflow(CI);
  const { problems, jobs } = reachableJobsFromCheck(ci);
  if (jobs.length === 0) return { failures: problems, bases: [] };
  const failures: string[] = [...problems];
  const bases: (string | null)[] = [];
  for (const job of jobs) {
    for (const step of job.steps.filter((s) => invokesScript(s.run, script) && stepRunsUnderMergeGroup(s))) {
      const result = runStepUnderMergeGroup(ci, job, step);
      if (result.exitCode !== 0) failures.push(`步骤「${step.name ?? script}」在 merge_group 下退出码 ${String(result.exitCode)}：${result.stderr}`);
      bases.push(...result.calls.filter((c) => c.includes(script)).map((c) => baseArgOf(c, script)));
    }
  }
  return { failures, bases };
}

function permissionProblems(value: unknown, label: string, required: boolean): string[] {
  if (value === undefined) return required ? [`缺少${label}`] : [];
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  if (!parsed.success) return [`${label} 须是逐项写明 read/none 的映射，实际为 ${JSON.stringify(value)}`];
  return Object.entries(parsed.data)
    .filter(([, level]) => typeof level !== "string" || !READONLY_LEVELS.has(level))
    .map(([scope, level]) => `${label}.${scope}=${JSON.stringify(level)} 不是只读（只允许 read/none）`);
}

function unpinnedUses(wf: LoadedWorkflow): string[] {
  return Object.values(wf.workflow.jobs)
    .flatMap((job) => job.steps.map((s) => s.uses))
    .filter((uses): uses is string => uses !== undefined && !uses.startsWith("./") && !PINNED_USES_RE.test(uses.trim()))
    .map((uses) => `action "${uses}" 没钉死 40 位 commit SHA`);
}

function checkoutProblems(job: WorkflowJob | undefined): string[] {
  if (job === undefined) return [];
  const checkouts = job.steps.filter((s) => CHECKOUT_RE.test(s.uses ?? ""));
  if (checkouts.length === 0) return ["job guard 没有 actions/checkout，跑不了主干上的 tools/check-pr-guard.ts"];
  const problems = checkouts.flatMap((s) => {
    const rawRef = s.with?.["ref"];
    const ref = interpolateUnderMergeGroup(typeof rawRef === "string" ? rawRef : "");
    const out: string[] = [];
    if (s.with?.["repository"] !== undefined) out.push("job guard 的 checkout 不得指定 repository");
    if (!MAIN_REFS.has(ref)) {
      const shown = ref.length > 0 ? ref : "未写 ref，默认检出合并队列临时提交（含 PR 代码）";
      out.push(`job guard 的 checkout 在 merge_group 下检出「${shown}」，应只检出主干 main`);
    }
    return out;
  });
  const switches = job.steps
    .filter((s) => SWITCH_CHECKOUT_RE.test(s.run ?? ""))
    .map((s) => `job guard 的步骤「${s.name ?? "未命名"}」用 git checkout / switch 等换了检出内容，可能执行 PR 代码`);
  return [...problems, ...switches];
}

function guardWorkflowProblems(wf: LoadedWorkflow): string[] {
  const { problems, job } = requiredJob(wf, "guard");
  const policyViolations = evaluateWorkflowFilePolicies({ path: wf.path, content: wf.content });
  return [
    ...problems,
    ...permissionProblems(wf.workflow.permissions, "顶层 permissions", true),
    ...permissionProblems(job?.permissions, "job guard 的 permissions", false),
    ...unpinnedUses(wf),
    ...checkoutProblems(job),
    ...activeStepProblems(job, "调用 tools/check-pr-guard.ts 校验队列里 PR 的", (s) =>
      /\btools\/check-pr-guard\.ts\b/u.test(s.run ?? ""),
    ),
    ...policyViolations.map((v) => `工作流策略检查 [${v.rule}]：${v.message}`),
  ].map((p) => `${wf.path}：${p}`);
}

describe("#751 验收标准 1：合并队列触发，且不为每个 PR 多跑一轮", () => {
  it("ci.yml 在 merge_group 与 pull_request 上触发，push 只在 main 上触发", () => {
    expect(triggerSummary(loadWorkflow(CI))).toEqual(EXPECTED_TRIGGERS);
  });

  it("merge_group 下 ci.yml 的 check:decisions 收到 --base <github.event.merge_group.base_sha>", () => {
    const { failures, bases } = basesUnderMergeGroup("check:decisions");
    expect(failures).toEqual([]);
    expect([...new Set(bases)]).toEqual([MERGE_GROUP_BASE_SHA]);
  });

  it("merge_group 下 ci.yml 的 check:glossary 收到 --base <github.event.merge_group.base_sha>", () => {
    const { failures, bases } = basesUnderMergeGroup("check:glossary");
    expect(failures).toEqual([]);
    expect([...new Set(bases)]).toEqual([MERGE_GROUP_BASE_SHA]);
  });
});

describe("#751 验收标准 2：必过的 check、gitleaks、guard 在合并队列里照跑，检查不放松", () => {
  it("ci.yml 的 check 在 merge_group 下照跑原有 16 项检查，一项不少、不被跳过、失败不放过", () => {
    const ci = loadWorkflow(CI);
    const { problems } = requiredJob(ci, "check");
    const reachable = reachableJobsFromCheck(ci);
    problems.push(...reachable.problems);
    for (const script of REQUIRED_CI_SCRIPTS) {
      problems.push(...activeStepProblems({ steps: reachable.jobs.flatMap((j) => j.steps) }, ` pnpm run ${script} `, (s) => invokesScript(s.run, script)));
    }
    problems.push(...testProjectCoverageProblems(reachable.jobs));
    expect(problems).toEqual([]);
  });

  it("secrets.yml 在 merge_group 与 pull_request 上触发、push 只在 main 上触发，gitleaks 照跑全历史扫描", () => {
    const secrets = loadWorkflow(SECRETS);
    expect(triggerSummary(secrets)).toEqual(EXPECTED_TRIGGERS);
    const { problems, job } = requiredJob(secrets, "gitleaks");
    problems.push(
      ...activeStepProblems(job, " fetch-depth: 0 完整检出 ", (s) =>
        CHECKOUT_RE.test(s.uses ?? "") && String(s.with?.["fetch-depth"]) === "0",
      ),
      ...activeStepProblems(job, "全历史扫描（scan-git --all）", (s) =>
        /\bscan-git\b/u.test(s.run ?? "") && /(?:^|\s)--all(?=\s|$|')/u.test(s.run ?? ""),
      ),
    );
    expect(problems).toEqual([]);
  });

  it("pr-policy-guard.yml 只留 pull_request_target；另有一个 merge_group 工作流跑只读、钉 SHA、只检出主干的 guard", () => {
    expect(extractWorkflowTriggerEvents(loadWorkflow(PR_POLICY_GUARD).root)).toEqual(["pull_request_target"]);
    const candidates = loadAllWorkflows().filter(
      (wf) =>
        extractWorkflowTriggerEvents(wf.root).includes("merge_group") && findJobsByCheckName(wf, "guard").length > 0,
    );
    expect(candidates.map((wf) => wf.path)).toHaveLength(1);
    expect(candidates.flatMap(guardWorkflowProblems)).toEqual([]);
  });
});
