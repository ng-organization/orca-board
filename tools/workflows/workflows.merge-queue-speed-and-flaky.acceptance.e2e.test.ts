// #1096 验收预写（检查调整单）：合并队列提速与偶发失败台账，对应要做第 4 条与验收标准 1、2、3 里能用程序检验的部分。
// 「合入后一周中位时长 ≤ 15 分钟」「偶发踢出比例下降并给出数」「改动前后检查清单对照」「出处与做法对比」要拿远端数据或看单下文字，不在这里测。
// 只测对外看得见的东西：真仓库的 .github/workflows/*.yml、子进程黑盒跑的 CLI、本地 node:http 假 GitHub REST API、临时 git 仓库；
// 不 import 工人要写的模块、不联网、不按固定时长等待。工作流模拟复用 #617 的 tools/testing/fixtures/ci-workflow-*.e2e-helper.ts
// 与 #751 的 merge-queue*.acceptance.integration-helper.ts，和两单现有验收测试同时成立。
//
// 对外契约（job 名、步骤名、台账正文格式随工人定）：
// 一、ci.yml：check 以外的 job 都不写 needs（一触发就并行进队排机器）；merge_group 与 push(main) 下每个激活的 job 至少有一步真调
//     pnpm / node / npx（不再有步骤全被 if 跳过、空占一台机器的 job，如原 pr-guard、bug-regression）；merge_group 下 check 以外
//     激活的 job（strategy.matrix 每个组合算一台）合计 ≤ 7 台，e2e 仍用矩阵 --shard i/N 拆 N ≥ 3 片、1..N 齐全；
//     四种触发下 15 项静态检查、钩子核对、unit / integration / e2e 三个 project 照跑且 vitest 不带放松参数，PR 下照跑
//     evaluate-local、bug 单 check-bug-regression.ts，普通 PR 照跑 sync-base-config；secrets.yml 在 push / pull_request /
//     merge_group 下照跑 scan-git --all，merge-group-guard.yml 的 guard 照跑 evaluate-merge-group。
// 二、ci.yml、secrets.yml、pr-policy-guard.yml 顶层写 concurrency：同一 PR 两次运行同组、不同 PR 不同组、三个工作流在同一 PR 下互不同组，
//     pull_request / pull_request_target 下 cancel-in-progress 为真；push(main) 下为假，且两次推送不同组、两个合并组不同组
//     （GitHub 规则：同组里排着等的运行会被新来的顶替取消，不管 cancel-in-progress）。
//     另有一个 merge_group 触发、不是 ci.yml / merge-group-guard.yml、job 不叫 guard 的工作流：权限只有 actions: write 是写、
//     其余 read/none，checkout 只检出 main（如 github.event.merge_group.base_ref），带 GITHUB_TOKEN 调
//       node tools/run-with-ci-env.ts node tools/ci-guards/flaky-ledger/cancel-superseded-merge-groups.ts
//     该 CLI 读 GITHUB_API_URL / GITHUB_TOKEN / GITHUB_REPOSITORY，经 REST 找 in_progress / queued 的 merge_group 运行：
//     head_branch（gh-readonly-queue/main/pr-<N>-<sha>）分支已不存在，或同一 pr-<N> 已有更晚建的另一条临时分支上的运行，就
//     POST /repos/{owner}/{repo}/actions/runs/{id}/cancel；仍在且最新的合并组运行、pull_request / push 运行、已完成的运行都不动；退出码 0。
// 三、node tools/guard-shared.ts scan-git --all --config <仓库>/.gitleaks.toml 在 42 个提交的仓库上起 git 子进程合计 ≤ 20 次
//     （PATH 最前的计数替身统计），历史里已删掉的密钥、提交说明里的密钥、重命名路径里的私人代号仍拦下（退出码非 0、报出规则名），
//     干净仓库退出码 0。
// 四、一个 workflow_run（workflows 含 ci、types 含 completed）触发的工作流：concurrency 同组、cancel-in-progress 为假，
//     权限 contents: read、actions: read、issues: write（其余 read/none），只在 workflow_run.event == merge_group 且
//     conclusion == failure 时，只检出默认分支，带 GITHUB_TOKEN 调
//       node tools/run-with-ci-env.ts node tools/ci-guards/flaky-ledger/record-merge-group-flaky.ts --run-id <workflow_run.id> [--now <ISO8601>]
//     该 CLI 从失败作业日志（GET .../actions/jobs/{id}/logs，真实格式：行首时间戳、vitest 彩色转义码）找出失败测试，记进标题正好是
//     「偶发失败台账」的 Issue（测试、运行链接、日期）；同一运行重跑不重复记；同一测试 7 天内第 2 次失败开一张标题含「偶发失败：」
//     和测试文件名、带 ready-for-agent 标签的 OPEN 工单（正文含完整路径、用例名、两次运行链接）；已有 OPEN 工单就在下面追加评论、
//     不另开；超出 7 天的、早于同名已关工单 closed_at 的旧失败不计数。假 GitHub 认的端点见同目录 e2e-helper 顶部（只走 REST）。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createIsolatedToolBin } from "../testing/fixtures/guard-runner.ts";
import { SCENARIOS, SHA, loadCi, needsOf, runBashSteps, type ScenarioName } from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { callsOf, flagValue, hasToken, label, looseningFlags, scriptsOf, vitestRunsOf } from "../testing/fixtures/ci-workflow-calls.e2e-helper.ts";
import { checkJobIds, simulateWorkflow, type JobRun } from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { evaluateExpression, isTruthy, toText } from "./merge-queue-expression.acceptance.integration-helper.ts";
import { conditionUnderMergeGroup as underMg, interpolateUnderMergeGroup, loadAllWorkflows, loadWorkflow, runStepUnderMergeGroup, type LoadedWorkflow, type WorkflowJob, type WorkflowStep } from "./merge-queue.acceptance.integration-helper.ts";
import { FAKE_REPO, addFailedMergeGroupRun, buildHistoryRepo, emptyState, runFlakyLedgerCli, scanAllHistory, startFakeGitHub, supersededRunsFixture, type CliRun, type FakeGitHub, type FakeGitHubState, type FakeIssue, type HistoryKind, type ScanTools } from "./merge-queue-speed-and-flaky.acceptance.e2e-helper.ts";
import { extractWorkflowTriggerEvents } from "./policy.ts";

