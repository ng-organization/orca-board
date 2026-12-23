// #1208 验收预写：留言一.5 的 CI 接线。只读真仓库的 .github/workflows/ci.yml，不起子进程。
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CHECK_RUN = "pnpm run check:external-scripts";
const PREVIOUS_RUN = "pnpm run check:stopgap";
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

it("#1208 留言一.5：ci.yml 的 static 有一步跑它，紧跟在 check:stopgap 后面，带 GITHUB_TOKEN，不带条件、失败就红", async () => {
  const workflow = WorkflowSchema.parse(parseYaml(await readFile(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")));
  const job = workflow.jobs.static;
  const runs = job.steps.map((step) => (step.run ?? "").trim());
  expect(runs.filter((run) => run === CHECK_RUN)).toHaveLength(1);
  expect(runs.indexOf(CHECK_RUN)).toBe(runs.indexOf(PREVIOUS_RUN) + 1);
  const step = job.steps[runs.indexOf(CHECK_RUN)];
  expect(step?.env?.["GITHUB_TOKEN"]).toMatch(TOKEN_RE);
  expect([job.if, job["continue-on-error"], step?.if, step?.["continue-on-error"]]).toEqual([undefined, undefined, undefined, undefined]);
});
