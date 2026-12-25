// #617 验收测试用：按 push(main)、普通 PR、检查调整 PR、合并队列 merge_group 四种触发读 .github/workflows/ci.yml，
// 求值 if / ${{ }}（含 needs、matrix、strategy 与 success()/failure()/cancelled()），展开 strategy.matrix，
// 并在 bash 里真跑一步的 run 脚本（pnpm / npx / git / gh / curl / wget 换成只记参数的替身，node 视情况换）。
// 只认 GitHub 公开的事件字段和工作流语法，不依赖工人尚未写出的 job 名、文件名或函数名。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  evaluateExpression,
  isTruthy,
  toText,
  type StatusFlags,
} from "../../workflows/merge-queue-expression.acceptance.integration-helper.ts";
import { WorkflowJobSchema, WorkflowStepSchema } from "../../workflows/merge-queue.acceptance.integration-helper.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
export const CI_PATH = ".github/workflows/ci.yml";
export const SHA = {
  pushBefore: "3".repeat(40),
  prBase: "4".repeat(40),
  prMergeBase: "5".repeat(40),
  prHead: "6".repeat(40),
  mergeGroupBase: "1".repeat(40),
  head: "2".repeat(40),
  movedHead: "7".repeat(40),
} as const;
export const ALL_OK: StatusFlags = { success: true, failure: false, cancelled: false };

export type ScenarioName =
  | "push-main" | "pr-normal" | "pr-check-adjustment" | "merge-group" | "pr-draft" | "pr-ready"
  // #1654：目标分支不是默认分支（含只差大小写）、pr-guard 现查到的头已经不是事件里的头。
  | "pr-other-base" | "pr-base-case" | "pr-head-moved";
export const SCENARIOS: readonly ScenarioName[] = ["push-main", "pr-normal", "pr-check-adjustment", "merge-group"];

/** PR 触发的事件字段：event.action、pull_request.draft、PR 守卫判出的 mode；不是 PR 的触发没有这一格。 */
interface PullRequestFacts {
  readonly action: string;
  readonly draft: boolean;
  readonly mode: "normal" | "check-adjustment";
  readonly baseRef?: string;
  readonly guardHeadSha?: string;
}

const SCENARIO_FACTS: Readonly<Record<ScenarioName, { readonly event: string; readonly pr?: PullRequestFacts }>> = {
  "push-main": { event: "push" },
  "pr-normal": { event: "pull_request", pr: { action: "synchronize", draft: false, mode: "normal" } },
  "pr-check-adjustment": { event: "pull_request", pr: { action: "synchronize", draft: false, mode: "check-adjustment" } },
  "pr-draft": { event: "pull_request", pr: { action: "synchronize", draft: true, mode: "normal" } },
  "pr-ready": { event: "pull_request", pr: { action: "ready_for_review", draft: false, mode: "normal" } },
  "merge-group": { event: "merge_group" },
  "pr-other-base": { event: "pull_request", pr: { action: "synchronize", draft: false, mode: "normal", baseRef: "feat/other" } },
  "pr-base-case": { event: "pull_request", pr: { action: "synchronize", draft: false, mode: "normal", baseRef: "Main" } },
  "pr-head-moved": { event: "pull_request", pr: { action: "synchronize", draft: false, mode: "normal", guardHeadSha: SHA.movedHead } },
};
const FAKE_REPOSITORY = "example-org/orca-board";
const FAKE_TOKEN = "ghs_acceptance_fake_token";
const MERGE_GROUP_REF = `refs/heads/gh-readonly-queue/main/pr-4242-${SHA.head}`;
const RecordSchema = z.record(z.string(), z.unknown());
const StepSchema = WorkflowStepSchema.extend({ shell: z.string().optional() });
const JobSchema = WorkflowJobSchema.extend({
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  uses: z.string().optional(),
  strategy: z.object({ matrix: z.unknown().optional(), "max-parallel": z.unknown().optional() }).optional(),
  "timeout-minutes": z.unknown().optional(),
  "runs-on": z.unknown().optional(),
  outputs: z.record(z.string(), z.string()).optional(),
  steps: z.array(StepSchema).default([]),
});
const CiSchema = z.object({ env: WorkflowJobSchema.shape.env, jobs: z.record(z.string(), JobSchema) });

