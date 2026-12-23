// 测试文件重复率的上限由程序自己收紧（#1320）：纯计算这一半，只在内存里跑。
//
// 【给实现的人：接口】
// 真正用的上限 = min(文件里写的数, 主干到过的最低实测 + 0.5)；实测「大于」上限才红，刚好等于算过
// （核过 jscpd 5.4.3：--threshold 等于实测时退出码 0，小 0.00001 就是 1）。
//
// tools/quality/dup-ceiling/dup-ceiling.ts —— 纯计算，不碰 git、不起子进程、不读环境变量
//   DUP_CEILING_MARGIN = 0.5
//   type LowestDupReading =
//     | { readonly ok: true; readonly percentage: number }
//     | { readonly ok: false; readonly kind: "no-record" | "bad-content" | "unreachable" | "timeout"; readonly reason: string }
//   interface DupCeilingInputs { readonly fileThreshold: number; readonly lowest: LowestDupReading }
//   resolveDupCeiling(inputs: DupCeilingInputs): number
//   parseLowestRecord(text: string): LowestDupReading        // 读到的原文 → 数，或 kind "bad-content"
//   formatLowestRecord(percentage: number): string           // 写进引用的原文：{"percentage":3.2004}，原样存，不四舍五入
//   refuseToRecord(params: {
//     readonly eventName: string | undefined;                // GITHUB_EVENT_NAME
//     readonly ref: string | undefined;                      // GITHUB_REF
//   }): string | null                                        // null 是准写，否则是不准写的原因
//   refuseMeasurement(measurement: DupMeasurement): string | null  // 一个测试文件都没扫到、数不在 0–100，都不准写
//
// tools/quality/dup-ceiling/lowest-record.ts —— 用 git 读写记录，约定写在 dup-ceiling.lowest-record.integration.test.ts 开头
// tools/quality/dup-ceiling/record-lowest-dup.ts —— 主干工作流调的命令，约定写在 dup-ceiling.record-and-check.e2e.test.ts 开头
//
// tools/quality/check-dup.ts 要改的
//   interface DupMeasurement { readonly percentage: number; readonly sources: number }  // jscpd 报告里 statistics.total 的两个数
//   DupRunnerResult 多一个 readonly measurement?: DupMeasurement | undefined
//   runDupChecks 变成异步，选项多一个 readCeilingInputs?: (cwd: string) => Promise<DupCeilingInputs>
//     默认实现：读 cwd 下 tools/quality/jscpd-tests.json 的 threshold，再调 readLowestRecord({ cwd })。
//   runner 收到的参数跟现在一样；默认 runner 自己另要一份 json 报告来取 measurement，控制台那份照旧印出来。
//   测试文件那道：退出码不为 0 照旧红；退出码 0 但没有 measurement 也红；measurement 大于上限红。
//   非测试代码那道不看 measurement、不看上限，跟现在一模一样。
//   红的时候写清：实测多少、用的上限多少、怎么来的（文件里的数、主干最低、加的 0.5），并提示工作目录落后就先跟上主干。
//   没读到记录时印一句含「没读到」的话，带上 reason。
import { describe, expect, it } from "vitest";
import { runDupChecks, type DupMeasurement } from "../check-dup.ts";
import {
  DUP_CEILING_MARGIN,
  formatLowestRecord,
  parseLowestRecord,
  refuseMeasurement,
  refuseToRecord,
  resolveDupCeiling,
  type LowestDupReading,
} from "./dup-ceiling.ts";

interface JudgeInput {
  readonly lowest: LowestDupReading;
  readonly fileThreshold: number;
  readonly measured: number;
}

const found = (percentage: number): LowestDupReading => ({ ok: true, percentage });

async function judge(input: JudgeInput): Promise<{ readonly ok: boolean; readonly output: string }> {
  let output = "";
  const write = (text: string): void => {
    output += text;
  };
  const summary = await runDupChecks({
    cwd: "/mock-repo",
    runner: () => ({ status: 0, measurement: { percentage: input.measured, sources: 10 } }),
    readCeilingInputs: () => Promise.resolve({ fileThreshold: input.fileThreshold, lowest: input.lowest }),
    io: { writeStdout: write, writeStderr: write },
  });
  return { ok: summary.ok, output };
}

/** 换掉的那条老检查：文件里的数最多比实测高 0.5，超了就红。 */
const oldTightRuleIsRed = (fileThreshold: number, measured: number): boolean => fileThreshold - measured > 0.5;