const STATIC_SCRIPTS = ["typecheck", "lint", "check:decisions", "check:openapi", "check:layout", "check:deps", "check:dup", "check:unused", "check:stopgap", "check:adr", "check:glossary", "check:i18n", "check:docs", "check:workflows", "check:style-tokens"];
const [MAX_MACHINES, CANCEL_CLI, RECORD_CLI] = [7, "tools/ci-guards/flaky-ledger/cancel-superseded-merge-groups.ts", "tools/ci-guards/flaky-ledger/record-merge-group-flaky.ts"] as const;
const MAIN_REFS: ReadonlySet<string> = new Set(["main", "refs/heads/main"]);
const ci = loadCi();
const CHECK_ID = checkJobIds(ci)[0] ?? "check";
const simulations = new Map<ScenarioName, readonly JobRun[]>();
type Wanted = readonly (readonly [string, boolean])[];
const unmet = (where: string, wanted: Wanted): readonly string[] => wanted.filter(([, ok]) => !ok).map(([what]) => `${where}：应${what}`);

const simulated = (scenario: ScenarioName): readonly JobRun[] => simulations.get(scenario) ?? simulations.set(scenario, simulateWorkflow(ci, scenario)).get(scenario) ?? [];

const projectsOf = (args: readonly string[]): readonly string[] => args.flatMap((a, i) => (a === "--project" ? [args[i + 1] ?? ""] : a.startsWith("--project=") ? [a.slice(10)] : []));
const selectsProject = (args: readonly string[], project: string): boolean => projectsOf(args).length === 0 || projectsOf(args).includes(project);

/** 矩阵 job 里跑 e2e 的 vitest --shard i/N：N → 出现过的 i。 */
function e2eShards(runs: readonly JobRun[]): ReadonlyMap<number, ReadonlySet<number>> {
  const byCount = new Map<number, Set<number>>();
  for (const args of runs.filter((r) => r.hasMatrix).flatMap((r) => callsOf(r, true)).flatMap(vitestRunsOf).filter((a) => selectsProject(a, "e2e"))) {
    const m = /^(\d+)\/(\d+)$/u.exec(flagValue(args, "--shard") ?? "");
    if (m?.[1] !== undefined && m[2] !== undefined) byCount.set(Number(m[2]), (byCount.get(Number(m[2])) ?? new Set<number>()).add(Number(m[1])));
  }
  return byCount;
}

