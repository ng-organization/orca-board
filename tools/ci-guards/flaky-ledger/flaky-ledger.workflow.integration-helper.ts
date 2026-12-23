// #1105 验收测试用：静态读 .github/workflows/merge-queue-flaky-ledger.yml，
// 按 GitHub 规则推演给定触发下哪些 job 会跑（job 级 if 与 needs），并列出检出步骤、run 脚本、uses 引用与 job 级权限。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import {
  evaluateExpression,
  isTruthy,
  toText,
} from "../../workflows/merge-queue-expression.acceptance.integration-helper.ts";

export const WORKFLOW_REL_PATH = ".github/workflows/merge-queue-flaky-ledger.yml";
export const REPO_ROOT = resolve(import.meta.dirname, "../../..");

const RecordSchema = z.record(z.string(), z.unknown());
const StepSchema = z.looseObject({
  uses: z.string().optional(),
  run: z.string().optional(),
  with: RecordSchema.optional(),
});
const JobSchema = z.looseObject({
  if: z.union([z.string(), z.boolean()]).optional(),
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  permissions: z.unknown().optional(),
  uses: z.string().optional(),
  steps: z.array(StepSchema).optional(),
});
const WorkflowSchema = z.looseObject({
  on: RecordSchema,
  permissions: z.unknown(),
  jobs: z.record(z.string(), JobSchema),
});
const WorkflowRunTriggerSchema = z.looseObject({
  workflows: z.array(z.string()).optional(),
  types: z.array(z.string()).optional(),
});
const DispatchTriggerSchema = z.looseObject({ inputs: RecordSchema.optional() }).nullable();

export type FlakyLedgerWorkflow = z.infer<typeof WorkflowSchema>;
type WorkflowStep = z.infer<typeof StepSchema>;

export interface LoadedFlakyLedgerWorkflow {
  readonly content: string;
  readonly wf: FlakyLedgerWorkflow;
}

/** 不给路径就是流水账自己那份；别的「主干上跑、只写一处」的工作流也用这套来验。 */
export function loadFlakyLedgerWorkflow(relPath: string = WORKFLOW_REL_PATH): LoadedFlakyLedgerWorkflow {
  const content = readFileSync(resolve(REPO_ROOT, relPath), "utf8");
  const doc = parseDocument(content);
  if (doc.errors.length > 0) {
    throw new Error(`${relPath} YAML 语法错误：${doc.errors.map((e) => e.message).join("; ")}`);
  }
  return { content, wf: WorkflowSchema.parse(doc.toJS()) };
}

export function workflowRunTrigger(wf: FlakyLedgerWorkflow): z.infer<typeof WorkflowRunTriggerSchema> {
  return WorkflowRunTriggerSchema.parse(wf.on["workflow_run"]);
}

export function dispatchInputNames(wf: FlakyLedgerWorkflow): readonly string[] {
  if (!("workflow_dispatch" in wf.on)) return [];
  return Object.keys(DispatchTriggerSchema.parse(wf.on["workflow_dispatch"] ?? null)?.inputs ?? {});
}

/** ci 跑完触发本工作流时的上下文：event 是触发 ci 的事件，conclusion 是 ci 的结论。 */
export function workflowRunContext(event: string, conclusion: string): Record<string, unknown> {
  const workflowRun = {
    id: 61_000_000_001, name: "ci", path: ".github/workflows/ci.yml", status: "completed", event, conclusion,
    head_branch: "gh-readonly-queue/main/pr-4321-bbbb", head_sha: "a".repeat(40),
  };
  return {
    github: {
      event_name: "workflow_run", ref: "refs/heads/main", repository: "acme-test/flaky-fixture",
      event: { action: "completed", workflow_run: workflowRun, repository: { default_branch: "main" } },
    },
    inputs: {},
  };
}

export function dispatchContext(): Record<string, unknown> {
  const inputs = { run_id: "61000000001" };
  return {
    github: {
      event_name: "workflow_dispatch", ref: "refs/heads/main", repository: "acme-test/flaky-fixture",
      event: { inputs, repository: { default_branch: "main" } },
    },
    inputs,
  };
}

