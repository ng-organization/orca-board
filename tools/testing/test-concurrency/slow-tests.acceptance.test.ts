import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DEFAULT_LIMITS,
  DEFAULT_SETTINGS,
  fakeConfigs,
  fakeSource,
  job,
  logWithoutVitest,
  rawJob,
  run,
  type FakeConfigs,
  type FakeFile,
  type FakeRun,
  type FakeSource,
  type FakeTest,
  type Project,
} from "./slow-tests.acceptance-helper.ts";
import { main } from "./slow-tests.ts";

const reportSchema = z.strictObject({
  runsUsed: z.array(z.number()),
  jobs: z.array(z.strictObject({ runId: z.number(), jobId: z.number(), name: z.string(), factor: z.number(), tier: z.string() })),
  skippedJobs: z.array(z.strictObject({ runId: z.number(), jobId: z.number(), name: z.string(), reason: z.string() })),
  slowTests: z.array(z.record(z.string(), z.unknown())),
});

type Report = z.infer<typeof reportSchema>;

let configs: FakeConfigs;

beforeEach(() => {
  configs = fakeConfigs();
});

afterEach(() => {
  configs.dispose();
});

interface Invocation {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

async function invoke(
  source: FakeSource,
  options: { json?: boolean; settings?: string; vitestConfig?: string } = {},
): Promise<Invocation> {
  let out = "";
  let err = "";
  const argv = [
    "--config",
    options.settings ?? configs.settings(),
    "--vitest-config",
    options.vitestConfig ?? configs.vitestConfig(),
    ...(options.json === false ? [] : ["--json"]),
  ];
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

async function report(source: FakeSource, options: { settings?: string; vitestConfig?: string } = {}): Promise<Report> {
  const result = await invoke(source, options);
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  return parseJson(result.out, reportSchema);
}

const FILE: Readonly<Record<Project, string>> = {
  unit: "packages/sample/src/slow.test.ts",
  integration: "packages/sample/src/slow.integration.test.ts",
  e2e: "packages/sample/src/slow.e2e.test.ts",
};

function withTests(project: Project, tests: readonly FakeTest[]): FakeFile[] {
  return [{ file: FILE[project], baseMs: 3000, tests }];
}

function unitRuns(fast: readonly FakeTest[], slow: readonly FakeTest[]): FakeRun[] {
  return [1.0, 1.45, 1.02, 1.5].map((speed) =>
    run([job({ project: "unit", speed, files: withTests("unit", speed > 1.2 ? slow : fast) })]),
  );
}

const OVER: readonly FakeTest[] = [{ name: "贴线的那条", ms: 1600 }];

function testNames(result: Report): unknown[] {
  return result.slowTests.map((entry) => entry["test"]);
}

describe("#1679 慢机器上贴线的测试清单", () => {
  it("第 1 条：三类各按自己的时限，列出慢机器上过一半的，带次数和快机器上的最长用时，贴得越近排越前", async () => {
    const runs = [1.0, 1.45, 1.02, 1.5].map((speed) => {
      const slow = speed > 1.2;
      return run(
        (["unit", "integration", "e2e"] as const).map((project) => {
          const half = (DEFAULT_LIMITS[project] ?? 0) / 2;
          const over = { name: `${project} 过线`, ms: slow ? half + (speed > 1.47 ? 400 : -100) : half - 500 };
          const exact = { name: `${project} 正好一半`, ms: slow ? half : 400 };
          return job({ project, speed, files: withTests(project, [over, exact]) });
        }),
      );
    });

    const result = await report(fakeSource(runs));

    expect(result.slowTests).toEqual([
      { project: "unit", file: FILE.unit, test: "unit 过线", limitMs: 3000, slowMaxMs: 1900, slowSamples: 2, overSamples: 1, fastMaxMs: 1000 },
      { project: "integration", file: FILE.integration, test: "integration 过线", limitMs: 5000, slowMaxMs: 2900, slowSamples: 2, overSamples: 1, fastMaxMs: 2000 },
      { project: "e2e", file: FILE.e2e, test: "e2e 过线", limitMs: 20_000, slowMaxMs: 10_400, slowSamples: 2, overSamples: 1, fastMaxMs: 9500 },
    ]);
  });

  it("时限从 vitest 配置读：时限改小改大，清单跟着变", async () => {
    const runs = unitRuns([], [{ name: "一秒多", ms: 1200 }]);

    const loose = await report(fakeSource(runs), { vitestConfig: configs.vitestConfig({ unit: 3000 }) });
    const tight = await report(fakeSource(runs), { vitestConfig: configs.vitestConfig({ unit: 2000 }) });

    expect(loose.slowTests).toEqual([]);
    expect(tight.slowTests).toEqual([
      { project: "unit", file: FILE.unit, test: "一秒多", limitMs: 2000, slowMaxMs: 1200, slowSamples: 2, overSamples: 2, fastMaxMs: null },
    ]);
  });

  it("只在快机器上过线的不列", async () => {
    const result = await report(fakeSource(unitRuns(OVER, [{ name: "贴线的那条", ms: 900 }])));

    expect(result.slowTests).toEqual([]);
  });

  it("超时失败的测试也算；不同 describe 里的同名测试分开记", async () => {
    const slow: FakeTest[] = [
      { name: "超时的那条", ms: 3012, failed: true },
      { name: "同名", ms: 1700, suite: ["外层", "甲组"] },
      { name: "同名", ms: 1800, suite: ["外层", "乙组"] },
    ];
    const runs = [1.0, 1.45, 1.02, 1.5].map((speed) =>
      run([job({ project: "unit", speed, files: withTests("unit", speed > 1.2 ? slow : []) }, speed > 1.2 ? "failure" : "success")], {
        conclusion: speed > 1.2 ? "failure" : "success",
      }),
    );

    const result = await report(fakeSource(runs));

    expect(testNames(result)).toEqual(["超时的那条", "外层 > 乙组 > 同名", "外层 > 甲组 > 同名"]);
  });

});

describe("#1679 快慢分档、取哪几遍、清单能重复生成", () => {
  it("快慢分档：每个任务报出倍数和档；界改了分档跟着改", async () => {
    const runs = [1.0, 1.0, 1.15, 1.5].map((speed) =>
      run([job({ project: "unit", speed, files: withTests("unit", speed === 1.15 ? OVER : []) })]),
    );
    const ids = runs.map((entry) => entry.jobs[0]?.id);

    const normal = await report(fakeSource(runs));
    const strict = await report(fakeSource(runs), { settings: configs.settings({ ...DEFAULT_SETTINGS, slow_factor: 1.1 }) });

    expect(normal.jobs.map((entry) => [entry.jobId, entry.factor, entry.tier])).toEqual([
      [ids[0], 1, "fast"],
      [ids[1], 1, "fast"],
      [ids[2], 1.15, "fast"],
      [ids[3], 1.5, "slow"],
    ]);
    expect(normal.slowTests).toEqual([]);
    expect(strict.jobs.map((entry) => entry.tier)).toEqual(["fast", "fast", "slow", "slow"]);
    expect(testNames(strict)).toEqual(["贴线的那条"]);
  });

  it("第 4 条：只取最近几遍跑过测试的——主干推送、取消的、没跑测试的不算数，够数以后不再取更旧的", async () => {
    const unit = (speed: number): ReturnType<typeof job> => job({ project: "unit", speed });
    const pushed = run([unit(1.5)], { event: "push" });
    const cancelled = run([unit(1.5)], { conclusion: "cancelled" });
    const unfinished = run([unit(1.5)], { conclusion: null });
    const guardOnly = run([rawJob("pr-guard", "failure", "无关"), rawJob("test-unit", "skipped", "")], { conclusion: "failure" });
    const newest = run([rawJob("static", "success", "无关"), unit(1.0)], { event: "pull_request" });
    const second = run([unit(1.5), rawJob("check", "success", "无关")]);
    const third = run([unit(1.0)]);
    const tooOld = run([unit(1.5)]);
    const source = fakeSource([pushed, cancelled, unfinished, guardOnly, newest, second, third, tooOld], 2);

    const result = await report(source, { settings: configs.settings({ ...DEFAULT_SETTINGS, runs: 3 }) });

    expect(result.runsUsed).toEqual([newest.id, second.id, third.id]);
    expect(source.fetchedLogs.toSorted((a, b) => a - b)).toEqual(
      [newest.jobs[1]?.id, second.jobs[0]?.id, third.jobs[0]?.id].toSorted((a, b) => (a ?? 0) - (b ?? 0)),
    );
  });

  it("装依赖就挂了的任务记进 skippedJobs，别的照算", async () => {
    const broken = rawJob("test-integration", "failure", logWithoutVitest());
    const runs = [...unitRuns([], OVER), run([broken], { conclusion: "failure" })];

    const result = await report(fakeSource(runs));

    expect(result.skippedJobs.map((entry) => [entry.jobId, entry.name])).toEqual([[broken.id, "test-integration"]]);
    expect(testNames(result)).toEqual(["贴线的那条"]);
    expect(result.runsUsed).toHaveLength(4);
  });
});

describe("#1679 给人看的和给程序看的输出", () => {
  it("第 4 条：同一批数据再生成一次逐字节相同，任务取回来的顺序换了也一样", async () => {
    const runs = [1.0, 1.45, 1.02, 1.5].map((speed) =>
      run(
        (["unit", "integration"] as const).map((project) =>
          job({ project, speed, files: withTests(project, [{ name: "甲", ms: 2600 }, { name: "乙", ms: 2600 }]) }),
        ),
      ),
    );
    const reversed = runs.map((entry) => ({ ...entry, jobs: entry.jobs.toReversed() }));

    const first = await invoke(fakeSource(runs));
    const again = await invoke(fakeSource(reversed), {});

    expect(first.code).toBe(0);
    expect(again.out).toBe(first.out);
  });

  it("给人看的文字：带类别、文件、测试名、用时、时限和用了几遍；一条都没有时明说没有", async () => {
    const listed = await invoke(fakeSource(unitRuns([], OVER)), { json: false });
    const empty = await invoke(fakeSource(unitRuns([], [])), { json: false });

    expect(listed.code).toBe(0);
    const line = listed.out.split("\n").find((entry) => entry.includes("贴线的那条")) ?? "";
    for (const part of ["unit", FILE.unit, "1600", "3000"]) expect(line).toContain(part);
    expect(listed.out).toMatch(/4\s*遍/u);
    expect(empty.code).toBe(0);
    expect(empty.out).toContain("没有");
  });
});

const STOPPED = { failed: true, out: "", unmentioned: [] };

async function outcome(
  source: FakeSource,
  mentions: readonly string[],
  options: { settings?: string; vitestConfig?: string } = {},
): Promise<{ failed: boolean; out: string; unmentioned: string[] }> {
  const result = await invoke(source, options);
  return { failed: result.code !== 0, out: result.out, unmentioned: mentions.filter((part) => !result.err.includes(part)) };
}

describe("#1679 取不到、认不出、读不出就停下报出来", () => {
  it("某个任务的日志取不到", async () => {
    const source = fakeSource(unitRuns([], OVER));
    source.jobLog = () => Promise.reject(new Error("HTTP 410 日志过期了"));

    expect(await outcome(source, ["HTTP 410"])).toEqual(STOPPED);
  });

  it("运行列表取不到", async () => {
    const source = fakeSource(unitRuns([], OVER));
    source.listRuns = () => Promise.reject(new Error("HTTP 502"));

    expect(await outcome(source, ["HTTP 502"])).toEqual(STOPPED);
  });

  const good = (): string => job({ project: "unit", speed: 1 }).log;

  it.each([
    { label: "空的", log: () => "" },
    { label: "不是日志", log: () => "<html>rate limited</html>" },
    { label: "跑成功的任务里没有 vitest 开跑那行", log: () => logWithoutVitest() },
    { label: "日志断在半路、没有汇总", log: () => good().slice(0, good().indexOf("Test Files") - 40) },
    { label: "文件行换了写法、行数对不上汇总", log: () => good().replace("calibration-1.unit.test.ts ", "calibration-1.unit.test.ts · ") },
  ])("日志认不出：$label", async ({ log }) => {
    const bad = rawJob("test-unit", "success", log());

    expect(await outcome(fakeSource([...unitRuns([], OVER), run([bad])]), [String(bad.id)])).toEqual(STOPPED);
  });

  it("失败的任务开跑了却没有汇总，也算认不出（超时那种正是要数的）", async () => {
    const log = good();
    const bad = rawJob("test-unit", "failure", log.slice(0, log.indexOf("Test Files") - 40));

    expect(await outcome(fakeSource([...unitRuns([], OVER), run([bad], { conclusion: "failure" })]), [String(bad.id)])).toEqual(STOPPED);
  });

  it("一遍跑过测试的运行都没有", async () => {
    const result = await invoke(fakeSource([]));

    expect(result.code).not.toBe(0);
    expect(result.out).toBe("");
    expect(result.err).not.toBe("");
  });
});

describe("#1679 分不出快慢、时限或配置读不出就停下报出来", () => {
  it("分不出慢机器：取到的全一样快，不许报成没有慢测试", async () => {
    const runs = [1.0, 1.01, 0.99].map((speed) => run([job({ project: "unit", speed, files: withTests("unit", OVER) })]));

    expect(await outcome(fakeSource(runs), ["慢机器"])).toEqual(STOPPED);
  });

  it.each([
    { label: "日志里的类别配置里没有", limits: { integration: 5000 } },
    { label: "这一类没写 testTimeout", limits: { unit: null } },
    { label: "testTimeout 不是正数", limits: { unit: 0 } },
  ])("时限读不出：$label", async ({ limits }) => {
    expect(await outcome(fakeSource(unitRuns([], OVER)), ["unit"], { vitestConfig: configs.vitestConfig(limits) })).toEqual(STOPPED);
  });

  it("时限读不出：vitest 配置文件不存在", async () => {
    const missing = join(configs.dir, "no-such.config.mjs");

    expect(await outcome(fakeSource(unitRuns([], OVER)), ["no-such.config.mjs"], { vitestConfig: missing })).toEqual(STOPPED);
  });

  it.each(Object.keys(DEFAULT_SETTINGS))("配置缺键 %s", async (key) => {
    const values = Object.fromEntries(Object.entries(DEFAULT_SETTINGS).filter(([name]) => name !== key));

    expect(await outcome(fakeSource(unitRuns([], OVER)), [key], { settings: configs.settings(values) })).toEqual(STOPPED);
  });

  it.each([
    { key: "slow_factr", value: 1.2 },
    { key: "slow_factor", value: 1 },
    { key: "limit_ratio", value: 0 },
    { key: "runs", value: 2.5 },
    { key: "baseline_floor_ms", value: '"200"' },
  ])("配置写错：$key = $value", async ({ key, value }) => {
    expect(await outcome(fakeSource(unitRuns([], OVER)), [key], { settings: configs.settings({ ...DEFAULT_SETTINGS, [key]: value }) })).toEqual(STOPPED);
  });

  it("配置文件不存在", async () => {
    expect(await outcome(fakeSource(unitRuns([], OVER)), ["no-such.toml"], { settings: join(configs.dir, "no-such.toml") })).toEqual(STOPPED);
  });
});

describe("#1679 仓库里带的那份配置", () => {
  it("取最近二十遍、过一半算贴线，分档的界大于 1，每个键上面都有说明", () => {
    const lines = readFileSync(join(import.meta.dirname, "slow-tests.toml"), "utf8").split("\n");
    const values = new Map<string, number>();
    for (const [index, line] of lines.entries()) {
      const match = /^(\w+)\s*=\s*([\d.]+)/u.exec(line);
      if (match === null) continue;
      values.set(match[1] ?? "", Number(match[2]));
      expect(lines[index - 1], `${match[1] ?? ""} 上面要有注释说明`).toMatch(/^#/u);
    }

    expect([...values.keys()].toSorted()).toEqual(Object.keys(DEFAULT_SETTINGS).toSorted());
    expect(values.get("runs")).toBe(20);
    expect(values.get("limit_ratio")).toBe(0.5);
    expect(values.get("slow_factor")).toBeGreaterThan(1);
  });
});