/** 只认真会生效的调用（job 与步骤都激活、没 continue-on-error、退出码 0）。 */
function checklistProblems(scenario: ScenarioName): readonly string[] {
  const runs = simulated(scenario);
  const calls = runs.flatMap((run) => callsOf(run, true));
  const scripts = new Set(calls.flatMap(scriptsOf));
  const vitest = calls.flatMap(vitestRunsOf);
  const has = (pred: (c: readonly string[]) => boolean): boolean => calls.some((c) => pred(c.call));
  const pr = scenario === "pr-normal" || scenario === "pr-check-adjustment";
  const hooks = runs.some((r) => r.active && !r.continueOnError && r.steps.some((s) => s.active && !s.continueOnError && /core\.hooksPath[\s\S]*\.githooks/u.test(s.runText)));
  return unmet(scenario, [
    ...STATIC_SCRIPTS.map((s): [string, boolean] => [`照跑 pnpm run ${s}`, scripts.has(s)]),
    ...["unit", "integration", "e2e"].map((p): [string, boolean] => [`照跑 project ${p} 的 vitest`, vitest.some((a) => selectsProject(a, p))]),
    ["照跑装依赖后钩子核对（git config core.hooksPath = .githooks）", hooks],
    ["让 vitest 不带放松参数", vitest.every((a) => looseningFlags(a).length === 0)],
    ["照跑 tools/check-pr-guard.ts evaluate-local", !pr || has((c) => hasToken(c, "check-pr-guard.ts") && c.includes("evaluate-local"))],
    ["照跑 check-bug-regression.ts --merge-base <merge_base_sha> --head <head_sha>", !pr || has((c) => hasToken(c, "check-bug-regression.ts") && flagValue(c, "--merge-base") === SHA.prMergeBase && flagValue(c, "--head") === SHA.prHead)],
    ["照跑 sync-base-config --base <base_sha>", scenario !== "pr-normal" || has((c) => c.includes("sync-base-config") && flagValue(c, "--base") === SHA.prBase)],
  ]);
}

function otherWorkflowProblems(): readonly string[] {
  const [secrets, guard] = [loadWorkflow(".github/workflows/secrets.yml"), loadWorkflow(".github/workflows/merge-group-guard.yml")];
  const events = extractWorkflowTriggerEvents(secrets.root);
  const scans = Object.values(secrets.workflow.jobs).flatMap((j) => j.steps).filter((s) => /\bscan-git\b[\s\S]*--all\b/u.test(s.run ?? "") && underMg(s.if, true) && !underMg(s["continue-on-error"], false));
  const guards = Object.entries(guard.workflow.jobs).filter(([id, j]) => (j.name ?? id) === "guard" && j.steps.some((s) => /check-pr-guard\.ts[\s\S]*evaluate-merge-group/u.test(s.run ?? "")));
  return unmet("其余必过检查", [
    ["让 secrets.yml 仍在 push / pull_request / merge_group 上触发", ["push", "pull_request", "merge_group"].every((e) => events.includes(e))],
    ["让 secrets.yml 照跑 scan-git --all 全历史扫描", scans.length > 0],
    ["让 merge-group-guard.yml 的 guard 照跑 check-pr-guard.ts evaluate-merge-group", guards.length === 1],
  ]);
}

describe("#1096 一：ci.yml 合并队列无串行屏障、无空跑、机器数精简，该跑的检查一项不少", () => {
  it("check 以外的 job 都没有 needs；merge_group 与 push(main) 下每个激活的 job 都有一步真调 pnpm / node / npx", () => {
    const problems = Object.entries(ci.jobs).filter(([id, job]) => id !== CHECK_ID && needsOf(job).length > 0)
      .map(([id, job]) => `job ${id} 还 needs ${needsOf(job).join("、")}：要等它跑完才进队排机器，第一波被串行挡住`);
    for (const scenario of ["merge-group", "push-main"] as const) {
      const idle = simulated(scenario).filter((run) => run.active && callsOf(run, false).length === 0);
      problems.push(...idle.map((run) => `${scenario}：${label(run)} 照样起一台机器，却没有一步真调 pnpm / node / npx（空跑）`));
    }
    expect(problems).toEqual([]);
  });

  it(`merge_group 下 check 以外激活的 job（矩阵展开后）≤ ${String(MAX_MACHINES)} 台、e2e 仍拆 ≥ 3 片，且四种触发下该跑的检查一项不少、不放松`, () => {
    const runs = simulated("merge-group").filter((run) => run.active);
    const shards = [...e2eShards(runs)];
    const shown = shards.length === 0 ? "无" : shards.map(([n, got]) => `${String(got.size)}/${String(n)}`).join("、");
    const machines = runs.length <= MAX_MACHINES ? "达标" : `${String(runs.length)} 台：${runs.map(label).join("、")}`;
    const e2e = shards.some(([n, got]) => n >= 3 && got.size === n) ? "达标" : `现有 e2e 分片：${shown}`;
    const missing = [...SCENARIOS.flatMap(checklistProblems), ...otherWorkflowProblems()];
    expect({ machines, e2eShards: e2e, missing }).toEqual({ machines: "达标", e2eShards: "达标", missing: [] });
  });
});

