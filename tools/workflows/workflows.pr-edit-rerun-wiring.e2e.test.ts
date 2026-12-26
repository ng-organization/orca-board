// #1606 打回的测试：照 GitHub 的办法把 sync-pr-edit-ci.yml 的条件和环境变量算出来，真跑那一步的命令，
// 看它最后有没有向 GitHub 请求重跑。接口全在子进程里换成假的，不连外网。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { spawnCommand } from "../testing/fixtures/guard-runner.ts";
import { REPO_ROOT } from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import {
  evaluateExpression,
  isTruthy,
  toText,
} from "./merge-queue-expression.acceptance.integration-helper.ts";

const SCRIPT = "tools/ci-guards/github/check-pr-edit-sync.ts";
const EnvSchema = z.record(z.string(), z.unknown()).default({});
const WorkflowSchema = z.object({
  env: EnvSchema,
  jobs: z.record(
    z.string(),
    z.object({
      if: z.union([z.string(), z.boolean()]).default(true),
      env: EnvSchema,
      steps: z.array(z.object({ run: z.string().default(""), env: EnvSchema })),
    }),
  ),
});

const PULL = {
  number: 91,
  state: "open",
  merged: false,
  draft: false,
  changed_files: 1,
  updated_at: "2026-12-25T00:05:00Z",
  base: { sha: "1111111", ref: "main" },
  head: { sha: "aaaaaaa1", ref: "feat/x" },
};
const CI_RUN = {
  id: 4001,
  name: "ci",
  path: ".github/workflows/ci.yml",
  event: "pull_request",
  status: "completed",
  conclusion: "success",
  head_sha: PULL.head.sha,
  run_attempt: 1,
  run_started_at: "2026-12-25T00:00:00Z",
};
const CI_JOBS = [
  { id: 1, run_id: CI_RUN.id, name: "pr-guard", status: "completed", conclusion: "success", steps: [] },
  { id: 2, run_id: CI_RUN.id, name: "bug-regression", status: "completed", conclusion: "skipped", steps: [] },
];

/** 子进程一启动就换掉 fetch：读的照表回，写的只记到标准错误里。 */
function fakeGitHubImport(bodyNow: string): string {
  const issue = (number: number, label: string): unknown => ({
    number,
    state: "open",
    title: "工单",
    labels: [{ name: label }],
  });
  const replies = {
    "/pulls/91": { ...PULL, body: bodyNow },
    "/pulls/91/files": [{ filename: "apps/server/src/example.ts", status: "modified" }],
    "/issues/10": issue(10, "ready-for-agent"),
    "/issues/12": issue(12, "bug"),
    "/issues/91/comments": [],
    "/actions/runs": { total_count: 1, workflow_runs: [CI_RUN] },
    "/actions/runs/4001": CI_RUN,
    "/actions/runs/4001/jobs": { total_count: CI_JOBS.length, jobs: CI_JOBS },
  };
  const source = `
    const replies = ${JSON.stringify(replies)};
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname.replace(/^\\/repos\\/[^/]+\\/[^/]+/u, "");
      if (init?.method === "POST") {
        process.stderr.write("POST " + path + "\\n");
        return new Response("{}", { status: 201 });
      }
      const found = Object.hasOwn(replies, path);
      return new Response(JSON.stringify(found ? replies[path] : { message: "假 GitHub 没有 " + path }), { status: found ? 200 : 404 });
    };`;
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
}

/** 收到一次编辑事件以后，工作流请求重跑了哪几遍。 */
async function rerunsAfterEdit(bodyNow: string, changes: unknown): Promise<readonly string[]> {
  const workflow = WorkflowSchema.parse(
    parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/sync-pr-edit-ci.yml"), "utf8")),
  );
  const context = {
    github: {
      event_name: "pull_request",
      repository: "o/r",
      event: { action: "edited", number: PULL.number, changes, pull_request: { ...PULL, body: bodyNow } },
    },
    secrets: { GITHUB_TOKEN: "test-token" },
  };
  const evaluate = (expression: string): unknown =>
    evaluateExpression(/^\s*\$\{\{([\s\S]*)\}\}\s*$/u.exec(expression)?.[1] ?? expression, context);
  const fill = (raw: unknown): string =>
    String(raw).replace(/\$\{\{[\s\S]*?\}\}/gu, (slot) => toText(evaluate(slot)));

  const reruns: string[] = [];
  for (const job of Object.values(workflow.jobs)) {
    if (!isTruthy(typeof job.if === "string" ? evaluate(job.if) : job.if)) continue;
    for (const step of job.steps.filter(({ run }) => run.includes(SCRIPT))) {
      const layers = Object.entries({ ...workflow.env, ...job.env, ...step.env });
      const res = await spawnCommand({
        bin: "bash",
        args: ["-e", "-c", fill(step.run)],
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "o/r",
          NODE_OPTIONS: fakeGitHubImport(bodyNow),
          ...Object.fromEntries(layers.map(([key, raw]) => [key, fill(raw)])),
        },
      });
      expect(res.code, res.stderr).toBe(0);
      reruns.push(...(res.stderr.match(/^POST .*\/rerun$/gmu) ?? []));
    }
  }
  return reruns;
}

it("正文里的关联工单从普通单换成 bug 单，工作流真的请求重跑 ci", async () => {
  const reruns = await rerunsAfterEdit("Closes #12", { body: { from: "Closes #10" } });
  expect(reruns).toEqual(["POST /actions/runs/4001/rerun"]);
});

it("只改标题，工作流不请求重跑", async () => {
  expect(await rerunsAfterEdit("Closes #10", { title: { from: "旧标题" } })).toEqual([]);
});
