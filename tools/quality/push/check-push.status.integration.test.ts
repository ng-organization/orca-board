// #1836 预写测试（状态判定与埋错防护）：
// 先验永远成立的状态性质（任意步骤红绿组合与失败形态下，八步全跑、零 pnpm、退出码与失败步骤集合一一对应），再验单步、多步与命令参数对齐。
import { chmod, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { runRealGit } from "../../testing/fixtures/guard-runner.ts";
import {
  ALL_STEPS,
  REAL_CHECK_PUSH_ENTRY,
  REPO_ROOT,
  collectLintedTargets,
  createPushFixtureSuite,
  detectReportedFailedSteps,
  disposePushFixtureSuite,
  prepareIsolatedRun,
  runCheckPush,
  type CheckPushRunResult,
  type IsolatedPushRepo,
  type PushFixtureSuite,
  type StepId,
  type StepPlanMap,
} from "./check-push-test-fixture.ts";

const PackageScriptsSchema = z.object({ scripts: z.record(z.string(), z.string()) });

type SpawnSabotageMap = Readonly<Partial<Record<"unused" | "deps", "missing" | "non-executable">>>;

interface PropertySample {
  readonly label: string;
  readonly plan: StepPlanMap;
  readonly sabotage?: SpawnSabotageMap;
}

const SABOTAGE_PATHS: Readonly<Record<"unused" | "deps", readonly string[]>> = {
  unused: ["node_modules/.bin/knip", "node_modules/knip/bin/knip.js"],
  deps: ["node_modules/.bin/depcruise", "node_modules/dependency-cruiser/bin/dependency-cruise.mjs"],
};

async function applySabotage(repoDir: string, sabotage: SpawnSabotageMap | undefined): Promise<void> {
  if (sabotage === undefined) return;
  for (const step of ["unused", "deps"] as const) {
    const mode = sabotage[step];
    if (mode === undefined) continue;
    for (const rel of SABOTAGE_PATHS[step]) {
      if (mode === "missing") await rm(join(repoDir, rel), { force: true });
      else await chmod(join(repoDir, rel), 0o000);
    }
  }
}

const PROPERTY_SAMPLES: readonly PropertySample[] = [
  { label: "全绿空集", plan: {} },
  {
    label: "首尾同红（lint + 看板类型检查）",
    plan: {
      lint: { kind: "exit", code: 1, message: "packages/sample/src/changed.ts:1:1 ERR_PROP_LINT" },
      "typecheck-board": { kind: "exit", code: 2, message: "apps/board/src/BoardView.tsx:1:8 ERR_PROP_TCB" },
    },
  },
  {
    label: "静态三步混合红（死代码非零 + 词汇信号 + 重复率退出码2）",
    plan: {
      unused: { kind: "exit", code: 1, message: "packages/sample/src/changed.ts:1:14 ERR_PROP_UNUSED" },
      dup: { kind: "exit", code: 2, message: "packages/sample/src/changed.ts:1:1 ERR_PROP_DUP" },
      glossary: { kind: "signal", signal: "SIGTERM" },
    },
  },
  {
    label: "目录 + 边界起不来 + 根类型检查",
    sabotage: { deps: "missing" },
    plan: {
      layout: { kind: "exit", code: 1, message: "packages/sample/src/changed.ts:1:1 ERR_PROP_LAYOUT" },
      "typecheck-root": { kind: "exit", code: 2, message: "packages/sample/src/changed.ts:1:1 ERR_PROP_TCR" },
    },
  },
  {
    label: "两遍类型检查双红（根退出码2 + 看板 SIGKILL）",
    plan: {
      "typecheck-root": { kind: "exit", code: 2, message: "tsconfig.json:1:1 ERR_PROP_BOTH_R" },
      "typecheck-board": { kind: "signal", signal: "SIGKILL" },
    },
  },
  {
    label: "八步全红（覆盖非零退出、信号终止、起不来三种失败）",
    sabotage: { unused: "non-executable" },
    plan: {
      lint: { kind: "exit", code: 1, message: "ERR_ALL8_LINT" },
      dup: { kind: "exit", code: 1, message: "ERR_ALL8_DUP" },
      layout: { kind: "signal", signal: "SIGTERM" },
      glossary: { kind: "exit", code: 1, message: "ERR_ALL8_GLOSSARY" },
      deps: { kind: "exit", code: 2, message: "ERR_ALL8_DEPS" },
      "typecheck-root": { kind: "exit", code: 2, message: "ERR_ALL8_TCR" },
      "typecheck-board": { kind: "signal", signal: "SIGKILL" },
    },
  },
];

let suite: PushFixtureSuite;

beforeAll(async () => {
  suite = await createPushFixtureSuite();
});

afterAll(async () => {
  await disposePushFixtureSuite(suite);
});

function expectedRedStepsOf(sample: PropertySample): readonly StepId[] {
  return ALL_STEPS.filter((step) => {
    if ((step === "unused" || step === "deps") && sample.sabotage?.[step] !== undefined) return true;
    const item = sample.plan[step];
    return item !== undefined && item.kind !== "pass";
  });
}

function expectedRunnableStepsOf(sample: PropertySample): readonly StepId[] {
  return ALL_STEPS.filter((step) => !((step === "unused" || step === "deps") && sample.sabotage?.[step] !== undefined));
}

function expectedDiagnosticMarkers(plan: StepPlanMap): readonly string[] {
  const markers: string[] = [];
  for (const step of ALL_STEPS) {
    const item = plan[step];
    if (item?.kind === "exit" && item.message !== undefined) markers.push(item.message);
  }
  return markers;
}

async function readGitStateSnapshot(isolated: IsolatedPushRepo): Promise<string> {
  const env = { HOME: join(isolated.runRoot, "home"), PATH: isolated.suite.binDir };
  const gitBin = isolated.suite.realGitPath;
  const head = await runRealGit(gitBin, isolated.repoDir, ["rev-parse", "HEAD"], env);
  const status = await runRealGit(gitBin, isolated.repoDir, ["status", "--porcelain"], env);
  const originRef = await runRealGit(gitBin, join(isolated.runRoot, "origin.git"), ["rev-parse", "refs/heads/main"], env);
  return `${head}|${status}|${originRef}`;
}

function evaluateSampleViolation(
  sample: PropertySample,
  result: CheckPushRunResult,
  beforeGit: string,
  afterGit: string,
): string | null {
  if (!result.entryExists) return `${sample.label}：缺少被测入口 ${REAL_CHECK_PUSH_ENTRY}`;
  if (result.pnpmCalls.length > 0) return `${sample.label}：不准经过 pnpm，实际调用了 ${JSON.stringify(result.pnpmCalls)}`;
  if (beforeGit !== afterGit) return `${sample.label}：修改了工作目录或远端状态（${beforeGit} -> ${afterGit}）`;

  const invoked = [...new Set(result.invocations.map((i) => i.step))].sort();
  const wantRun = [...expectedRunnableStepsOf(sample)].sort();
  if (JSON.stringify(invoked) !== JSON.stringify(wantRun)) {
    return `${sample.label}：应跑完步骤 ${JSON.stringify(wantRun)}，实际跑了 ${JSON.stringify(invoked)}`;
  }

  const redSteps = expectedRedStepsOf(sample);
  if (redSteps.length === 0 && result.exitCode !== 0) {
    return `${sample.label}：全绿应退出 0，实际 exit=${String(result.exitCode)}\n${result.output}`;
  }
  if (redSteps.length > 0 && result.exitCode === 0) {
    return `${sample.label}：红步骤 ${JSON.stringify(redSteps)} 应非 0 退出，实际退出 0`;
  }

  const reported = [...detectReportedFailedSteps(result.output)].sort();
  const wantRed = [...redSteps].sort();
  if (JSON.stringify(reported) !== JSON.stringify(wantRed)) {
    return `${sample.label}：报出的失败步骤 ${JSON.stringify(reported)} 与真红集合 ${JSON.stringify(wantRed)} 不一致\n${result.output}`;
  }
  const missingMsg = expectedDiagnosticMarkers(sample.plan).filter((msg) => !result.output.includes(msg));
  return missingMsg.length === 0 ? null : `${sample.label}：丢了子步骤报错内容 ${JSON.stringify(missingMsg)}`;
}

it("性质：不管哪几步红、哪几步绿及何种失败形态，八步都跑完且零 pnpm、不改仓库、结论与列出的失败步骤同真红集合一一对应", async () => {
  const failures = await Promise.all(
    PROPERTY_SAMPLES.map(async (sample) => {
      const isolated = await prepareIsolatedRun(suite, { ownNodeModulesCopy: sample.sabotage !== undefined });
      const beforeGit = await readGitStateSnapshot(isolated);
      const result = await runCheckPush(isolated, {
        plan: sample.plan,
        beforeSpawn: (dir) => applySabotage(dir, sample.sabotage),
      });
      const afterGit = await readGitStateSnapshot(isolated);
      return evaluateSampleViolation(sample, result, beforeGit, afterGit);
    }),
  );
  expect(failures.filter((item): item is string => item !== null)).toEqual([]);
});

it("全绿与配置对齐：直接 node 跑八步全过退出 0，每步命令参数、CI 环境变量与 package.json check:push 简称一致且不经 pnpm", async () => {
  const pkgRaw = await readFile(join(REPO_ROOT, "package.json"), "utf8");
  const { scripts } = parseJson(pkgRaw, PackageScriptsSchema);
  expect(scripts["check:push"]).toMatch(/^(?:node tools\/run-with-ci-env\.ts )?node tools\/quality\/push\/check-push\.ts$/u);

  const isolated = await prepareIsolatedRun(suite);
  const result = await runCheckPush(isolated);
  expect(result.entryExists, "缺少 tools/quality/push/check-push.ts").toBe(true);
  expect(result.pnpmCalls).toEqual([]);
  expect(result.exitCode, result.output).toBe(0);
  expect([...new Set(result.invocations.map((i) => i.step))].sort()).toEqual([...ALL_STEPS].sort());
  expect(result.invocations.every((i) => i.ci === "true" && i.githubActions === "true")).toBe(true);

  expect(collectLintedTargets(result.invocations, isolated.repoDir)).toEqual([
    "apps/board/src/BoardView.tsx",
    "packages/sample/src/changed.ts",
  ]);
  expect(result.invocations.find((i) => i.step === "lint")?.args).toContain("--max-warnings=0");
  expect(result.invocations.find((i) => i.step === "unused")?.args).toEqual(["--config", "tools/quality/knip.json"]);
  expect(result.invocations.find((i) => i.step === "deps")?.args).toEqual([
    "--config",
    ".dependency-cruiser.mjs",
    "--output-type",
    "err-long",
    "apps",
    "packages",
    "tools",
  ]);

  const rootTc = result.invocations.find((i) => i.step === "typecheck-root");
  const boardTc = result.invocations.find((i) => i.step === "typecheck-board");
  expect(rootTc?.args).toContain("--noEmit");
  expect(boardTc?.args).toContain("--noEmit");
  expect(boardTc?.args.some((arg) => arg.includes("apps/board/tsconfig.json"))).toBe(true);
});

it.each(ALL_STEPS)("单子第 1 / 4 条：步骤 %s 单独有毛病（含子进程不自报步名）时命令必红、跑完其余七步并准确指出该步", async (failingStep) => {
  const marker = `packages/sample/src/changed.ts:1:1: DIAG_SINGLE_${failingStep.toUpperCase().replace(/-/gu, "_")}`;
  const isolated = await prepareIsolatedRun(suite);
  const result = await runCheckPush(isolated, {
    plan: { [failingStep]: { kind: "exit", code: 1, message: marker } },
  });
  expect(result.entryExists, "缺少 tools/quality/push/check-push.ts").toBe(true);
  expect(result.pnpmCalls).toEqual([]);
  expect(result.exitCode).not.toBe(0);
  expect([...new Set(result.invocations.map((i) => i.step))].sort()).toEqual([...ALL_STEPS].sort());
  expect(result.output).toContain(marker);
  expect([...detectReportedFailedSteps(result.output)]).toEqual([failingStep]);
});

it("单子第 2 条：多步（lint、重复率、词汇、看板类型检查）同时红时前面红了照样跑完八步，一次全列出来", async () => {
  const isolated = await prepareIsolatedRun(suite);
  const result = await runCheckPush(isolated, {
    plan: {
      lint: { kind: "exit", code: 1, message: "apps/board/src/BoardView.tsx:1:1 MULTI_E1" },
      dup: { kind: "exit", code: 1, message: "packages/sample/src/changed.ts:2:1 MULTI_E2" },
      glossary: { kind: "exit", code: 1, message: "GLOSSARY.md:1:1 MULTI_E3" },
      "typecheck-board": { kind: "exit", code: 2, message: "apps/board/src/BoardView.tsx:1:9 MULTI_E4" },
    },
  });
  expect(result.entryExists, "缺少 tools/quality/push/check-push.ts").toBe(true);
  expect(result.exitCode).not.toBe(0);
  expect([...new Set(result.invocations.map((i) => i.step))].sort()).toEqual([...ALL_STEPS].sort());
  expect(["MULTI_E1", "MULTI_E2", "MULTI_E3", "MULTI_E4"].every((m) => result.output.includes(m))).toBe(true);
  expect([...detectReportedFailedSteps(result.output)].sort()).toEqual(
    ["dup", "glossary", "lint", "typecheck-board"].sort(),
  );
});

it("单子第 4 条（防吞失败）：子进程被信号杀掉或可执行文件起不来（缺失 / 无执行权限）均算失败并指出对应步骤", async () => {
  const isolated = await prepareIsolatedRun(suite, { ownNodeModulesCopy: true });
  const sabotage: SpawnSabotageMap = { unused: "missing", deps: "non-executable" };
  const result = await runCheckPush(isolated, {
    plan: {
      glossary: { kind: "signal", signal: "SIGTERM" },
      "typecheck-root": { kind: "signal", signal: "SIGKILL" },
    },
    beforeSpawn: (dir) => applySabotage(dir, sabotage),
  });
  expect(result.entryExists, "缺少 tools/quality/push/check-push.ts").toBe(true);
  expect(result.pnpmCalls).toEqual([]);
  expect(result.exitCode).not.toBe(0);
  expect([...detectReportedFailedSteps(result.output)].sort()).toEqual(
    ["deps", "glossary", "typecheck-root", "unused"].sort(),
  );
});

it("单子第 2 条：按真工具的输出格式（eslint 给绝对路径、jscpd 省掉头一层目录）报错时，末尾汇总也写清是哪个文件", async () => {
  const isolated = await prepareIsolatedRun(suite);
  const repoReal = await realpath(isolated.repoDir);
  const result = await runCheckPush(isolated, {
    plan: {
      lint: { kind: "exit", code: 1, message: `${repoReal}/packages/sample/src/changed.ts\n  1:14  error  Unexpected any  no-explicit-any` },
      dup: { kind: "exit", code: 1, message: " - board/src/BoardView.tsx [1:1 - 403:2] (403 lines, 9616 tokens)" },
    },
  });
  const summary = result.output.slice(result.output.lastIndexOf("汇总"));
  expect(summary).toContain("packages/sample/src/changed.ts");
  expect(summary).toContain("board/src/BoardView.tsx");
});