describe("标准 1、2：真正用的上限取「文件里的数」和「主干最低实测 + 0.5」里小的那个", () => {
  it("真例子一：主干最低 3.2004、文件写 3.7、PR 实测 3.1987，不红；同一组数字在换掉的老检查下必红", async () => {
    expect(oldTightRuleIsRed(3.7, 3.1987)).toBe(true);
    const { ok, output } = await judge({ lowest: found(3.2004), fileThreshold: 3.7, measured: 3.1987 });
    expect(ok, output).toBe(true);
  });

  it("真例子二：主干最低 2.8、文件写 3.4、PR 加到 3.35 要红，输出写清上限 3.3 怎么来的、实测多少，并提示先跟上主干", async () => {
    const { ok, output } = await judge({ lowest: found(2.8), fileThreshold: 3.4, measured: 3.35 });
    expect(ok, output).toBe(false);
    for (const figure of [/(?<![\d.])3\.3(?!\d)/u, /(?<![\d.])2\.8(?!\d)/u, /(?<![\d.])0\.5(?!\d)/u, /(?<![\d.])3\.35(?!\d)/u]) {
      expect(output).toMatch(figure);
    }
    expect(output).toMatch(/跟上主干/u);
  });

  it.each([
    { name: "文件里的数更低就用文件里的", lowest: 3.2, fileThreshold: 3, ceiling: 3 },
    { name: "主干最低加 0.5 更低就用它", lowest: 2, fileThreshold: 3, ceiling: 2.5 },
    { name: "主干最低是 0 也算数", lowest: 0, fileThreshold: 3, ceiling: 0.5 },
  ])("$name，刚好等于上限算过，多一点就红", async ({ lowest, fileThreshold, ceiling }) => {
    expect(DUP_CEILING_MARGIN).toBe(0.5);
    expect(resolveDupCeiling({ fileThreshold, lowest: found(lowest) })).toBe(ceiling);
    const atCeiling = await judge({ lowest: found(lowest), fileThreshold, measured: ceiling });
    const overCeiling = await judge({ lowest: found(lowest), fileThreshold, measured: ceiling + 0.0001 });
    expect(atCeiling.ok, atCeiling.output).toBe(true);
    expect(overCeiling.ok, overCeiling.output).toBe(false);
  });
});

describe("标准 5：没读到记录时用文件里的数，不因此变红，输出写明没读到和原因", () => {
  it.each(["no-record", "bad-content", "unreachable", "timeout"] as const)("%s", async (kind) => {
    const reason = `样例原因-${kind}`;
    const lowest: LowestDupReading = { ok: false, kind, reason };
    const atFile = await judge({ lowest, fileThreshold: 3.4, measured: 3.4 });
    expect(atFile.ok, atFile.output).toBe(true);
    expect(atFile.output).toContain("没读到");
    expect(atFile.output).toContain(reason);
    const overFile = await judge({ lowest, fileThreshold: 3.4, measured: 3.41 });
    expect(overFile.ok, overFile.output).toBe(false);
  });
});

describe("标准 4、5：记录的内容", () => {
  it("写进去的原样读得回来，不四舍五入", () => {
    for (const percentage of [0, 1.2987012987012987, 3.2004, 100]) {
      expect(parseLowestRecord(formatLowestRecord(percentage))).toEqual({ ok: true, percentage });
    }
  });

  it.each([
    { name: "空的", text: "" },
    { name: "不是 JSON", text: "{percentage 3.2" },
    { name: "不是对象", text: "3.2" },
    { name: "缺字段", text: '{"percent":3.2}' },
    { name: "不是数", text: '{"percentage":"3.2"}' },
    { name: "是 null", text: '{"percentage":null}' },
    { name: "负数", text: '{"percentage":-0.1}' },
    { name: "超过 100", text: '{"percentage":100.1}' },
    { name: "NaN", text: '{"percentage":NaN}' },
    { name: "大到成了无穷", text: '{"percentage":1e999}' },
  ])("内容坏了（$name）：判成 bad-content 并写明原因，不抛错、不当成数", ({ text }) => {
    const reading = parseLowestRecord(text);
    expect(reading).toMatchObject({ ok: false, kind: "bad-content" });
    expect(reading).toHaveProperty("reason", expect.stringMatching(/\S/u));
  });
});

describe("标准 6：写记录的命令自己也认事件，只有推到 main 才准写", () => {
  it("推到 main 准写", () => {
    expect(refuseToRecord({ eventName: "push", ref: "refs/heads/main" })).toBeNull();
  });

  it.each([
    { name: "PR", eventName: "pull_request", ref: "refs/pull/12/merge" },
    { name: "PR，引用却写成 main", eventName: "pull_request", ref: "refs/heads/main" },
    { name: "pull_request_target", eventName: "pull_request_target", ref: "refs/heads/main" },
    { name: "手工触发", eventName: "workflow_dispatch", ref: "refs/heads/main" },
    { name: "合并队列", eventName: "merge_group", ref: "refs/heads/gh-readonly-queue/main/pr-12-abc" },
    { name: "推到别的分支", eventName: "push", ref: "refs/heads/feat/main" },
    { name: "推一个叫 main 的标签", eventName: "push", ref: "refs/tags/main" },
    { name: "本机，两个都没有", eventName: undefined, ref: undefined },
    { name: "只有事件没有引用", eventName: "push", ref: undefined },
  ])("$name：不准写，并说明原因", ({ eventName, ref }) => {
    expect(refuseToRecord({ eventName, ref })).toMatch(/\S/u);
  });

  it.each<{ readonly name: string; readonly measurement: DupMeasurement; readonly allowed: boolean }>([
    { name: "正常", measurement: { percentage: 3.2, sources: 900 }, allowed: true },
    { name: "真的一点重复都没有", measurement: { percentage: 0, sources: 900 }, allowed: true },
    { name: "一个测试文件都没扫到", measurement: { percentage: 0, sources: 0 }, allowed: false },
    { name: "NaN", measurement: { percentage: Number.NaN, sources: 900 }, allowed: false },
    { name: "负数", measurement: { percentage: -1, sources: 900 }, allowed: false },
    { name: "超过 100", measurement: { percentage: 101, sources: 900 }, allowed: false },
  ])("量出来的数（$name）准不准写", ({ measurement, allowed }) => {
    expect(refuseMeasurement(measurement) === null).toBe(allowed);
  });
});
