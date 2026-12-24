// 把 ci.yml 里一个任务从头到尾照 GitHub 的规则走一遍：步骤按前面的成败判 if、continue-on-error，
// RUNNER_TEMP / GITHUB_ENV / GITHUB_STEP_SUMMARY 整个任务共用；pnpm 等是替身，可以指定哪条命令、哪一步失败。
// 第一个检查步骤之前的步骤（准备步骤）里 node 也是替身、不跑仓库的安装脚本；从它起 node 用真的，好让收尾步骤真印出字来。
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALL_OK,
  parseGithubOutput,
  prGuardOutputs,
  runBashSteps,
  type BashRun,
  type BashStep,
  type CiStep,
  type CiWorkflow,
  type ScenarioName,
  type Scope,
  type StubReply,
} from "../../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { runStep, type StepResult } from "../../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";

const GUARD_EVALUATE_RE = /tools\/check-pr-guard\.ts\b[\s\S]*\bevaluate-local\b/u;
/** 调仓库安装脚本的整行换成 true；同一步里别的行照跑。 */
const INSTALL_LINE_RE = /^.*\btools\/install-[\w-]+\.sh\b.*$/gmu;
const HOOKS_REPLY: StubReply = { when: "config --get core.hooksPath", stdout: ".githooks\n", exitCode: 0 };

export interface JobStep {
  readonly index: number;
  /** 这一步可以用哪些叫法认出来：name、用的 action、id。 */
  readonly labels: readonly string[];
  readonly ran: boolean;
  /** ci.yml 里原样的 run 文本；uses 步骤没有。 */
  readonly run: string | undefined;
  readonly calls: readonly (readonly string[])[];
  readonly output: string;
}

export interface JobResult {
  readonly red: boolean;
  readonly steps: readonly JobStep[];
  /** 写进 GITHUB_STEP_SUMMARY 的字。 */
  readonly summary: string;
}

export interface JobOptions {
  /** 参数里含 when 的命令按它退出。 */
  readonly replies?: readonly StubReply[];
  /** 让这一步（按下标）直接失败。 */
  readonly failStep?: number;
  /** 从这一步（按下标）起 node 用真的；不给就全程替身。 */
  readonly realNodeFrom?: number;
}

const readIfExists = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");

function labelsOf(step: CiStep): readonly string[] {
  return [step.name, step.uses?.split("@")[0], step.id].filter((label): label is string => label !== undefined);
}

function execStep(bash: BashStep, index: number, scenario: ScenarioName, jobDir: string, options: JobOptions): BashRun {
  if (options.failStep === index) return { exitCode: 1, stdout: "", stderr: "", calls: [], outputs: {} };
  const script = bash.script.replaceAll(INSTALL_LINE_RE, "true");
  const realNode = index >= (options.realNodeFrom ?? Number.POSITIVE_INFINITY);
  const replies = [HOOKS_REPLY, ...(options.replies ?? [])];
  const [run] = runBashSteps([{ ...bash, script }], { scenario, realNode, replies, jobDir });
  if (run === undefined) throw new Error("runBashSteps 没返回结果");
  return GUARD_EVALUATE_RE.test(bash.script) ? { ...run, outputs: prGuardOutputs(scenario) ?? {} } : run;
}

/**
 * 整个任务全绿走一遍，真跑到的步骤（认 ci.yml 里原样的 run 文本）。static 的检查步骤带着「准备步骤都成了」这类条件，
 * 单看这一步判不出跑不跑。
 */
export function stepsRunWhenGreen(ci: CiWorkflow, jobId: string, scenario: ScenarioName): ReadonlySet<string> {
  return new Set(runJob(ci, jobId, scenario).steps.flatMap((step) => (step.ran && step.run !== undefined ? [step.run] : [])));
}

export function runJob(ci: CiWorkflow, jobId: string, scenario: ScenarioName, options: JobOptions = {}): JobResult {
  const job = ci.jobs[jobId];
  if (job === undefined) throw new Error(`ci.yml 里没有任务 ${jobId}`);
  const jobDir = mkdtempSync(join(tmpdir(), "orca-acceptance-job-"));
  try {
    let state: StepResult = { failed: false, steps: {}, line: null, output: "" };
    const steps: JobStep[] = [];
    for (const [index, raw] of job.steps.entries()) {
      // uses 步骤本机跑不了，当成一条什么都不做的命令，才能让它失败。
      const step: CiStep = raw.run === undefined ? { ...raw, run: "true" } : raw;
      const env = { ...job.env, ...parseGithubOutput(readIfExists(join(jobDir, "github-env"))) };
      const status = { ...ALL_OK, success: !state.failed, failure: state.failed };
      const pre: Scope = { scenario, needs: {}, matrix: {}, strategy: {}, steps: state.steps, env: {}, status, runnerTemp: jobDir };
      const ran: BashRun[] = [];
      state = runStep(ci, { ...job, env }, step, index, pre, (bash) => {
        const result = execStep(bash, index, scenario, jobDir, options);
        ran.push(result);
        return result;
      });
      const [done] = ran;
      steps.push({ index, run: raw.run, labels: labelsOf(raw), ran: done !== undefined, calls: done?.calls ?? [], output: state.output });
    }
    return { red: state.failed, steps, summary: readIfExists(join(jobDir, "step-summary")) };
  } finally {
    rmSync(jobDir, { recursive: true, force: true });
  }
}
