import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  callsOf,
  flagValue,
  label,
  looseningFlags,
  vitestListFiles,
  vitestRunsOf,
  type ListedFiles,
} from "../testing/fixtures/ci-workflow-calls.e2e-helper.ts";
import {
  checkJobIds,
  runGate,
  simulateWorkflow,
  type JobRun,
  type NeedResult,
} from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { requiredResult } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";
import {
  REPO_ROOT,
  interpolateIn,
  layerEnv,
  loadCi,
  needsOf,
  type ScenarioName,
} from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";

const LIST_SCRIPT = "tools/testing/runner-isolation/doc-reading-tests.ts";
const SHARD_COUNT = 8;
const SHARD_INDICES = [1, 2, 3, 4, 5, 6, 7, 8] as const;
const DOCS_SCENARIOS = ["pr-normal", "pr-check-adjustment", "merge-group"] as const;
const SYNTHETIC_E2E_DOC_LIST: readonly string[] = [
  "apps/server/src/board-observed-question-keys.adr.e2e.test.ts",
  "apps/server/src/testing/board-rename.e2e.test.ts",
  "tools/docs/decisions/check-decisions.acceptance.e2e.test.ts",
  "tools/docs/decisions/check-decisions.reworded.acceptance.e2e.test.ts",
  "tools/docs/glossary/check-glossary.scan-scope.acceptance.e2e.test.ts",
  "tools/release/notices/third-party-notices.acceptance.e2e.test.ts",
  "tools/testing/runner-isolation/doc-reading-tests.runtime-check.e2e.test.ts",
  "tools/testing/tools-tree/board-c4-checks.acceptance.e2e.test.ts",
  "tools/testing/tools-tree/lint-batches.acceptance.e2e.test.ts",
  "tools/workflows/workflows.merge-queue-speedup.e2e.test.ts",
  "tools/workflows/workflows.pr-edit-rerun.e2e.test.ts",
  "tools/release/install/install.packaging.e2e.test.ts",
];

const RawE2eJobSchema = z.object({
  jobs: z.object({
    "test-e2e": z.object({
      "timeout-minutes": z.number(),
      env: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
      strategy: z.object({
        matrix: z.object({ shard: z.array(z.number()) }),
        "fail-fast": z.boolean().optional(),
        "max-parallel": z.number().optional(),
      }),
      steps: z.array(
        z.object({
          name: z.string().optional(),
          if: z.string().optional(),
          run: z.string().optional(),
        }),
      ),
    }),
  }),
});

const ci = loadCi();
const CHECK_ID = checkJobIds(ci)[0] ?? "check";
const listCache = new Map<string, ListedFiles>();

function listed(args: readonly string[]): ListedFiles {
  const key = JSON.stringify(args);
  const hit = listCache.get(key) ?? vitestListFiles(args);
  listCache.set(key, hit);
  return hit;
}

