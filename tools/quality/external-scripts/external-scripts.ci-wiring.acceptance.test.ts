// #1208 验收预写：留言一.5 的 CI 接线。只读真仓库的 .github/workflows/ci.yml，不起子进程。
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { ignoresTrigger } from "../../ci-guards/static-report/step-condition.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CHECK_RUN = "pnpm run check:external-scripts";
const PREVIOUS_RUN = "pnpm run check:stopgap";
/** 合进主干不再重跑，别的条件都不认。 */
const JOB_IF = "github.event_name != 'push'";
const TOKEN_RE = /^\$\{\{\s*(?:secrets\.GITHUB_TOKEN|github\.token)\s*\}\}$/u;

const CondSchema = z.union([z.string(), z.boolean()]).optional();
const StepSchema = z.object({
  if: CondSchema,
  "continue-on-error": CondSchema,
  env: z.record(z.string(), z.unknown()).optional(),
  run: z.string().optional(),
});
const WorkflowSchema = z.object({
  jobs: z.looseObject({ static: z.object({ if: CondSchema, "continue-on-error": CondSchema, steps: z.array(StepSchema) }) }),
});

it("#1208 留言一.5：ci.yml 的 static 有一步跑它，紧跟在 check:stopgap 后面，带 GITHUB_TOKEN；这一步不按触发情形挑着跑，所在的 job 只有「不是 push」这一个条件，失败就红", async () => {
  const workflow = WorkflowSchema.parse(parseYaml(await readFile(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")));
  const job = workflow.jobs.static;
  const runs = job.steps.map((step) => (step.run ?? "").trim());
  expect(runs.filter((run) => run === CHECK_RUN)).toHaveLength(1);
  expect(runs.indexOf(CHECK_RUN)).toBe(runs.indexOf(PREVIOUS_RUN) + 1);
  const step = job.steps[runs.indexOf(CHECK_RUN)];
  expect(step?.env?.["GITHUB_TOKEN"]).toMatch(TOKEN_RE);
  expect(job.if).toBe(JOB_IF);
  expect([job["continue-on-error"], step?.["continue-on-error"]]).toEqual([undefined, undefined]);
  // 前面的检查红了这一步也要跑，只能靠步骤条件。
  expect(ignoresTrigger(step?.if)).toBe(true);
});