function conditionHolds(cond: string | boolean | undefined, ctx: Readonly<Record<string, unknown>>): boolean {
  if (cond === undefined) return true;
  if (typeof cond === "boolean") return cond;
  const wrapped = /^\s*\$\{\{(?<expr>[\s\S]*)\}\}\s*$/u.exec(cond)?.groups?.["expr"];
  return isTruthy(evaluateExpression((wrapped ?? cond).trim(), ctx));
}

/** 按 needs 依赖顺序推演：job 的 needs 全部跑了且自身 if 为真才跑（与 GitHub 默认的 success() 一致）。 */
export function jobsThatRun(wf: FlakyLedgerWorkflow, ctx: Readonly<Record<string, unknown>>): readonly string[] {
  const entries = Object.entries(wf.jobs);
  const decided = new Map<string, boolean>();
  for (let pass = 0; pass < entries.length; pass += 1) {
    for (const [id, job] of entries) {
      const needs = job.needs === undefined ? [] : [job.needs].flat();
      if (decided.has(id) || !needs.every((n) => decided.has(n))) continue;
      decided.set(id, needs.every((n) => decided.get(n) === true) && conditionHolds(job.if, ctx));
    }
  }
  return entries.filter(([id]) => decided.get(id) === true).map(([id]) => id);
}

function allSteps(wf: FlakyLedgerWorkflow): readonly WorkflowStep[] {
  return Object.values(wf.jobs).flatMap((job) => job.steps ?? []);
}

export function allUsesRefs(wf: FlakyLedgerWorkflow): readonly string[] {
  const jobUses = Object.values(wf.jobs).flatMap((job) => (job.uses === undefined ? [] : [job.uses.trim()]));
  const stepUses = allSteps(wf).flatMap((step) => (step.uses === undefined ? [] : [step.uses.trim()]));
  return [...jobUses, ...stepUses];
}

export function checkoutSteps(wf: FlakyLedgerWorkflow): readonly WorkflowStep[] {
  return allSteps(wf).filter((step) => step.uses?.trim().startsWith("actions/checkout@") === true);
}

export function runScripts(wf: FlakyLedgerWorkflow): readonly string[] {
  return allSteps(wf).flatMap((step) => (step.run === undefined ? [] : [step.run]));
}

const DEFAULT_BRANCH_REF_RE =
  /^(?:main|refs\/heads\/main|\$\{\{\s*github\.event\.(?:workflow_run\.)?repository\.default_branch\s*\}\})$/u;
const SAME_REPO_RE = /^\$\{\{\s*github\.repository\s*\}\}$/u;

/** 检出步骤不指定 ref（workflow_run 下即默认分支最新提交）或显式指向默认分支，且不换仓库。 */
export function checkoutTargetsDefaultBranch(step: WorkflowStep): boolean {
  const ref = step.with?.["ref"];
  const repository = step.with?.["repository"];
  const refOk = ref === undefined || DEFAULT_BRANCH_REF_RE.test(toText(ref).trim());
  const repoOk = repository === undefined || SAME_REPO_RE.test(toText(repository).trim());
  return refOk && repoOk;
}

const PERMISSION_RANK: Readonly<Record<string, number>> = { none: 0, read: 1, write: 2 };

/** job 级 permissions 里超出顶层授权的项（写成 read-all / write-all 这类整串也算越权）。 */
export function jobPermissionEscalations(wf: FlakyLedgerWorkflow): readonly string[] {
  const top = RecordSchema.safeParse(wf.permissions);
  const topLevel = top.success ? top.data : {};
  const out: string[] = [];
  for (const [id, job] of Object.entries(wf.jobs)) {
    const parsed = job.permissions === undefined ? null : RecordSchema.safeParse(job.permissions);
    if (parsed?.success === false) out.push(`${id}: ${toText(job.permissions)}`);
    for (const [scope, level] of Object.entries(parsed?.data ?? {})) {
      const granted = PERMISSION_RANK[toText(topLevel[scope])] ?? 0;
      if ((PERMISSION_RANK[toText(level)] ?? 9) > granted) out.push(`${id}.${scope}=${toText(level)}`);
    }
  }
  return out;
}