type Ctx = Readonly<Record<string, unknown>>;
const REPOSITORY = { full_name: FAKE_REPO, default_branch: "main" };
const ConcurrencySchema = z.union([z.string(), z.object({ group: z.string(), "cancel-in-progress": z.union([z.boolean(), z.string()]).optional() })]);
const PermissionsSchema = z.record(z.string(), z.string());
const WorkflowRunOnSchema = z.object({ workflow_run: z.object({ workflows: z.array(z.string()), types: z.array(z.string()).optional() }) });

function ctxOf(workflow: string, fields: Ctx, event: Ctx): Ctx {
  const ref = typeof fields["ref"] === "string" ? fields["ref"] : "refs/heads/main";
  const base = { workflow, repository: FAKE_REPO, repository_owner: "example-org", run_attempt: "1", head_ref: "", base_ref: "", sha: "7".repeat(40), ref_name: ref.replace(/^refs\/(?:heads|pull)\//u, "") };
  const github = { ...base, ref, ...fields, run_number: fields["run_id"], event: { ...event, repository: REPOSITORY } };
  return { github, secrets: { GITHUB_TOKEN: "ghs_acceptance_fake_token" }, inputs: {}, vars: {}, env: {}, steps: {}, needs: {}, matrix: {}, job: {} };
}

const prCtx = (wf: string, eventName: string, pr: number, sha: string, runId: number): Ctx => ctxOf(wf,
  { event_name: eventName, ref: eventName === "pull_request" ? `refs/pull/${String(pr)}/merge` : "refs/heads/main", head_ref: `feat/${String(pr)}`, base_ref: "main", sha, run_id: runId },
  { action: "synchronize", number: pr, pull_request: { number: pr, head: { ref: `feat/${String(pr)}`, sha }, base: { ref: "main", sha: SHA.prBase } } });
const pushCtx = (wf: string, sha: string, runId: number): Ctx =>
  ctxOf(wf, { event_name: "push", sha, run_id: runId }, { before: SHA.pushBefore, after: sha, ref: "refs/heads/main" });
const mergeGroupCtx = (wf: string, pr: number, sha: string, runId: number, headRef = `refs/heads/gh-readonly-queue/main/pr-${String(pr)}-${sha}`): Ctx => ctxOf(wf,
  { event_name: "merge_group", ref: headRef, sha, run_id: runId }, { action: "checks_requested", merge_group: { head_ref: headRef, head_sha: sha, base_ref: "refs/heads/main", base_sha: SHA.mergeGroupBase } });
const workflowRunCtx = (event: string, conclusion: string, id: number): Ctx => ctxOf("flaky", { event_name: "workflow_run", run_id: 55 }, { action: "completed", workflow: { name: "ci" }, workflow_run: {
  id, event, conclusion, status: "completed", name: "ci", path: ".github/workflows/ci.yml", head_sha: "2".repeat(40), html_url: `https://github.com/${FAKE_REPO}/actions/runs/${String(id)}`,
  head_branch: event === "merge_group" ? `gh-readonly-queue/main/pr-4242-${"2".repeat(40)}` : "feat/4242" } });

const interpolate = (text: string, ctx: Ctx): string => text.replace(/\$\{\{([\s\S]*?)\}\}/gu, (slot: string) => toText(evaluateExpression(slot.slice(3, -2), ctx)));

const condTrue = (cond: string | boolean | number | undefined, ctx: Ctx): boolean =>
  cond === undefined || isTruthy(typeof cond === "string" ? evaluateExpression(/^\s*\$\{\{([\s\S]*)\}\}\s*$/u.exec(cond)?.[1] ?? cond, ctx) : cond);

interface Concurrency { readonly group: string; readonly cancel: boolean }

function concurrencyOf(wf: LoadedWorkflow, ctx: Ctx): Concurrency | null {
  const parsed = ConcurrencySchema.safeParse(wf.root["concurrency"]);
  if (!parsed.success) return null;
  const [group, raw] = typeof parsed.data === "string" ? [parsed.data, false] : [parsed.data.group, parsed.data["cancel-in-progress"] ?? false];
  return { group: interpolate(group, ctx), cancel: typeof raw === "boolean" ? raw : interpolate(raw, ctx).trim() === "true" };
}

const CONCURRENCY_WORKFLOWS = [{ path: ".github/workflows/ci.yml", name: "ci", pr: "pull_request" }, { path: ".github/workflows/secrets.yml", name: "secrets", pr: "pull_request" },
  { path: ".github/workflows/pr-policy-guard.yml", name: "pr-policy-guard", pr: "pull_request_target" }] as const;

function concurrencyProblems(entry: (typeof CONCURRENCY_WORKFLOWS)[number]): readonly string[] {
  const wf = loadWorkflow(entry.path);
  if (concurrencyOf(wf, pushCtx(entry.name, "d".repeat(40), 11)) === null) return [`${entry.path}：顶层没写 concurrency（或不是 group / cancel-in-progress 写法）`];
  const at = (ctx: Ctx): Concurrency => concurrencyOf(wf, ctx) ?? { group: "", cancel: false };
  const [a1, a2, b] = [at(prCtx(entry.name, entry.pr, 101, "a".repeat(40), 1)), at(prCtx(entry.name, entry.pr, 101, "b".repeat(40), 2)), at(prCtx(entry.name, entry.pr, 202, "c".repeat(40), 3))];
  const mainline = entry.pr === "pull_request";
  const [p1, p2] = [at(pushCtx(entry.name, "d".repeat(40), 11)), at(pushCtx(entry.name, "e".repeat(40), 12))];
  const [m1, m2] = [at(mergeGroupCtx(entry.name, 101, "f".repeat(40), 13)), at(mergeGroupCtx(entry.name, 202, "9".repeat(40), 14))];
  return unmet(entry.path, [
    [`让同一 PR 两次运行同组（实际「${a1.group}」/「${a2.group}」），过时运行才取消得掉`, a1.group === a2.group],
    [`让不同 PR 不同组（实际都是「${a1.group}」），否则互相取消`, a1.group !== b.group],
    [`在 ${entry.pr} 下 cancel-in-progress 为真`, a1.cancel && a2.cancel && b.cancel],
    ["在 push(main) 下 cancel-in-progress 为假，绝不取消主干检查", !mainline || (!p1.cancel && !p2.cancel)],
    [`让两次 push(main) 不同组（实际都是「${p1.group}」），否则排着等的那次会被顶替取消`, !mainline || p1.group !== p2.group],
    [`让两个合并组不同组（实际都是「${m1.group}」），否则排着等的合并组会被顶替取消、踢出队列`, !mainline || m1.group !== m2.group],
  ]);
}

function crossWorkflowProblems(): readonly string[] {
  const groups = CONCURRENCY_WORKFLOWS.map((e) => concurrencyOf(loadWorkflow(e.path), prCtx(e.name, e.pr, 101, "a".repeat(40), 1))?.group);
  return groups.filter((g, i) => g !== undefined && groups.indexOf(g) !== i).map((g) => `同一 PR 下不同工作流落进同一 concurrency 组「${g ?? ""}」，会互相取消`);
}

interface CliStep { readonly wf: LoadedWorkflow; readonly jobId: string; readonly job: WorkflowJob; readonly step: WorkflowStep }

const cliSteps = (cli: string): readonly CliStep[] => loadAllWorkflows().flatMap((wf) =>
  Object.entries(wf.workflow.jobs).flatMap(([jobId, job]) => job.steps.filter((step) => (step.run ?? "").includes(cli)).map((step) => ({ wf, jobId, job, step }))));

function permissionProblems(wf: LoadedWorkflow, job: WorkflowJob, wanted: Readonly<Record<string, string>>): readonly string[] {
  const raw = job.permissions ?? wf.workflow.permissions;
  const parsed = PermissionsSchema.safeParse(raw);
  if (!parsed.success) return [`${wf.path}：权限应逐项写明，实际 ${JSON.stringify(raw)}`];
  const extra = Object.entries(parsed.data).filter(([k, v]) => wanted[k] === undefined && v !== "read" && v !== "none");
  return unmet(`${wf.path} 的权限`, [...Object.entries(wanted).map(([k, v]): [string, boolean] => [`有 ${k}: ${v}`, parsed.data[k] === v]), ...extra.map(([k, v]): [string, boolean] => [`去掉多给的 ${k}: ${v}`, false])]);
}

const checkoutRefs = (job: WorkflowJob, resolve: (text: string) => string): readonly string[] => job.steps.filter((s) => /^actions\/checkout@/iu.test(s.uses ?? ""))
  .map((s) => (s.with?.["repository"] === undefined ? resolve(typeof s.with?.["ref"] === "string" ? s.with["ref"] : "") : "（另指定了 repository）"));

const passesToken = (layers: readonly (Readonly<Record<string, unknown>> | undefined)[]): boolean =>
  layers.some((l) => Object.entries(l ?? {}).some(([k, v]) => k === "GITHUB_TOKEN" && /secrets\.GITHUB_TOKEN|github\.token/u.test(String(v))));

function cancelWorkflowProblems({ wf, jobId, job, step }: CliStep): readonly string[] {
  const refs = checkoutRefs(job, (t) => interpolateUnderMergeGroup(t));
  const run = runStepUnderMergeGroup(wf, job, step);
  return [...permissionProblems(wf, job, { actions: "write" }), ...unmet(`${wf.path} 的 job ${jobId}`, [
    ["在 merge_group 上触发", extractWorkflowTriggerEvents(wf.root).includes("merge_group")],
    ["放在单独的工作流、job 不叫 guard（ci.yml 与只读的 guard 不沾写权限）", !/\/(?:ci|merge-group-guard)\.yml$/u.test(wf.path) && (job.name ?? jobId) !== "guard"],
    ["在 merge_group 下不被 if 跳过", underMg(job.if, true) && underMg(step.if, true)],
    [`只检出主干 main（实际 checkout ${JSON.stringify(refs)}）`, refs.length > 0 && refs.every((r) => MAIN_REFS.has(r))],
    [`在 merge_group 下调 node tools/run-with-ci-env.ts node ${CANCEL_CLI}（退出码 ${String(run.exitCode)}）`, run.exitCode === 0 && run.calls.some((c) => c.join(" ").startsWith(`node tools/run-with-ci-env.ts node ${CANCEL_CLI}`))],
    ["把 GITHUB_TOKEN 传给 CLI", passesToken([wf.workflow.env, job.env, step.env])],
  ])];
}

function recordWorkflowProblems({ wf, jobId, job, step }: CliStep): readonly string[] {
  const target = workflowRunCtx("merge_group", "failure", 987_654_321);
  const on = WorkflowRunOnSchema.safeParse(wf.root["on"]);
  const both = [concurrencyOf(wf, target), concurrencyOf(wf, workflowRunCtx("merge_group", "failure", 987_654_322))];
  const active = (ctx: Ctx): boolean => condTrue(job.if, ctx) && condTrue(step.if, ctx);
  const refs = checkoutRefs(job, (t) => interpolate(t, target));
  const env = Object.fromEntries([wf.workflow.env, job.env, step.env].flatMap((l) => Object.entries(l ?? {})).map(([k, v]) => [k, interpolate(String(v), target)]));
  const [run] = runBashSteps([{ script: interpolate(step.run ?? "", target), env }], { scenario: "push-main", realNode: false });
  const call = run?.calls.find((c) => c.join(" ").startsWith(`node tools/run-with-ci-env.ts node ${RECORD_CLI}`)) ?? [];
  return [...permissionProblems(wf, job, { contents: "read", actions: "read", issues: "write" }), ...unmet(`${wf.path} 的 job ${jobId}`, [
    ["由 workflow_run（workflows 含 ci、types 含 completed）触发", on.success && on.data.workflow_run.workflows.includes("ci") && (on.data.workflow_run.types ?? []).includes("completed")],
    [`让 concurrency 同组串行、cancel-in-progress 为假（实际 ${JSON.stringify(both)}）`, both.every((c) => c !== null && !c.cancel) && both[0]?.group === both[1]?.group],
    ["只在 workflow_run.event == merge_group 且 conclusion == failure 时调 CLI", active(target) && !active(workflowRunCtx("pull_request", "failure", 1)) && !active(workflowRunCtx("merge_group", "success", 2))],
    [`只检出默认分支（实际 checkout ${JSON.stringify(refs)}）`, refs.length > 0 && refs.every((r) => r === "" || MAIN_REFS.has(r))],
    [`带 GITHUB_TOKEN 调 node tools/run-with-ci-env.ts node ${RECORD_CLI} --run-id <workflow_run.id>（实际 ${JSON.stringify(run?.calls ?? [])}）`, run?.exitCode === 0 && flagValue(call, "--run-id") === "987654321" && (env["GITHUB_TOKEN"] ?? "") !== ""],
  ])];
}

async function withFakeGitHub(state: FakeGitHubState, body: (api: FakeGitHub) => Promise<void>): Promise<void> {
  const api = await startFakeGitHub(state); try { await body(api); } finally { await api.close(); }
}

describe("#1096 二：过时 PR 运行自动取消，合并队列废弃运行自动清掉", () => {
  it("ci.yml、secrets.yml、pr-policy-guard.yml 顶层 concurrency：PR 按 PR 分组并取消旧运行，主干 push 与合并组互不顶替、绝不取消", () => {
    expect([...CONCURRENCY_WORKFLOWS.flatMap(concurrencyProblems), ...crossWorkflowProblems()]).toEqual([]);
  });

  it("有单独的 merge_group 工作流：actions: write 最小权限、只检出主干、带 GITHUB_TOKEN 调 cancel-superseded-merge-groups.ts", () => {
    const hits = cliSteps(CANCEL_CLI);
    expect(hits.length === 0 ? [`没有工作流调 ${CANCEL_CLI}`] : hits.flatMap(cancelWorkflowProblems)).toEqual([]);
  });

  it("CLI 只取消分支已删、或同一 PR 已有更新临时分支的排队 / 进行中合并组运行；仍有效的合并组、PR、push、已完成运行一概不动", async () => {
    const state = supersededRunsFixture();
    await withFakeGitHub(state, async (api) => {
      const run = await runFlakyLedgerCli("cancel-superseded-merge-groups.ts", [], api.url);
      const cancelled = [...new Set(state.cancelAttempts)].sort((x, y) => x - y);
      const diag = `CLI 输出末尾：${run.output.slice(-600)}\n假 GitHub 不认的请求：${state.unknown.join("；")}`;
      expect({ code: run.code, cancelled }, diag).toEqual({ code: 0, cancelled: [501, 502, 508, 512] });
    });
  });
});

describe("#1096 三：scan-git --all 批量提速且不漏检", () => {
  let work = "";
  let tools: ScanTools = { realGit: "", binDir: "", gitleaks: "" };
  const calls = (n: readonly string[]): string => (n.length <= 20 ? "≤ 20" : `${String(n.length)} 次，例如 ${n.slice(2, 5).join(" | ")}`);

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "orca-acceptance-1096-"));
    const bin = await createIsolatedToolBin({ dir: join(work, "bin"), hostEnv: process.env, includeGit: true, includeGitleaks: true });
    tools = { realGit: bin.realGitPath ?? "", binDir: bin.binDir, gitleaks: bin.gitleaksPath ?? "" };
  });
  afterAll(() => { rmSync(work, { recursive: true, force: true }); });

  it("干净仓库（42 个提交，反复改同一文件、改名、加了又删的文件）：退出码 0，git 子进程合计 ≤ 20 次", () => {
    const scan = scanAllHistory(buildHistoryRepo(work, tools.realGit, "clean"), tools, work);
    expect({ code: scan.code, stderr: scan.code === 0 ? "" : scan.stderr.slice(-600), gitCalls: calls(scan.gitCalls) }).toEqual({ code: 0, stderr: "", gitCalls: "≤ 20" });
  });

  it.each<{ title: string; kind: HistoryKind; rule: string }>([
    { title: "HEAD 已删掉的文件里的 GitHub 令牌", kind: "deleted-file", rule: "github-pat" },
    { title: "提交说明里的 Stripe 密钥", kind: "commit-message", rule: "stripe-access-token" },
    { title: "改名路径里的私人代号", kind: "renamed-path", rule: "acceptance-private-codename" },
  ])("历史里$title 仍拦下（退出码非 0、报出规则名），git 子进程合计 ≤ 20 次", ({ kind, rule }) => {
    const scan = scanAllHistory(buildHistoryRepo(work, tools.realGit, kind), tools, work);
    const blocked = scan.code !== 0 && scan.stderr.includes(rule) ? "拦下" : `退出码 ${String(scan.code)}：${scan.stderr.slice(-400)}`;
    expect({ blocked, gitCalls: calls(scan.gitCalls) }).toEqual({ blocked: "拦下", gitCalls: "≤ 20" });
  });
});

