// 验收测试：最近几遍里夹着纯文档的检查（只跑读文档的测试，别的分片很快成功结束），慢测试清单照样出得来。
// 标准：①夹一遍纯文档的，清单出得来、遍数往前多取补足、跳过的写明原因；②分片成功、没跑 vitest、又不是纯文档就报错点名；
// ③「没跑的一律跳过」「纯文档那遍算进遍数」两种错法各有测试变红。
//
// 假数据照 GitHub 上真的纯文档运行抄，认纯文档用得上的两样都给了，用哪样都行：
//   日志里装依赖之前那行 `scope=docs：…` / `scope=full：…`；listJobs 返回的 steps（步骤名和结论）。
// 纯文档时只有第 1 片（没分片的任务就是它自己）跑读文档的测试，别的片本来就不跑。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  DEFAULT_SETTINGS,
  fakeConfigs,
  fakeSource,
  job,
  rawJob,
  run,
  type FakeConfigs,
  type FakeRun,
  type FakeSource,
  type FakeTest,
  type Project,
} from "./slow-tests.acceptance-helper.ts";
import { main } from "./slow-tests.ts";

type Scope = "docs" | "full";
type FakeJob = ReturnType<typeof rawJob>;

const E2E_SHARDS = z
  .object({ jobs: z.object({ "test-e2e": z.object({ strategy: z.object({ matrix: z.object({ shard: z.array(z.number().int().positive()).min(1) }) }) }) }) })
  .parse(parseYaml(readFileSync(resolve(import.meta.dirname, "../../../.github/workflows/ci.yml"), "utf8")))
  .jobs["test-e2e"].strategy.matrix.shard;
const E2E_SHARD_COUNT = E2E_SHARDS.length;
const SCOPE_LINES: Readonly<Record<Scope, string>> = {
  docs: "scope=docs：改动的 1 个文件全是真实文档",
  full: "scope=full：改到了真实文档以外的 3 个文件，例如 packages/sample/src/a.ts",
};

const stepsByJob = new Map<number, { name: string; status: string; conclusion: string; number: number }[]>();

/** 在日志前面接上判范围那一步打的几行。 */
function scoped(scope: Scope, log: string): string {
  const head = [
    `##[group]Run node tools/testing/runner-isolation/decide-test-scope.ts --base "$BASE_SHA" --head "$HEAD_SHA"`,
    "##[endgroup]",
    SCOPE_LINES[scope],
  ].map((line) => `2026-01-01T00:00:00.0000000Z ${line}`);
  return `\uFEFF${head.join("\n")}\n${log.replace(/^\uFEFF/u, "")}`;
}

interface ShardSpec {
  readonly scope: Scope;
  readonly project: Project;
  /** null = 这一类没分片。 */
  readonly shard: number | null;
  /** 不给就照 ci.yml：跑全套时都跑，纯文档时只有第 1 片跑。 */
  readonly ran?: boolean;
  readonly speed?: number;
  readonly tests?: readonly FakeTest[];
}

/** 一个成功结束的测试任务。 */
function shardJob(spec: ShardSpec): FakeJob {
  const { scope, project, shard, speed = 1, tests } = spec;
  const firstShard = shard === null || shard === 1;
  const ran = spec.ran ?? (scope === "full" || firstShard);
  const files = tests === undefined ? [] : [{ file: `packages/sample/src/slow.${project}.test.ts`, baseMs: 3000, tests }];
  const log = ran ? job({ project, speed, files }).log : "2026-01-01T00:00:01.0000000Z Post job cleanup.\n";
  const suffix = shard === null ? "" : ` (${String(shard)})`;
  const made = rawJob(`test-${project}${suffix}`, "success", scoped(scope, log));
  const total = project === "e2e" ? E2E_SHARD_COUNT : 2;
  const fullStep = shard === null ? `Test (${project})` : `Test (${project} shard ${String(shard)}/${String(total)})`;
  const steps = [
    ["Decide test scope (docs-only or full)", true],
    [fullStep, scope === "full"],
    [`Test (${project}, docs-only change)`, scope === "docs" && firstShard],
  ] as const;
  stepsByJob.set(
    made.id,
    steps.map(([name, active], index) => ({ name, status: "completed", conclusion: active ? "success" : "skipped", number: index + 1 })),
  );
  return made;
}

/** 一遍正式 PR 的全部测试任务；split = 单元、集成各拆两片。 */
function ciRun(scope: Scope, split: boolean, speed = 1, tests: readonly FakeTest[] = []): FakeRun {
  const halves = split ? [1, 2] : [null];
  return run([
    ...halves.map((shard) => shardJob({ scope, project: "unit", shard, speed, tests })),
    ...halves.map((shard) => shardJob({ scope, project: "integration", shard, speed })),
    ...E2E_SHARDS.map((shard) => shardJob({ scope, project: "e2e", shard, speed })),
  ]);
}

const OVER: readonly FakeTest[] = [{ name: "贴线的那条", ms: 1600 }];

/** 三遍要数的（中间那遍在慢机器上）加一遍更旧的。 */
function codeRuns(split: boolean, tests: readonly FakeTest[] = OVER): [FakeRun, FakeRun, FakeRun, FakeRun] {
  return [
    ciRun("full", split, 1.0, tests),
    ciRun("full", split, 1.5, tests),
    ciRun("full", split, 1.0, tests),
    ciRun("full", split, 1.5, tests),
  ];
}

