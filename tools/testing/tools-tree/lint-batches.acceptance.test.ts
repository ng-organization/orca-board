// #845 验收预写（单元测试，只读仓库文件，不起子进程）：
// AC1 / AC3：package.json 的 lint 经 tools/run-with-ci-env.ts 调 tools/quality/ 下的分批脚本，不再单进程 eslint 全仓；
// AC3：CI static job 的 Lint 步骤与本地同走 pnpm run lint，CI 不另写一套 eslint 命令。
// 约定（脚本文件名随工人定）：分批脚本放在 tools/quality/ 下任意层级，lint 写成
//   node tools/run-with-ci-env.ts node tools/quality/<路径>.ts [固定参数]
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const LINT_SCRIPT_RE = /^node tools\/run-with-ci-env\.ts node (tools\/quality\/[\w./-]+\.ts)(?:\s+[^&|;]*)?$/u;

const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });
const StepSchema = z.object({ name: z.string().optional(), run: z.string().optional() });
const WorkflowSchema = z.object({
  jobs: z.record(z.string(), z.object({ steps: z.array(StepSchema).optional() })),
});

function readScripts(): Readonly<Record<string, string>> {
  return parseJson(readFileSync(join(REPO_ROOT, "package.json"), "utf8"), PackageSchema).scripts;
}

function readCiWorkflow(): z.infer<typeof WorkflowSchema> {
  const raw: unknown = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8"));
  return WorkflowSchema.parse(raw);
}

it("AC1 / AC3：package.json 的 lint 经 tools/run-with-ci-env.ts 调 tools/quality/ 下的分批脚本，脚本文件存在", () => {
  const lint = readScripts()["lint"] ?? "";
  const match = LINT_SCRIPT_RE.exec(lint);
  expect(match, `lint 没写成 node tools/run-with-ci-env.ts node tools/quality/<分批脚本>.ts：${lint}`).not.toBeNull();
  const scriptPath = match?.[1] ?? "";
  expect(existsSync(join(REPO_ROOT, scriptPath)), `lint 指向的脚本不存在：${scriptPath}`).toBe(true);
});

it("AC1：lint 不再是单个 eslint 进程扫全仓（命令里没有 eslint 命令、没有 . 目标、不串接多条命令）", () => {
  const lint = readScripts()["lint"] ?? "";
  const words = lint.split(/\s+/u);
  expect(words).not.toContain("eslint");
  expect(words).not.toContain(".");
  expect(lint).not.toMatch(/&&|\|\||;/u);
});

it("AC3：pnpm run check 仍经 pnpm run lint 跑 lint", () => {
  const segments = (readScripts()["check"] ?? "").split("&&").map((part) => part.trim());
  expect(segments).toContain("pnpm run lint");
});

it("AC3：CI static job 的 Lint 步骤只跑 pnpm run lint，与本地同一条命令", () => {
  const steps = readCiWorkflow().jobs["static"]?.steps ?? [];
  const lintSteps = steps.filter((step) => step.name === "Lint");
  expect(lintSteps.map((step) => step.run?.trim())).toEqual(["pnpm run lint"]);
});

it("AC3：CI 工作流里没有另写一套直接调 eslint 的步骤", () => {
  const workflow = readCiWorkflow();
  const directEslintRuns = Object.entries(workflow.jobs).flatMap(([jobName, job]) =>
    (job.steps ?? [])
      .filter((step) => /\beslint\b/u.test(step.run ?? ""))
      .map((step) => `${jobName} / ${step.name ?? "(未命名步骤)"}`),
  );
  expect(directEslintRuns).toEqual([]);
});