export type CiStep = z.infer<typeof StepSchema>;
export type CiJob = z.infer<typeof JobSchema>;
type Cond = CiStep["if"];
type EnvLayer = CiStep["env"];

export interface CiWorkflow {
  readonly content: string;
  readonly root: Readonly<Record<string, unknown>>;
  readonly env: EnvLayer;
  readonly jobs: Readonly<Record<string, CiJob>>;
}

export function loadCi(): CiWorkflow {
  const content = readFileSync(join(REPO_ROOT, CI_PATH), "utf8");
  const root = RecordSchema.parse(parseYaml(content));
  const parsed = CiSchema.parse(root);
  return { content, root, env: parsed.env, jobs: parsed.jobs };
}

export function needsOf(job: CiJob | undefined): readonly string[] {
  const needs = job?.needs;
  if (needs === undefined) return [];
  return typeof needs === "string" ? [needs] : needs;
}

/** 普通 PR / 检查调整 PR 下 tools/check-pr-guard.ts evaluate-local 写进 $GITHUB_OUTPUT 的值（其余触发为 null）。 */
export function prGuardOutputs(scenario: ScenarioName): Readonly<Record<string, string>> | null {
  const pr = SCENARIO_FACTS[scenario].pr;
  if (pr === undefined) return null;
  return {
    mode: pr.mode,
    is_bug: "true",
    base_sha: SHA.prBase,
    merge_base_sha: SHA.prMergeBase,
    head_sha: pr.guardHeadSha ?? SHA.prHead,
  };
}

/** 覆盖 GitHub 上下文里的事件名或草稿字段，用来模拟字段缺失或异常取值。 */
export interface ContextOverrides {
  readonly eventName?: string;
  readonly hasDraftOverride?: boolean;
  readonly draft?: unknown;
}

export function eventNameOf(scenario: ScenarioName, overrides?: ContextOverrides): string {
  return overrides?.eventName ?? SCENARIO_FACTS[scenario].event;
}

function githubContext(scenario: ScenarioName, overrides?: ContextOverrides): Readonly<Record<string, unknown>> {
  const repository = { full_name: FAKE_REPOSITORY, default_branch: "main" };
  const common = { repository: FAKE_REPOSITORY, token: FAKE_TOKEN, sha: SHA.head, event_name: eventNameOf(scenario, overrides) };
  if (scenario === "push-main") {
    const event = { before: SHA.pushBefore, after: SHA.head, ref: "refs/heads/main", repository };
    return { ...common, ref: "refs/heads/main", ref_name: "main", base_ref: "", head_ref: "", event };
  }
  if (scenario === "merge-group") {
    const mergeGroup = { base_sha: SHA.mergeGroupBase, head_sha: SHA.head, base_ref: "refs/heads/main", head_ref: MERGE_GROUP_REF };
    const event = { action: "checks_requested", merge_group: mergeGroup, repository };
    const refName = MERGE_GROUP_REF.slice("refs/heads/".length);
    return { ...common, ref: MERGE_GROUP_REF, ref_name: refName, base_ref: "", head_ref: "", event };
  }
  const draftValue = overrides?.hasDraftOverride === true ? overrides.draft : (SCENARIO_FACTS[scenario].pr?.draft ?? false);
  const pullRequest = {
    number: 4242,
    base: { sha: SHA.prBase, ref: SCENARIO_FACTS[scenario].pr?.baseRef ?? "main" },
    head: { sha: SHA.prHead, ref: "feat/4242" },
    labels: [],
    ...(draftValue === undefined ? {} : { draft: draftValue }),
  };
  const event = { action: SCENARIO_FACTS[scenario].pr?.action ?? "", number: 4242, pull_request: pullRequest, repository };
  const ref = "refs/pull/4242/merge";
  return { ...common, ref, ref_name: "4242/merge", base_ref: pullRequest.base.ref, head_ref: "feat/4242", event };
}

