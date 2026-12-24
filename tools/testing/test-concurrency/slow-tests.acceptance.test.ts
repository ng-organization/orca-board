// #1679 验收测试（要做的第 1、4 条）：从最近若干遍检查的日志里取每条测试的用时，按机器快慢分开，
// 列出慢机器上用掉时限一半以上的；清单能重复生成。经真命令和假 gh 的部分在 slow-tests.acceptance.integration.test.ts。
//
// ── 接口（实现照这里做）────────────────────────────────────────────────────
//
// 程序：tools/testing/test-concurrency/slow-tests.ts
// 命令：node tools/testing/test-concurrency/slow-tests.ts [--json] [--config <toml>] [--vitest-config <文件>]
//   --config 不给就读程序旁边的 slow-tests.toml；--vitest-config 不给就读仓库根的 vitest.config.ts。
//   报告打到标准输出，退出码 0。任何取不到、认不出、读不出：退出码非 0，原因打到标准错误，标准输出不打半份报告。
//
// 导出（本文件只用这一个）：
//   main(argv: readonly string[], io: {
//     source?: CheckSource;               // 不给就用 gh
//     stdout: (text: string) => void;
//     stderr: (text: string) => void;
//   }): Promise<number>                   // 退出码；不许自己 process.exit
//   CheckSource = {
//     listRuns(page): Promise<{ id, event, conclusion }[]>   // ci.yml 的运行，从新到旧，page 从 1 起，空数组 = 没有更多
//     listJobs(runId): Promise<{ id, name, conclusion }[]>
//     jobLog(jobId): Promise<string>                         // 整份任务日志原文
//   }
// gh 版的取法（只读；用 `gh api`，{owner}/{repo} 原样写让 gh 自己填；不用 --jq、--paginate，页码写在网址里）：
//   repos/{owner}/{repo}/actions/workflows/ci.yml/runs?status=completed&per_page=100&page=N
//   repos/{owner}/{repo}/actions/runs/<id>/jobs?per_page=100
//   repos/{owner}/{repo}/actions/jobs/<id>/logs        必须带 --allow-escape-sequences，不带 gh 会拒绝打印
//
// 配置 slow-tests.toml，四个键都必填，缺键、多键、值不对就停下报出是哪个键；每个键上面用注释写明为什么是这个数：
//   runs = 20              取最近几遍（工单）
//   limit_ratio = 0.5      用掉时限的几成算贴线（工单：一半）。严格大于才列，正好一半不列
//   slow_factor = 1.2      快慢两档的界，见下。必须大于 1
//   baseline_floor_ms = 200  认快慢时，基准用时低于它的文件不算（几毫秒的文件全是抖动）
//
// 取哪些运行：从新到旧，跳过 event 是 push 的、结论不是 success / failure 的（取消的日志是半截的）。
//   一遍里只看名字以 "test-" 开头、结论是 success / failure 的任务；至少解析出一个任务，这一遍才算数。
//   凑够 runs 遍就停，不再取更旧的日志。不足 runs 遍就用现有的；一遍都没有就报错。
//   结论 failure、日志里根本没有 vitest 开跑那行（装依赖就挂了）：记进 skippedJobs，不算错。
//
// 认日志：去掉 BOM、每行开头的时间戳、颜色码后——
//   只认 ` RUN  v…` 到 ` Test Files  …(N)` 之间；缺任何一头就是认不出，报错（带任务号）。
//   文件行 ` ✓|❯|×|↓  unit|integration|e2e  <路径> (…)[ 123ms]`；认出的文件行数必须等于汇总的 N，对不上就报错。
//   紧跟着文件行、缩进至少 3 格的是它的内容：`✓ 组名 (3)` 是 describe（缩进定层级），`✓|× 名字 123ms` 是一条测试；
//   缩进像、但不带用时也不带 (n) 的行和没缩进的行是混进来的输出，略过；遇到空行、下一个文件行、stdout | / stderr | 开头，
//   这个文件就结束了。之后归不到文件的测试用时行：控制台块里的、空行后自成一段的不算；前面混着别的行、或紧接着文件行的，报错。
//   超时失败（×）的测试照样算。一条测试的身份 = (project, 文件, "组名 > … > 名字")。
//
// 快慢分档（按任务分，可从输出核对）：
//   基准 = 同一 (project, 文件) 在取到的全部任务里的文件行用时，排序后取下标 floor(0.25 × (n-1)) 那个。
//   一个任务的倍数 factor = 它各文件「用时 ÷ 基准」的中位数（只算基准 ≥ baseline_floor_ms 的文件）。
//   factor ≥ slow_factor 是慢机器（slow），否则 fast。一个任务一个可算的文件都没有，报错。
//   一个 slow 任务都没有：报错说「分不出慢机器」，不许当成没有慢测试。
//   考虑过的做法：按整个任务几分钟分——e2e 各分片装的文件不同、测试越加越长，写死的分钟数很快失效。
//   按 12-23 的 22 遍真日志，倍数过 1.2 的 test-unit 任务整项 7.5–8.7 分钟（工单的慢档 7.4–8.7），没过的 5.5–6.9。
//
// 时限：import() 那份 vitest 配置，取 default.test.projects[].test 的 name、testTimeout。
//   文件读不出、日志里出现的 project 在配置里没有、或没写正数 testTimeout：报错并点名。程序里不许抄时限的数。
//   单条自己改时限：本仓库由 ESLint 规则 orca/no-test-timeout-override 挡住，所以只按分类的时限算。
//   钩子：日志里没有单独的钩子用时（单条用时含 beforeEach / afterEach，不含 beforeAll / afterAll），本清单不查 hookTimeout。
//
// --json 的输出（一个 JSON 对象）：
//   runsUsed: number[]                      从新到旧
//   jobs: { runId, jobId, name, factor, tier: "slow" | "fast" }[]     按 runsUsed 的顺序，同一遍内按 jobId 升序；factor 留两位小数
//   skippedJobs: { runId, jobId, name, reason }[]
//   slowTests: { project, file, test, limitMs, slowMaxMs, slowSamples, overSamples, fastMaxMs }[]
//     收进来的条件：slowMaxMs > limitMs × limit_ratio。slowSamples = 慢机器上量到几次，overSamples = 其中几次过线，
//     fastMaxMs = 快机器上最长一次（没量到是 null）。按 slowMaxMs / limitMs 从大到小，再按 project、file、test 升序。
//     日志只在超过 slowTestThreshold 时打单条用时，所以样本数只数打出来的。
// 不带 --json 时打给人看的文字：每条一行，带 project、文件、测试名、slowMaxMs、limitMs；另写明用了几遍、
//   快慢任务各几个；一条都没有时明说「没有」。同样的输入，两次输出逐字节相同（不写生成时间）。
// ───────────────────────────────────────────────────────────────────────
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

/** 两遍快机器、两遍慢机器的单元测试；tests 按机器快慢给。 */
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

/** 停下报错的样子：退出码非 0、标准输出一个字没有、标准错误里点到了该点的。 */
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
