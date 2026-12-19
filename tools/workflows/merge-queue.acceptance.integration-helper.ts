// #751 验收测试用：按「合并队列（merge_group）事件」读、求值、试跑 .github/workflows/*.yml。
// 只认 GitHub 公开的事件字段和工作流语法，不依赖工人尚未写出的内部文件名或函数名。
// steps.<id>.outputs.* 一律当空值：merge_group 下要用的基准 SHA 须直接取自 github.event.merge_group.*。
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { evaluateExpression, isTruthy, lookupPath, toText } from "./merge-queue-expression.acceptance.integration-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW_DIR = ".github/workflows";
export const MERGE_GROUP_BASE_SHA = "1111111111111111111111111111111111111111";
const MERGE_GROUP_HEAD_SHA = "2222222222222222222222222222222222222222";
const MERGE_GROUP_HEAD_REF = `refs/heads/gh-readonly-queue/main/pr-4242-${MERGE_GROUP_HEAD_SHA}`;
const FAKE_REPOSITORY = "example-org/orca-board";

const ScalarSchema = z.union([z.string(), z.number(), z.boolean()]);
const EnvSchema = z.record(z.string(), ScalarSchema).optional();
const CondSchema = z.union([z.string(), z.boolean(), z.number()]).optional();
const RecordSchema = z.record(z.string(), z.unknown());
const StepSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  if: CondSchema,
  uses: z.string().optional(),
  run: z.string().optional(),
  with: RecordSchema.optional(),
  env: EnvSchema,
  "continue-on-error": CondSchema,
});
const JobSchema = z.object({
  name: z.string().optional(),
  if: CondSchema,
  permissions: z.unknown().optional(),
  env: EnvSchema,
  "continue-on-error": CondSchema,
  steps: z.array(StepSchema).default([]),
});
const WorkflowSchema = z.object({
  on: z.unknown(),
  permissions: z.unknown().optional(),
  env: EnvSchema,
  jobs: z.record(z.string(), JobSchema),
});

/** #617 的验收测试在这两个结构上加 needs、strategy、timeout-minutes 等字段复用。 */
export { StepSchema as WorkflowStepSchema, JobSchema as WorkflowJobSchema };
export type WorkflowStep = z.infer<typeof StepSchema>;
export type WorkflowJob = z.infer<typeof JobSchema>;
type Workflow = z.infer<typeof WorkflowSchema>;
type Env = Readonly<Record<string, string>>;

export interface LoadedWorkflow {
  readonly path: string;
  readonly content: string;
  readonly root: Readonly<Record<string, unknown>>;
  readonly workflow: Workflow;
}

export function loadWorkflow(relPath: string): LoadedWorkflow {
  const content = readFileSync(join(REPO_ROOT, relPath), "utf8");
  const root = RecordSchema.parse(parseYaml(content));
  return { path: relPath, content, root, workflow: WorkflowSchema.parse(root) };
}

export function loadAllWorkflows(): readonly LoadedWorkflow[] {
  return readdirSync(join(REPO_ROOT, WORKFLOW_DIR))
    .filter((name) => /\.ya?ml$/u.test(name))
    .sort()
    .map((name) => loadWorkflow(`${WORKFLOW_DIR}/${name}`));
}

/** 按 GitHub 回报的检查名（job.name，没有就用 job id）找 job。 */
export function findJobsByCheckName(wf: LoadedWorkflow, checkName: string): readonly WorkflowJob[] {
  return Object.entries(wf.workflow.jobs)
    .filter(([jobId, job]) => (job.name ?? jobId) === checkName)
    .map(([, job]) => job);
}

function mergeGroupContext(env: Env): Readonly<Record<string, unknown>> {
  const mergeGroup = {
    base_sha: MERGE_GROUP_BASE_SHA,
    head_sha: MERGE_GROUP_HEAD_SHA,
    base_ref: "refs/heads/main",
    head_ref: MERGE_GROUP_HEAD_REF,
    head_commit: { id: MERGE_GROUP_HEAD_SHA, tree_id: MERGE_GROUP_HEAD_SHA },
  };
  return {
    github: {
      event_name: "merge_group",
      ref: MERGE_GROUP_HEAD_REF,
      ref_name: MERGE_GROUP_HEAD_REF.slice("refs/heads/".length),
      sha: MERGE_GROUP_HEAD_SHA,
      base_ref: "",
      head_ref: "",
      repository: FAKE_REPOSITORY,
      token: "ghs_acceptance_fake_token",
      event: {
        action: "checks_requested",
        merge_group: mergeGroup,
        repository: { full_name: FAKE_REPOSITORY, default_branch: "main" },
      },
    },
    secrets: { GITHUB_TOKEN: "ghs_acceptance_fake_token" },
    runner: { os: "Linux", arch: "X64", temp: "/tmp/runner-temp" },
    env,
    steps: {},
    needs: {},
    vars: {},
    inputs: {},
    matrix: {},
  };
}