/** 求值所需的上下文：哪种触发、needs / matrix / strategy / steps / env，以及状态函数的取值。 */
export interface Scope {
  readonly scenario: ScenarioName;
  readonly needs: Readonly<Record<string, unknown>>;
  readonly matrix: Readonly<Record<string, unknown>>;
  readonly strategy: Readonly<Record<string, unknown>>;
  readonly steps: Readonly<Record<string, unknown>>;
  readonly env: Readonly<Record<string, string>>;
  readonly status: StatusFlags;
  readonly overrides?: ContextOverrides;
}

export function evaluateIn(expr: string, scope: Scope): unknown {
  const ctx = {
    github: githubContext(scope.scenario, scope.overrides),
    secrets: { GITHUB_TOKEN: FAKE_TOKEN },
    runner: { os: "Linux", arch: "X64", temp: "/tmp/runner-temp" },
    vars: {},
    inputs: {},
    job: {},
    env: scope.env,
    steps: scope.steps,
    needs: scope.needs,
    matrix: scope.matrix,
    strategy: scope.strategy,
  };
  return evaluateExpression(expr, ctx, scope.status);
}

export function interpolateIn(text: string, scope: Scope): string {
  return text.replace(/\$\{\{([\s\S]*?)\}\}/gu, (slot: string) => toText(evaluateIn(slot.slice(3, -2), scope)));
}

const STATUS_FN_RE = /\b(?:success|failure|cancelled|always)\s*\(/iu;

/** job / step 的 if：没写状态函数时按 GitHub 规则隐含 success() &&。 */
export function isActive(cond: Cond, scope: Scope): boolean {
  if (cond === undefined) return scope.status.success;
  if (typeof cond !== "string") return isTruthy(cond);
  const expr = unwrap(cond);
  const value = isTruthy(evaluateIn(expr, scope));
  return STATUS_FN_RE.test(expr) ? value : scope.status.success && value;
}

/** continue-on-error 这类开关：未写为假。 */
export function isOn(cond: Cond, scope: Scope): boolean {
  if (cond === undefined) return false;
  return typeof cond === "string" ? isTruthy(evaluateIn(unwrap(cond), scope)) : isTruthy(cond);
}

export function layerEnv(layers: readonly EnvLayer[], scope: Scope): Readonly<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const layer of layers) {
    for (const [key, raw] of Object.entries(layer ?? {})) {
      env[key] = interpolateIn(String(raw), { ...scope, env });
    }
  }
  return env;
}

export function unwrap(cond: string): string {
  return /^\s*\$\{\{([\s\S]*)\}\}\s*$/u.exec(cond)?.[1] ?? cond;
}

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const STUBBED = ["pnpm", "npx", "git", "gh", "curl", "wget"] as const;
const ENV_KEY_RE = /^[A-Za-z_]\w*$/u;

/** 替身默认只记参数、退出码 0；参数里含 when 这段文字的调用改为印出 stdout 并按 exitCode 退出。 */
export interface StubReply {
  readonly when: string;
  readonly stdout: string;
  readonly exitCode: number;
}

function stubBody(name: string, replies: readonly StubReply[]): string {
  const record = `{ printf '%s' ${name}; for a in "$@"; do printf '\\037%s' "$a"; done; printf '\\n'; } >> "$ACCEPTANCE_CALL_LOG"`;
  const cases = replies.map((r) => `case "$*" in *${quote(r.when)}*) printf '%s' ${quote(r.stdout)}; exit ${String(r.exitCode)};; esac`);
  return ["#!/bin/sh", record, ...cases, ""].join("\n");
}

/** 要在 bash 里跑的一步：展开好的 run 文本、这一步的 env、shell。 */
export interface BashStep {
  readonly script: string;
  readonly env: Readonly<Record<string, string>>;
  readonly shell?: string;
}

export interface BashRun {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** 每次调用替身记一条：[命令名, ...参数]。 */
  readonly calls: readonly (readonly string[])[];
  /** 这一步写进 $GITHUB_OUTPUT 的值（支持 k=v 与 k<<EOF 两种写法）。 */
  readonly outputs: Readonly<Record<string, string>>;
}

function parseGithubOutput(text: string): Readonly<Record<string, string>> {
  const outputs: Record<string, string> = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const heredoc = /^([^=<]+)<<(.+)$/u.exec(line);
    if (heredoc?.[1] !== undefined && heredoc[2] !== undefined) {
      const end = lines.indexOf(heredoc[2], i + 1);
      const stop = end < 0 ? lines.length : end;
      outputs[heredoc[1]] = lines.slice(i + 1, stop).join("\n");
      i = stop;
    } else if (line.includes("=")) {
      outputs[line.slice(0, line.indexOf("="))] = line.slice(line.indexOf("=") + 1);
    }
  }
  return outputs;
}

