// #1836 预写测试（工作目录与 git 边界：没提交的改动、没有改过任何代码文件、拿不到 origin/main，说得清且不误报绿）：
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runRealGit } from "../../testing/fixtures/guard-runner.ts";
import {
  ALL_STEPS,
  collectLintedTargets,
  createPushFixtureSuite,
  detectReportedFailedSteps,
  disposePushFixtureSuite,
  prepareIsolatedRun,
  runCheckPush,
  type PushFixtureSuite,
} from "./check-push-test-fixture.ts";

let suite: PushFixtureSuite;

beforeAll(async () => {
  suite = await createPushFixtureSuite();
});

afterAll(async () => {
  await disposePushFixtureSuite(suite);
});

it("有没提交的改动时：说清查的是什么且不改任何文件，未提交代码文件的 lint 毛病照拦不误报绿，已删文件不传给 eslint", async () => {
  const isolated = await prepareIsolatedRun(suite);
  const gitEnv = { HOME: join(isolated.runRoot, "home"), PATH: isolated.suite.binDir };
  const gitBin = isolated.suite.realGitPath;
  await mkdir(gitEnv.HOME, { recursive: true });
  await runRealGit(gitBin, isolated.repoDir, ["checkout", "-q", "-B", "chore/dirty-only", "origin/main"], gitEnv);
  await writeFile(join(isolated.repoDir, "packages/sample/src/unchanged.ts"), "export const unchangedValue = 99;\n", "utf8");
  await writeFile(join(isolated.repoDir, "packages/sample/src/untracked-dirty.ts"), "export const dirty = 1;\n", "utf8");
  await unlink(join(isolated.repoDir, "packages/sample/src/to-delete.ts"));
  const beforePorcelain = await runRealGit(gitBin, isolated.repoDir, ["status", "--porcelain"], gitEnv);

  const red = await runCheckPush(isolated, {
    plan: { lint: { kind: "exit", code: 1, message: "packages/sample/src/untracked-dirty.ts:1:1 DIRTY_LINT_ERR" } },
  });
  const afterPorcelain = await runRealGit(gitBin, isolated.repoDir, ["status", "--porcelain"], gitEnv);

  expect(red.entryExists, "缺少 tools/quality/push/check-push.ts").toBe(true);
  expect(afterPorcelain).toBe(beforePorcelain);
  expect(red.exitCode).not.toBe(0);
  expect(red.output).toMatch(/未提交|工作目录|没提交|uncommitted|working/iu);
  expect(collectLintedTargets(red.invocations, isolated.repoDir)).toEqual([
    "packages/sample/src/unchanged.ts",
    "packages/sample/src/untracked-dirty.ts",
  ]);
  expect(red.output).toContain("DIRTY_LINT_ERR");
});

it("没有改过任何代码文件时：不起 eslint 扫全仓或扫文档并说明清楚，其余七步照跑且有红必拦不误报绿", async () => {
  const isolated = await prepareIsolatedRun(suite);
  const gitEnv = { HOME: join(isolated.runRoot, "home"), PATH: isolated.suite.binDir };
  const gitBin = isolated.suite.realGitPath;
  await mkdir(gitEnv.HOME, { recursive: true });
  await runRealGit(gitBin, isolated.repoDir, ["checkout", "-q", "-B", "chore/docs-only", "origin/main"], gitEnv);
  await unlink(join(isolated.repoDir, "packages/sample/src/to-delete.ts"));
  await mkdir(join(isolated.repoDir, "docs"), { recursive: true });
  await writeFile(join(isolated.repoDir, "docs/only-doc.md"), "# doc only\n", "utf8");
  await runRealGit(gitBin, isolated.repoDir, ["add", "-A"], gitEnv);
  await runRealGit(
    gitBin,
    isolated.repoDir,
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "docs"],
    gitEnv,
  );

  const green = await runCheckPush(isolated);
  const nonLintSteps = ALL_STEPS.filter((s) => s !== "lint");
  expect(green.entryExists, "缺少 tools/quality/push/check-push.ts").toBe(true);
  expect(green.exitCode, green.output).toBe(0);
  expect(green.invocations.filter((i) => i.step === "lint")).toEqual([]);
  expect([...new Set(green.invocations.map((i) => i.step))].sort()).toEqual([...nonLintSteps].sort());

  const red = await runCheckPush(isolated, {
    plan: { glossary: { kind: "exit", code: 1, message: "docs/only-doc.md:1:1 DOCS_GLOSSARY_ERR" } },
  });
  expect(red.exitCode).not.toBe(0);
  expect([...detectReportedFailedSteps(red.output)]).toEqual(["glossary"]);
});

it("拿不到 origin/main（缺远端引用或无共同祖先）时：明确报出 origin/main 原因并以非 0 退出，绝不误报绿", async () => {
  const missingRef = await prepareIsolatedRun(suite);
  const gitEnv1 = { HOME: join(missingRef.runRoot, "home"), PATH: missingRef.suite.binDir };
  await mkdir(gitEnv1.HOME, { recursive: true });
  await runRealGit(missingRef.suite.realGitPath, missingRef.repoDir, ["update-ref", "-d", "refs/remotes/origin/main"], gitEnv1);
  const resMissing = await runCheckPush(missingRef);
  expect(resMissing.entryExists, "缺少 tools/quality/push/check-push.ts").toBe(true);
  expect(resMissing.exitCode).not.toBe(0);
  expect(resMissing.output).toContain("origin/main");

  const orphan = await prepareIsolatedRun(suite);
  const gitEnv2 = { HOME: join(orphan.runRoot, "home"), PATH: orphan.suite.binDir };
  await mkdir(gitEnv2.HOME, { recursive: true });
  await runRealGit(orphan.suite.realGitPath, orphan.repoDir, ["checkout", "--orphan", "chore/orphan"], gitEnv2);
  await runRealGit(
    orphan.suite.realGitPath,
    orphan.repoDir,
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "orphan"],
    gitEnv2,
  );
  const resOrphan = await runCheckPush(orphan);
  expect(resOrphan.exitCode).not.toBe(0);
  expect(resOrphan.output).toMatch(/origin\/main|分叉|基准|merge-base/iu);
});

it("分叉后提交过、工作目录里又改回原样（没暂存）的文件，照样要过 lint", async () => {
  const isolated = await prepareIsolatedRun(suite);
  await writeFile(join(isolated.repoDir, "apps/board/src/BoardView.tsx"), 'export function BoardView(): string { return "base"; }\n', "utf8");
  const result = await runCheckPush(isolated);
  expect(collectLintedTargets(result.invocations, isolated.repoDir)).toContain("apps/board/src/BoardView.tsx");
});