function realE2eDocList(): readonly string[] {
  const res = spawnSync(process.execPath, [join(REPO_ROOT, LIST_SCRIPT), "--project", "e2e"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error(`doc-reading-tests failed (${String(res.status)}): ${res.stderr}`);
  return res.stdout.split("\n").filter((line) => line.length > 0);
}

function listReply(stdout: string, exitCode: number) {
  return { when: `${LIST_SCRIPT} --project e2e`, stdout, exitCode };
}

function isRed(run: JobRun): boolean {
  return run.active && !run.continueOnError && run.steps.some((step) => step.active && !step.continueOnError && step.exitCode !== 0);
}

function shardToken(args: readonly string[]): string | null {
  return flagValue(args, "--shard");
}

function e2eRuns(scenario: ScenarioName, options: Parameters<typeof simulateWorkflow>[2]): readonly JobRun[] {
  return simulateWorkflow(ci, scenario, options).filter((run) => run.jobId === "test-e2e" && run.active);
}

function inspectVitestCall(
  runLabel: string,
  args: readonly string[],
  seenShards: Set<string>,
  covered: string[],
): string[] {
  const problems: string[] = [];
  const badFlags = looseningFlags(args);
  if (badFlags.length > 0) problems.push(`${runLabel} passed loosening flags: ${badFlags.join(", ")}`);
  const project = flagValue(args, "--project");
  if (project !== "e2e") problems.push(`${runLabel} used --project=${String(project)}`);
  const shard = shardToken(args);
  if (shard === null) problems.push(`${runLabel} ran without --shard`);
  else seenShards.add(shard);
  const res = listed(args);
  if (res.error !== null) problems.push(`${runLabel} vitest list error: ${res.error}`);
  covered.push(...res.files);
  return problems;
}

function inspectShardRun(run: JobRun, seenShards: Set<string>, covered: string[]): string[] {
  const runLabel = label(run);
  const calls = callsOf(run, true);
  const vitestCalls = calls.flatMap((call, at) => vitestRunsOf(call).map((args) => ({ at, args })));
  const installAt = calls.findIndex(({ call }) => call[0] === "pnpm" && call[1] === "install" && call.includes("--frozen-lockfile"));
  const hasPlaywright = run.steps.some((step) => step.active && step.runText.includes("install-chromium-headless-shell.sh"));
  const failedSteps = run.steps.filter((step) => step.active && step.exitCode !== 0).map((step) => step.name);
  const problems: string[] = [];
  if (failedSteps.length > 0) problems.push(`${runLabel} failed steps: ${failedSteps.join(", ")}`);
  if (vitestCalls.length === 0) problems.push(`${runLabel} did not invoke vitest`);
  if (installAt < 0 || !vitestCalls.every(({ at }) => at > installAt)) problems.push(`${runLabel} did not install deps before vitest`);
  if (!hasPlaywright) problems.push(`${runLabel} did not install Playwright headless shell`);
  for (const { args } of vitestCalls) problems.push(...inspectVitestCall(runLabel, args, seenShards, covered));
  return problems;
}

function compareShardCoverage(expectedFiles: readonly string[], runs: readonly JobRun[]): readonly string[] {
  const problems: string[] = [];
  if (runs.length !== SHARD_COUNT) {
    problems.push(`expected ${String(SHARD_COUNT)} active shards, got ${String(runs.length)}`);
  }
  const expectedTagged = expectedFiles.map((file) => `e2e:${file}`).sort();
  const seenShards = new Set<string>();
  const covered: string[] = [];
  for (const run of runs) problems.push(...inspectShardRun(run, seenShards, covered));

  const missingShards = SHARD_INDICES.map((n) => `${String(n)}/${String(SHARD_COUNT)}`).filter((token) => !seenShards.has(token));
  if (missingShards.length > 0) problems.push(`missing shards: ${missingShards.join(", ")}`);

  const unique = new Set(covered);
  const missingFiles = expectedTagged.filter((file) => !unique.has(file));
  const extraFiles = [...unique].filter((file) => !expectedTagged.includes(file));
  if (covered.length !== unique.size) problems.push(`duplicate files across shards: ${String(covered.length - unique.size)}`);
  if (missingFiles.length > 0) problems.push(`missing files: ${missingFiles.join(", ")}`);
  if (extraFiles.length > 0) problems.push(`extra files: ${extraFiles.join(", ")}`);
  return problems;
}

describe("docs-only test-e2e eight-shard execution", () => {
  it("keeps test-e2e on 8 parallel shards with timeout-minutes unchanged at 12", () => {
    const e2e = RawE2eJobSchema.parse(ci.root).jobs["test-e2e"];
    expect({
      shards: e2e.strategy.matrix.shard,
      failFast: e2e.strategy["fail-fast"],
      parallel: (e2e.strategy["max-parallel"] ?? SHARD_COUNT) >= SHARD_COUNT,
      timeoutMinutes: e2e["timeout-minutes"],
    }).toEqual({
      shards: [...SHARD_INDICES],
      failFast: false,
      parallel: true,
      timeoutMinutes: 12,
    });
  });

  it("keeps matrix.shard length, env shard count, full-run and docs-only denominators aligned", () => {
    const e2e = RawE2eJobSchema.parse(ci.root).jobs["test-e2e"];
    const shards = e2e.strategy.matrix.shard;
    const expectedCount = shards.length;
    expect(expectedCount).toBe(SHARD_COUNT);
    expect(e2e.env?.["E2E_SHARD_COUNT"]).toBe(String(expectedCount));

    const testSteps = e2e.steps.filter((step) => step.run?.includes("--shard=") === true);
    const fullSteps = testSteps.filter((step) => step.if?.includes("scope != 'docs'") === true);
    const docsSteps = testSteps.filter((step) => step.if?.includes("scope == 'docs'") === true);
    expect(fullSteps).toHaveLength(1);
    expect(docsSteps).toHaveLength(1);

    const problems: string[] = [];
    for (const [kind, step] of [["full", fullSteps[0]], ["docs", docsSteps[0]]] as const) {
      if (step === undefined) continue;
      for (const shard of shards) {
        const base = {
          scenario: "merge-group" as const,
          needs: {},
          matrix: { shard },
          strategy: {},
          steps: {},
          env: {},
          status: { success: true, failure: false, cancelled: false },
        };
        const scope = { ...base, env: layerEnv([ci.env, ci.jobs["test-e2e"]?.env], base) };
        const renderedName = interpolateIn(step.name ?? "", scope);
        const renderedRun = interpolateIn(step.run ?? "", scope);
        const expectedToken = `${String(shard)}/${String(expectedCount)}`;
        const nameMatches = [...renderedName.matchAll(/shard\s+(\d+\/\d+)/gu)].map((match) => match[1]);
        const runMatches = [...renderedRun.matchAll(/--shard=(\d+\/\d+)/gu)].map((match) => match[1]);
        if (nameMatches.length === 0 || nameMatches.some((token) => token !== expectedToken)) {
          problems.push(`${kind} shard ${String(shard)} name mismatch: ${renderedName}`);
        }
        if (runMatches.length === 0 || runMatches.some((token) => token !== expectedToken)) {
          problems.push(`${kind} shard ${String(shard)} run mismatch: ${renderedRun}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("splits docs-only e2e tests across all 8 shards matching the full list with no gaps or duplicates", () => {
    const replies = [listReply(`${SYNTHETIC_E2E_DOC_LIST.join("\n")}\n`, 0)];
    const problems = DOCS_SCENARIOS.flatMap((scenario) => {
      const runs = e2eRuns(scenario, { scopeOutput: "docs", replies });
      return compareShardCoverage(SYNTHETIC_E2E_DOC_LIST, runs).map((msg) => `${scenario}: ${msg}`);
    });
    expect(problems).toEqual([]);
  });

  it("covers the exact real doc-reading-tests.ts --project e2e list across the 8 shards", () => {
    const docFiles = realE2eDocList();
    expect(docFiles.length).toBeGreaterThan(0);
    const runs = e2eRuns("merge-group", {
      scopeOutput: "docs",
      replies: [listReply(`${docFiles.join("\n")}\n`, 0)],
    });
    expect(compareShardCoverage(docFiles, runs)).toEqual([]);
  });

  it("turns red if any single file is omitted from the shard union", () => {
    const [dropped, ...remaining] = SYNTHETIC_E2E_DOC_LIST;
    expect(dropped).toBeDefined();
    const runs = e2eRuns("merge-group", {
      scopeOutput: "docs",
      replies: [listReply(`${remaining.join("\n")}\n`, 0)],
    });
    const problems = compareShardCoverage(SYNTHETIC_E2E_DOC_LIST, runs);
    expect(problems.some((msg) => msg.includes(`missing files: e2e:${String(dropped)}`))).toBe(true);
  });

  it("fails every shard when doc-reading-tests.ts errors out or emits an empty list", () => {
    const cases = {
      nonzero: listReply(`${SYNTHETIC_E2E_DOC_LIST.join("\n")}\n`, 1),
      empty: listReply("", 0),
      whitespaceOnly: listReply("\n", 0),
    };
    const problems = Object.entries(cases).flatMap(([name, reply]) => {
      const runs = e2eRuns("merge-group", { scopeOutput: "docs", replies: [reply] });
      const nonRed = runs.filter((run) => !isRed(run)).map((run) => `${name}: ${label(run)} did not fail`);
      return runs.length === SHARD_COUNT ? nonRed : [`${name}: expected ${String(SHARD_COUNT)} shards, got ${String(runs.length)}`, ...nonRed];
    });
    expect(problems).toEqual([]);
  });

  it("fails the shard and blocks check when any shard fails", () => {
    for (const scenario of DOCS_SCENARIOS) {
      const required = Object.fromEntries(needsOf(ci.jobs[CHECK_ID]).map((id): [string, NeedResult] => [id, requiredResult(scenario, id)]));
      expect(runGate(ci, scenario, required).red).toBe(false);
      for (const bad of ["failure", "cancelled", "skipped"] as const) {
        expect(runGate(ci, scenario, { ...required, "test-e2e": bad }).red).toBe(true);
      }
    }
    const failingShard = e2eRuns("merge-group", {
      scopeOutput: "docs",
      replies: [
        listReply(`${SYNTHETIC_E2E_DOC_LIST.join("\n")}\n`, 0),
        { when: `--shard=4/${String(SHARD_COUNT)}`, stdout: "", exitCode: 1 },
        { when: `--shard 4/${String(SHARD_COUNT)}`, stdout: "", exitCode: 1 },
      ],
    });
    expect(failingShard.filter(isRed)).toHaveLength(1);
  });

  it("leaves full runs unchanged when scope is not docs", () => {
    const fullE2e = listed(["--project", "e2e"]);
    expect(fullE2e.error).toBeNull();
    const expectedFiles = fullE2e.files.map((item) => item.replace(/^e2e:/u, ""));
    const problems = DOCS_SCENARIOS.flatMap((scenario) => {
      const runs = e2eRuns(scenario, { scopeOutput: "full" });
      return compareShardCoverage(expectedFiles, runs).map((msg) => `${scenario}: ${msg}`);
    });
    expect(problems).toEqual([]);
  });
});