function readIfExists(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function shellArgs(shell: string | undefined, scriptPath: string): readonly string[] {
  if (shell === undefined || shell === "bash") return ["bash", "--noprofile", "--norc", "-eo", "pipefail", scriptPath];
  if (shell === "sh") return ["sh", "-e", scriptPath];
  throw new Error(`验收测试只会跑 bash / sh 写的步骤，不认识 shell: ${shell}`);
}

/** 驱动脚本里的一行：在子 shell 里带上这一步的 env 跑它，记下退出码与 stderr。 */
function driverLine(step: BashStep, dir: string): string {
  const exports = Object.entries(step.env)
    .filter(([key]) => ENV_KEY_RE.test(key))
    .map(([key, value]) => `export ${key}=${quote(value)}`);
  exports.push(`export ACCEPTANCE_CALL_LOG=${quote(join(dir, "calls.log"))}`, `export GITHUB_OUTPUT=${quote(join(dir, "out"))}`);
  const cmd = shellArgs(step.shell, join(dir, "step.sh")).map(quote).join(" ");
  return `( ${exports.join("; ")}; ${cmd} ) >${quote(join(dir, "stdout"))} 2>${quote(join(dir, "stderr"))}; echo $? > ${quote(join(dir, "code"))}`;
}

function collect(dir: string): BashRun {
  const code = readIfExists(join(dir, "code")).trim();
  const calls = readFileSync(join(dir, "calls.log"), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.split("\u001f"));
  const outputs = parseGithubOutput(readIfExists(join(dir, "out")));
  const [stdout, stderr] = [readIfExists(join(dir, "stdout")), readIfExists(join(dir, "stderr"))];
  return { exitCode: code === "" ? null : Number(code), stdout, stderr, calls, outputs };
}

/**
 * 按给定触发在 bash 里依次真跑几步（一个 bash 驱动、每步一个子 shell，彼此不传 env）；
 * realNode 为真时 node 用真的（汇总 job 的判红逻辑要真跑），否则 node 也换成替身。
 */
export function runBashSteps(
  steps: readonly BashStep[],
  opts: {
    readonly scenario: ScenarioName;
    readonly realNode: boolean;
    readonly replies?: readonly StubReply[];
    readonly eventName?: string;
  },
): readonly BashRun[] {
  if (steps.length === 0) return [];
  const work = mkdtempSync(join(tmpdir(), "orca-acceptance-617-"));
  try {
    const binDir = join(work, "bin");
    mkdirSync(binDir);
    for (const cmd of opts.realNode ? STUBBED : [...STUBBED, "node"]) {
      writeFileSync(join(binDir, cmd), stubBody(cmd, opts.replies ?? []));
      chmodSync(join(binDir, cmd), 0o755);
    }
    const dirs = steps.map((step, i) => {
      const dir = join(work, `step-${String(i)}`);
      mkdirSync(dir);
      writeFileSync(join(dir, "step.sh"), step.script);
      writeFileSync(join(dir, "calls.log"), "");
      return dir;
    });
    writeFileSync(join(work, "driver.sh"), steps.map((step, i) => driverLine(step, dirs[i] ?? work)).join("\n"));
    const nodeDir = opts.realNode ? `:${dirname(process.execPath)}` : "";
    spawnSync("bash", ["--noprofile", "--norc", join(work, "driver.sh")], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        PATH: `${binDir}${nodeDir}:/usr/bin:/bin`,
        HOME: work,
        CI: "true",
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: opts.eventName ?? SCENARIO_FACTS[opts.scenario].event,
        GITHUB_REPOSITORY: FAKE_REPOSITORY,
        GITHUB_ENV: join(work, "github-env"),
        GITHUB_PATH: join(work, "github-path"),
        GITHUB_STEP_SUMMARY: join(work, "step-summary"),
        RUNNER_TEMP: work,
      },
    });
    return dirs.map(collect);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