function sourceOf(runs: readonly FakeRun[]): FakeSource {
  const source = fakeSource(runs);
  const listJobs = source.listJobs;
  source.listJobs = async (runId) => (await listJobs(runId)).map((entry) => ({ ...entry, steps: stepsByJob.get(entry.id) ?? [] }));
  return source;
}

let configs: FakeConfigs;

beforeEach(() => {
  configs = fakeConfigs();
});

afterEach(() => {
  configs.dispose();
});

async function invoke(source: FakeSource, runs = 20): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const argv = ["--json", "--config", configs.settings({ ...DEFAULT_SETTINGS, runs }), "--vitest-config", configs.vitestConfig()];
  const code = await main(argv, {
    source,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

const reportSchema = z.object({
  runsUsed: z.array(z.number()),
  skippedJobs: z.array(z.object({ runId: z.number(), jobId: z.number(), name: z.string(), reason: z.string() })),
  slowTests: z.array(z.object({ test: z.string() })),
});

async function report(source: FakeSource, runs: number): Promise<z.infer<typeof reportSchema>> {
  const result = await invoke(source, runs);
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  return parseJson(result.out, reportSchema);
}

describe("标准 1：夹一遍纯文档的检查，清单照样出得来", () => {
  it.each([
    { label: "单元、集成各一个任务", split: false },
    { label: "单元、集成各拆两片", split: true },
  ])("标准 1：$label——遍数往前多取一遍补足，不跑的分片记进跳过的任务、写明是纯文档", async ({ split }) => {
    const docs = ciRun("docs", split);
    const [first, second, third, older] = codeRuns(split);
    const source = sourceOf([first, docs, second, third, older]);
    const notRun = docs.jobs.filter((entry) => !entry.log.includes(" RUN "));

    const result = await report(source, 3);

    expect(result.runsUsed).toEqual([first.id, second.id, third.id]);
    expect(notRun).toHaveLength((E2E_SHARD_COUNT - 1) + (split ? 2 : 0));
    // 原因只核写没写明「纯文档」，整句怎么写随实现。
    const skipped = result.skippedJobs.map((entry) => ({ ...entry, reason: entry.reason.includes("纯文档") ? "纯文档" : entry.reason }));
    expect(skipped).toEqual(expect.arrayContaining(notRun.map(({ id, name }) => ({ runId: docs.id, jobId: id, name, reason: "纯文档" }))));
    expect(result.skippedJobs.filter((entry) => entry.runId !== docs.id)).toEqual([]);
    expect(result.slowTests.map((entry) => entry.test)).toEqual(["贴线的那条"]);
    expect(source.fetchedLogs.filter((id) => older.jobs.some((entry) => entry.id === id))).toEqual([]);
  });

  it("标准 1、3：纯文档那遍的任务全都跑了 vitest（草稿 PR 不跑浏览器那一类）也不算进遍数", async () => {
    const draft = run([
      shardJob({ scope: "docs", project: "unit", shard: null }),
      shardJob({ scope: "docs", project: "integration", shard: null }),
    ]);
    const [first, second, third] = codeRuns(false);

    const result = await report(sourceOf([draft, first, second, third]), 3);

    expect(result.runsUsed).toEqual([first.id, second.id, third.id]);
  });

  it("标准 1：改代码那遍的测试名里带着「纯文档」「scope=docs」字样，不许当成纯文档", async () => {
    const [first, second, third] = codeRuns(true, [...OVER, { name: "判出 scope=docs：纯文档那遍只跑读文档的", ms: 955 }]);

    const result = await report(sourceOf([first, second, third]), 3);

    expect(result.runsUsed).toEqual([first.id, second.id, third.id]);
    expect(result.skippedJobs).toEqual([]);
  });
});

/** 停下报错的样子；named 点到了那个任务就是它的号，否则是整段报错。 */
async function stoppedAt(runs: readonly FakeRun[], bad: FakeJob): Promise<{ failed: boolean; out: string; named: number | string }> {
  const result = await invoke(sourceOf(runs));
  return { failed: result.code !== 0, out: result.out, named: result.err.includes(String(bad.id)) ? bad.id : result.err };
}

describe("标准 2、3：认不出为什么没跑的，照旧报错并写明是哪个任务", () => {
  it("标准 2：前面认得出的纯文档分片跳过了，后面跑全套却没跑 vitest 的分片照样报错", async () => {
    const docs = ciRun("docs", true);
    const bad = shardJob({ scope: "full", project: "unit", shard: 2, ran: false });
    const broken = run([shardJob({ scope: "full", project: "unit", shard: 1 }), bad]);

    expect(await stoppedAt([docs, broken, ...codeRuns(true)], bad)).toEqual({ failed: true, out: "", named: bad.id });
  });

  it.each([
    { label: "浏览器那类的第 1 片", project: "e2e", shard: 1 },
    { label: "拆片后单元的第 1 片", project: "unit", shard: 1 },
    { label: "没分片的单元任务", project: "unit", shard: null },
  ] as const)("标准 2：纯文档那遍里本来该跑的没跑 vitest，也报错——$label", async ({ project, shard }) => {
    const skippedByDesign = shardJob({ scope: "docs", project: "e2e", shard: 2 });
    const bad = shardJob({ scope: "docs", project, shard, ran: false });

    expect(await stoppedAt([run([skippedByDesign, bad]), ...codeRuns(true)], bad)).toEqual({ failed: true, out: "", named: bad.id });
  });
});
