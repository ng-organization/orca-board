import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { ignoresTrigger } from "../../ci-guards/static-report/step-condition.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CHECK_SCRIPT = "tools/quality/check-comments.ts";
const CHECK_RUN = "pnpm run check:comments";

const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });
const CondSchema = z.union([z.string(), z.boolean()]).optional();
const StepSchema = z.object({
  if: CondSchema,
  "continue-on-error": CondSchema,
  run: z.string().optional(),
});
const WorkflowSchema = z.object({
  jobs: z.looseObject({
    static: z.object({
      if: CondSchema,
      "continue-on-error": CondSchema,
      steps: z.array(StepSchema),
    }),
  }),
});

describe("接线：推之前那条命令和 GitHub 静态检查跑同一份程序", () => {
  it("package.json 有 check:comments 指向 tools/quality/check-comments.ts，并接进 pnpm run check", async () => {
    const pkg = parseJson(await readFile(join(REPO_ROOT, "package.json"), "utf8"), PackageSchema);
    expect(pkg.scripts["check:comments"] ?? "").toContain(CHECK_SCRIPT);
    const steps = (pkg.scripts["check"] ?? "").split("&&").map((part) => part.trim());
    expect(steps.filter((step) => step === CHECK_RUN)).toHaveLength(1);
  });

  it("tools/quality/push/check-push.ts 调用同一份 tools/quality/check-comments.ts", async () => {
    const source = await readFile(join(REPO_ROOT, "tools/quality/push/check-push.ts"), "utf8");
    expect(source).toContain(CHECK_SCRIPT);
  });

  it(".github/workflows/ci.yml 的 static 跑 pnpm run check:comments，前面红了照跑、失败就红", async () => {
    const workflow = WorkflowSchema.parse(
      parseYaml(await readFile(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")),
    );
    const job = workflow.jobs.static;
    const matched = job.steps.filter((step) => (step.run ?? "").trim() === CHECK_RUN);
    expect(matched).toHaveLength(1);
    const step = matched[0];
    expect([job["continue-on-error"], step?.["continue-on-error"]]).toEqual([undefined, undefined]);
    expect(ignoresTrigger(step?.if)).toBe(true);
  });
});