const [LEDGER_TITLE, FIX_PREFIX] = ["偶发失败台账", "偶发失败："];
const ALPHA = { file: "apps/server/src/sample-alpha.integration.test.ts", name: "suite > case one" };
const [T0, DAY_MS] = [Date.parse("2026-12-01T10:00:00Z"), 86_400_000];
const OK_BRIEF = { code: 0, output: "", ledgers: 1 };
const day = (n: number): string => new Date(T0 + n * DAY_MS).toISOString();
const runLink = (id: number): string => `/actions/runs/${String(id)}`;
const fullText = (i: FakeIssue): string => [i.title, i.body, ...i.comments.map((c) => c.body)].join("\n");

function record(api: FakeGitHub, runId: number, days: number): Promise<CliRun> {
  api.state.clock = day(days); return runFlakyLedgerCli("record-merge-group-flaky.ts", ["--run-id", String(runId), "--now", day(days)], api.url);
}

function failAndRecord(api: FakeGitHub, runId: number, days: number): Promise<CliRun> {
  addFailedMergeGroupRun(api.state, runId, new Date(T0 + days * DAY_MS - 20 * 60_000).toISOString(), ALPHA); return record(api, runId, days);
}

function view(state: FakeGitHubState, run: CliRun): { readonly brief: Readonly<Record<string, unknown>>; readonly ledgerText: string; readonly fixes: readonly FakeIssue[] } {
  const [ledgers, fixes] = [state.issues.filter((i) => i.title.trim() === LEDGER_TITLE), state.issues.filter((i) => i.title.includes(FIX_PREFIX))];
  const output = run.code === 0 ? "" : `${run.output.slice(-500)}｜假 GitHub 不认的请求：${state.unknown.join("；")}`;
  return { brief: { code: run.code, output, ledgers: ledgers.length, fixes: fixes.length }, ledgerText: ledgers.map(fullText).join("\n"), fixes };
}