function evaluate(expr: string, env: Env): unknown {
  return evaluateExpression(expr, mergeGroupContext(env));
}

/** 把文本里的 ${{ ... }} 按 merge_group 事件换成值（GitHub 运行前做的同一件事）。 */
export function interpolateUnderMergeGroup(text: string, env: Env = {}): string {
  return text.replace(/\$\{\{([\s\S]*?)\}\}/gu, (slot: string) => toText(evaluate(slot.slice(3, -2), env)));
}

/** if / continue-on-error 这类条件在 merge_group 事件下是否为真；未写时取 fallback。 */
export function conditionUnderMergeGroup(cond: string | boolean | number | undefined, fallback: boolean): boolean {
  if (cond === undefined) return fallback;
  if (typeof cond !== "string") return isTruthy(cond);
  const wrapped = /^\s*\$\{\{([\s\S]*)\}\}\s*$/u.exec(cond);
  if (wrapped?.[1] !== undefined) return isTruthy(evaluate(wrapped[1], {}));
  return cond.includes("${{") ? isTruthy(interpolateUnderMergeGroup(cond)) : isTruthy(evaluate(cond, {}));
}

function resolveEnvLayers(layers: readonly (Readonly<Record<string, string | number | boolean>> | undefined)[]): Env {
  const env: Record<string, string> = {};
  for (const layer of layers) {
    for (const [key, raw] of Object.entries(layer ?? {})) {
      env[key] = interpolateUnderMergeGroup(String(raw), env);
    }
  }
  return env;
}

const STUB_COMMANDS = ["pnpm", "node", "npx"] as const;
const STUB_SCRIPT = [
  "#!/bin/sh",
  "{",
  "  printf '%s' \"$(basename \"$0\")\"",
  "  for arg in \"$@\"; do printf '\\037%s' \"$arg\"; done",
  "  printf '\\n'",
  "} >> \"$ACCEPTANCE_CALL_LOG\"",
  "",
].join("\n");

export interface StepRunResult {
  readonly exitCode: number | null;
  readonly stderr: string;
  /** 每次调用 pnpm / node / npx 记一条：[命令名, ...参数]。 */
  readonly calls: readonly (readonly string[])[];
}

/** 在 bash 里按 merge_group 事件真跑一步的 run 脚本；pnpm / node / npx 换成只记参数的替身。 */
export function runStepUnderMergeGroup(wf: LoadedWorkflow, job: WorkflowJob, step: WorkflowStep): StepRunResult {
  const work = mkdtempSync(join(tmpdir(), "orca-acceptance-751-"));
  try {
    const binDir = join(work, "bin");
    mkdirSync(binDir);
    for (const cmd of STUB_COMMANDS) {
      writeFileSync(join(binDir, cmd), STUB_SCRIPT);
      chmodSync(join(binDir, cmd), 0o755);
    }
    const callLog = join(work, "calls.log");
    const eventPath = join(work, "event.json");
    writeFileSync(callLog, "");
    writeFileSync(eventPath, JSON.stringify(lookupPath(mergeGroupContext({}), ["github", "event"])));
    const env = resolveEnvLayers([wf.workflow.env, job.env, step.env]);
    const scriptPath = join(work, "step.sh");
    writeFileSync(scriptPath, interpolateUnderMergeGroup(step.run ?? "", env));
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", scriptPath], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: work,
        CI: "true",
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "merge_group",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REF: MERGE_GROUP_HEAD_REF,
        GITHUB_REF_NAME: MERGE_GROUP_HEAD_REF.slice("refs/heads/".length),
        GITHUB_SHA: MERGE_GROUP_HEAD_SHA,
        GITHUB_BASE_REF: "",
        GITHUB_HEAD_REF: "",
        GITHUB_REPOSITORY: FAKE_REPOSITORY,
        GITHUB_OUTPUT: join(work, "github-output"),
        GITHUB_ENV: join(work, "github-env"),
        GITHUB_STEP_SUMMARY: join(work, "step-summary"),
        RUNNER_TEMP: work,
        ACCEPTANCE_CALL_LOG: callLog,
        ...env,
      },
    });
    const calls = readFileSync(callLog, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => line.split("\u001f"));
    return { exitCode: result.status, stderr: result.stderr, calls };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