function fixProblems(issue: FakeIssue | undefined): readonly string[] {
  if (issue === undefined) return ["应开出标题含「偶发失败：」的工单"];
  return unmet(`工单 #${String(issue.number)}`, [
    ["是 OPEN", issue.state === "open"],
    ["标题含测试文件名", issue.title.includes("sample-alpha.integration.test.ts")],
    ["带 ready-for-agent 标签", issue.labels.includes("ready-for-agent")],
    ["正文含完整测试路径与失败用例名", issue.body.includes(ALPHA.file) && issue.body.includes("case one")],
    ["正文含两次失败运行链接", issue.body.includes(runLink(1001)) && issue.body.includes(runLink(1002))],
  ]);
}

describe("#1096 四：合并队列偶发失败自动记台账，一周内第二次自动开单", () => {
  it("workflow_run 工作流：串行 concurrency、最小权限、只在合并队列 ci 失败时检出默认分支调 record-merge-group-flaky.ts --run-id", () => {
    const hits = cliSteps(RECORD_CLI);
    expect(hits.length === 0 ? [`没有工作流调 ${RECORD_CLI}`] : hits.flatMap(recordWorkflowProblems)).toEqual([]);
  });

  it("第 1 次失败只记台账（测试、运行链接、日期），不开工单；同一运行重跑一遍不重复记", async () => {
    await withFakeGitHub(emptyState(), async (api) => {
      const first = view(api.state, await failAndRecord(api, 1001, 0));
      const again = view(api.state, await record(api, 1001, 0));
      const mentions = (text: string): number => text.split(runLink(1001)).length - 1;
      const missing = unmet("台账", [
        ["记下测试文件名", first.ledgerText.includes("sample-alpha.integration.test.ts")],
        ["记下运行链接", first.ledgerText.includes(runLink(1001))],
        ["记下日期 2026-12-01", /2026[-/年]0?12[-/月]0?1(?!\d)/u.test(first.ledgerText)],
      ]);
      expect({ ...first.brief, missing }).toEqual({ ...OK_BRIEF, fixes: 0, missing: [] });
      expect({ ...again.brief, mentions: mentions(again.ledgerText) }).toEqual({ ...OK_BRIEF, fixes: 0, mentions: mentions(first.ledgerText) });
    });
  });

  it("7 天内第 2 次失败自动开 ready-for-agent 工单；第 3 次在这张 OPEN 工单下追加评论、不另开", async () => {
    await withFakeGitHub(emptyState(), async (api) => {
      await failAndRecord(api, 1001, 0);
      const second = view(api.state, await failAndRecord(api, 1002, 2));
      expect({ ...second.brief, fix: fixProblems(second.fixes[0]), recorded: second.ledgerText.includes(runLink(1002)) }).toEqual({ ...OK_BRIEF, fixes: 1, fix: [], recorded: true });
      const third = view(api.state, await failAndRecord(api, 1003, 3));
      const commented = (third.fixes[0]?.comments ?? []).some((c) => c.body.includes(runLink(1003)));
      expect({ ...third.brief, same: third.fixes[0]?.number === second.fixes[0]?.number, commented }).toEqual({ ...OK_BRIEF, fixes: 1, same: true, commented: true });
    });
  });

  it("超出 7 天的旧失败不计数：8 天后再失败只记台账、不开工单", async () => {
    await withFakeGitHub(emptyState(), async (api) => {
      await failAndRecord(api, 1001, 0);
      const late = view(api.state, await failAndRecord(api, 1004, 8));
      expect({ ...late.brief, recorded: late.ledgerText.includes(runLink(1004)) }).toEqual({ ...OK_BRIEF, fixes: 0, recorded: true });
    });
  });

  it("早于同名已关工单 closed_at 的旧失败不计数：关单后再失败一次只记台账、不重开也不另开", async () => {
    await withFakeGitHub(emptyState(), async (api) => {
      await failAndRecord(api, 1001, 0);
      await failAndRecord(api, 1002, 2);
      for (const issue of api.state.issues.filter((i) => i.title.includes(FIX_PREFIX))) Object.assign(issue, { state: "closed", closed_at: day(2.5) });
      const reset = view(api.state, await failAndRecord(api, 1003, 3));
      const open = reset.fixes.filter((i) => i.state === "open").length;
      expect({ ...reset.brief, open, recorded: reset.ledgerText.includes(runLink(1003)) }).toEqual({ ...OK_BRIEF, fixes: 1, open: 0, recorded: true });
    });
  });
});
